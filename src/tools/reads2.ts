import { z } from 'zod';
import type { ToolResult } from './registry.js';
import {
  registerTool,
  windowSchema,
  paginationSchema,
  refString,
  windowToDays,
  decodeCursor,
  encodeCursor,
} from './registry.js';
import { singleResult } from './envelope.js';
import { refsFor, resolveRef } from '../db/refs.js';
import { untrustedText } from '../lib/sanitize.js';
import type { FirmContext } from '../lib/context.js';
import type pg from 'pg';

/** Read tools, continued (spec 3.2): KPIs, pass rates, funnel, revenue,
 * performance, watchlist, breaches, alerts, rewards, notes/tasks/tags,
 * reports, connections, audit trail. */

const READ_GROUPS = ['group:reads'];

type Handler = (ctx: FirmContext, client: pg.PoolClient, input: never) => Promise<ToolResult>;
function tool(
  def: Omit<Parameters<typeof registerTool>[0], 'handler' | 'inputSchema'> & {
    schema: z.ZodTypeAny;
    handler: Handler;
  },
) {
  registerTool({
    name: def.name,
    tier: def.tier,
    description: def.description,
    scopeGroups: def.scopeGroups,
    rateClass: def.rateClass,
    inputSchema: def.schema instanceof z.ZodObject ? def.schema.strict() : def.schema,
    ...(def.refInputs ? { refInputs: def.refInputs } : {}),
    handler: def.handler as never,
  });
}

// ---------------------------------------------------------------------------
// Performance, conversion, revenue
// ---------------------------------------------------------------------------
tool({
  name: 'get_kpi_summary',
  tier: 'R',
  description:
    "The firm's headline numbers: accounts, evaluation counts, breach rate, active traders, trades, simulated trader P&L.",
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ window: windowSchema }),
  handler: async (ctx, client, input: { window: '7d' | '30d' | '90d' }) => {
    const days = windowToDays(input.window);
    const r = await client.query(
      `SELECT
         COUNT(*) AS accounts,
         COUNT(*) FILTER (WHERE evaluation_phase = 'evaluation') AS in_evaluation,
         COUNT(*) FILTER (WHERE evaluation_phase = 'post-evaluation') AS post_evaluation,
         COUNT(*) FILTER (WHERE status = 'breached') AS breached,
         COUNT(*) FILTER (WHERE locked) AS locked,
         COUNT(DISTINCT user_id) FILTER (WHERE last_trade_at > now() - ($2 || ' days')::interval) AS active_traders
       FROM accounts WHERE firm_id = $1`,
      [ctx.firmId, String(days)],
    );
    const pnl = await client.query(
      `SELECT COALESCE(SUM(pnl_minor), 0) AS simulated_pnl,
              COUNT(*) FILTER (WHERE pnl_minor > 0) AS positive_accounts
         FROM accounts WHERE firm_id = $1`,
      [ctx.firmId],
    );
    const trades = (
      await client.query(
        `SELECT count(*)::int AS n FROM trades WHERE firm_id=$1 AND opened_at>=now()-$2::int*interval '1 day'`,
        [ctx.firmId, days],
      )
    ).rows[0];
    const x = r.rows[0] as Record<string, string>;
    const accounts = Number(x.accounts);
    const breached = Number(x.breached);
    return singleResult(
      {
        window: input.window,
        accounts,
        trades_in_window: trades.n,
        in_evaluation: Number(x.in_evaluation),
        post_evaluation: Number(x.post_evaluation),
        breached,
        locked: Number(x.locked),
        breach_rate: accounts > 0 ? Math.round((breached / accounts) * 1000) / 1000 : null,
        active_traders: Number(x.active_traders),
        simulated_trader_pnl_minor: Number(pnl.rows[0]?.simulated_pnl ?? 0),
        positive_pnl_share:
          accounts > 0
            ? Math.round((Number(pnl.rows[0]?.positive_accounts ?? 0) / accounts) * 1000) / 1000
            : null,
      },
      `KPIs for ${input.window}`,
      { fieldClasses: ['P3'] },
    );
  },
});

tool({
  name: 'get_pass_rates',
  tier: 'R',
  description:
    'Evaluation pass rate: started, passed, failed, expired, in progress, median days to pass. Group by tier or week.',
  scopeGroups: READ_GROUPS,
  rateClass: 'heavy',
  schema: z.object({
    window: windowSchema,
    group_by: z.enum(['none', 'tier', 'week']).default('none'),
  }),
  handler: async (ctx, client, input: { window: '7d' | '30d' | '90d'; group_by: string }) => {
    const days = windowToDays(input.window);
    const groupCol =
      input.group_by === 'tier'
        ? 't.label'
        : input.group_by === 'week'
          ? `date_trunc('week', a.created_at)`
          : 'NULL';
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT ${groupCol} AS grp,
              COUNT(DISTINCT a.user_id) AS people,COUNT(*) AS started,percentile_cont(0.5) WITHIN GROUP(ORDER BY extract(epoch FROM a.passed_at-a.created_at)/86400) AS median,
              COUNT(*) FILTER (WHERE a.evaluation_phase = 'post-evaluation' AND a.status <> 'breached') AS passed,
              COUNT(*) FILTER (WHERE a.status = 'breached') AS failed,
              COUNT(*) FILTER (WHERE a.evaluation_phase = 'evaluation' AND a.evaluation_expires_at < now()) AS expired,
              COUNT(*) FILTER (WHERE a.evaluation_phase = 'evaluation' AND a.status = 'active') AS in_progress
         FROM accounts a LEFT JOIN prop_tiers t ON t.id = a.tier_id AND t.firm_id = a.firm_id
        WHERE a.firm_id = $1 AND a.created_at > now() - ($2 || ' days')::interval
        GROUP BY grp ORDER BY grp NULLS LAST`,
      [ctx.firmId, String(days)],
    );
    const rows = r.rows.map((x: Record<string, unknown>) => {
      if (input.group_by !== 'none' && Number(x.people) < 5) return { group: 'under 5', started: 'under 5' };
      const started = Number(x.started);
      const passed = Number(x.passed);
      return {
        group: x.grp instanceof Date ? (x.grp as Date).toISOString().slice(0, 10) : x.grp,
        started,
        passed,
        failed: Number(x.failed),
        expired: Number(x.expired),
        in_progress: Number(x.in_progress),
        pass_rate: started > 0 ? Math.round((passed / started) * 1000) / 1000 : null,
        median_days_to_pass: x.median == null ? null : Number(x.median),
      };
    });
    return singleResult({ window: input.window, rows }, `Pass rates for ${input.window}`, {
      fieldClasses: ['P3'],
    });
  },
});

tool({
  name: 'get_conversion_funnel',
  tier: 'R',
  description:
    'Purchase-to-reward funnel with step conversion: bought, started trading, reached target, passed, post-evaluation, first reward, reset purchased.',
  scopeGroups: READ_GROUPS,
  rateClass: 'heavy',
  schema: z.object({ window: windowSchema, group_by: z.enum(['none', 'tier']).default('none') }),
  handler: async (ctx, client, input: { window: '7d' | '30d' | '90d'; group_by: string }) => {
    const days = windowToDays(input.window);
    const r = await client.query(
      `WITH cohort AS (
       SELECT CASE WHEN $3='tier' THEN t.label END AS label,a.id,a.user_id,a.last_trade_at,a.target_reached_at,a.passed_at,a.evaluation_phase,
        EXISTS(SELECT FROM prop_reward_requests q WHERE q.firm_id=a.firm_id AND q.account_id=a.id) AS reward,
        (SELECT count(*) FROM prop_account_orders o WHERE o.firm_id=a.firm_id AND o.account_id=a.id AND o.order_type='reset' AND o.status='paid') AS resets
       FROM accounts a LEFT JOIN prop_tiers t ON (t.firm_id,t.id)=(a.firm_id,a.tier_id)
       WHERE a.firm_id=$1 AND a.created_at>now()-$2::int*interval '1 day' AND EXISTS
         (SELECT FROM prop_account_orders o WHERE o.firm_id=a.firm_id AND o.account_id=a.id AND o.order_type='evaluation' AND o.status='paid'))
       SELECT label,count(distinct user_id) AS people,count(*) AS bought,count(last_trade_at) AS started,count(target_reached_at) AS reached,count(passed_at) AS passed,
       count(*) FILTER(WHERE evaluation_phase='post-evaluation') AS post,count(*) FILTER(WHERE reward) AS rewards,sum(resets) AS resets
       FROM cohort GROUP BY label ORDER BY label`,
      [ctx.firmId, days, input.group_by],
    );
    const names = [
      'evaluations_bought',
      'started_trading',
      'reached_target',
      'passed',
      'reached_post_evaluation',
      'first_reward_request',
      'reset_purchased',
    ];
    const groups = (r.rows.length || input.group_by === 'tier' ? r.rows : [{}]).map((x) => {
      if (input.group_by === 'tier' && Number(x.people) < 5) return { label: 'under 5', stages: [] };
      const counts = [x.bought, x.started, x.reached, x.passed, x.post, x.rewards, x.resets].map((v) =>
        Number(v ?? 0),
      );
      return {
        label: x.label,
        stages: counts.map((count, i) => ({
          stage: names[i],
          count,
          conversion: counts[i - 1] ? round3(count / counts[i - 1]!) : null,
        })),
      };
    });
    return singleResult(
      { window: input.window, ...(input.group_by === 'tier' ? { groups } : { stages: groups[0]?.stages }) },
      'Conversion funnel',
      { fieldClasses: ['P3'] },
    );
  },
});

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

tool({
  name: 'get_revenue_summary',
  tier: 'R',
  description:
    'Fee revenue by type: evaluation, reset, activation fees, refunds if tracked, totals, order counts.',
  scopeGroups: READ_GROUPS,
  rateClass: 'heavy',
  schema: z.object({ window: windowSchema, group_by: z.enum(['type', 'tier', 'week']).default('type') }),
  handler: async (ctx, client, input: { window: '7d' | '30d' | '90d'; group_by: string }) => {
    const days = windowToDays(input.window);
    const r = await client.query(
      `SELECT o.order_type AS type,o.currency,CASE WHEN $3='tier' THEN t.label WHEN $3='week' THEN date_trunc('week',o.created_at)::date::text ELSE o.order_type END AS grp,count(distinct o.user_id) AS people,
              COALESCE(SUM(o.amount_minor), 0) AS total_minor,
              COUNT(*) AS orders
         FROM prop_account_orders o LEFT JOIN accounts a ON (a.id,a.firm_id)=(o.account_id,o.firm_id)
         LEFT JOIN prop_tiers t ON (t.id,t.firm_id)=(a.tier_id,a.firm_id)
        WHERE o.firm_id = $1 AND o.status = 'paid'
          AND o.created_at > now() - ($2 || ' days')::interval
        GROUP BY 1,2,3 ORDER BY total_minor DESC`,
      [ctx.firmId, days, input.group_by],
    );
    const rows = r.rows.map((x: Record<string, unknown>) => ({
      type: Number(x.people) < 5 ? 'under 5' : x.type,
      group: Number(x.people) < 5 ? 'under 5' : x.grp,
      currency: x.currency,
      revenue_minor: Number(x.people) < 5 ? null : Number(x.total_minor),
      orders: Number(x.people) < 5 ? null : Number(x.orders),
    }));
    const total = r.rows.reduce((a, b) => a + Number(b.total_minor), 0);
    return singleResult(
      {
        window: input.window,
        currency: rows[0]?.currency ?? null,
        by_type: rows,
        total_minor: new Set(rows.map((r) => r.currency)).size > 1 ? null : total,
      },
      'Revenue by fee type',
      { fieldClasses: ['P3'] },
    );
  },
});

tool({
  name: 'get_performance_summary',
  tier: 'R',
  description:
    'Simulated P&L shape across traders: daily and cumulative, distribution buckets, by tier, top-10 share (pseudonymised).',
  scopeGroups: READ_GROUPS,
  rateClass: 'heavy',
  schema: z.object({ window: windowSchema }),
  handler: async (ctx, client, input: { window: '7d' | '30d' | '90d' }) => {
    const params = [ctx.firmId, windowToDays(input.window)];
    const top = await client.query(
      `SELECT a.user_id,sum(t.pnl_minor) AS pnl FROM trades t JOIN accounts a
      ON (a.id,a.firm_id)=(t.account_id,t.firm_id) WHERE a.firm_id=$1 AND t.opened_at>=now()-$2::int*interval '1 day'
      GROUP BY a.user_id ORDER BY pnl DESC LIMIT 10`,
      params,
    );
    const total = await client.query(
      `SELECT sum(pnl_minor) AS all_pnl FROM trades WHERE firm_id=$1 AND opened_at>=now()-$2::int*interval '1 day'`,
      params,
    );
    const daily = await client.query(
      `SELECT opened_at::date AS day,sum(pnl_minor) AS pnl_minor,sum(sum(pnl_minor)) OVER(ORDER BY opened_at::date) AS cumulative_minor
      FROM trades WHERE firm_id=$1 AND opened_at>=now()-$2::int*interval '1 day' GROUP BY 1 ORDER BY 1`,
      params,
    );
    const tiers = await client.query(
      `SELECT t.label,count(DISTINCT a.user_id) AS people,sum(tr.pnl_minor) AS pnl_minor FROM trades tr JOIN accounts a
       ON (a.id,a.firm_id)=(tr.account_id,tr.firm_id) LEFT JOIN prop_tiers t ON (t.id,t.firm_id)=(a.tier_id,a.firm_id)
       WHERE tr.firm_id=$1 AND tr.opened_at>=now()-$2::int*interval '1 day' GROUP BY 1`,
      params,
    );
    const distribution = await client.query(
      `SELECT sign(pnl) AS bucket,count(*)::int AS traders FROM
      (SELECT sum(t.pnl_minor) AS pnl FROM trades t JOIN accounts a ON (a.id,a.firm_id)=(t.account_id,t.firm_id)
      WHERE a.firm_id=$1 AND t.opened_at>=now()-$2::int*interval '1 day' GROUP BY a.user_id) q GROUP BY 1`,
      params,
    );
    const allPnl = Number(total.rows[0]?.all_pnl ?? 0);
    const topPnl = top.rows.reduce((a: number, b: Record<string, unknown>) => a + Number(b.pnl), 0);
    const traderRefs = await refsFor(
      client,
      ctx.firmId,
      'trader',
      top.rows.map((x) => Number(x.user_id)),
    );
    return singleResult(
      {
        window: input.window,
        daily: daily.rows,
        by_tier: tiers.rows.map((x) =>
          Number(x.people) < 5
            ? { label: 'under 5', pnl_minor: null }
            : { label: x.label, pnl_minor: x.pnl_minor },
        ),
        distribution: distribution.rows.map((x) =>
          x.traders < 5 ? { bucket: 'under 5', traders: 'under 5' } : x,
        ),
        total_simulated_pnl_minor: allPnl,
        top10_share: allPnl !== 0 ? round3(topPnl / allPnl) : null,
        top10_traders: top.rows.map((x) => ({
          trader_ref: traderRefs.get(Number(x.user_id)),
          simulated_pnl_minor: Number(x.pnl),
        })),
      },
      `Performance for ${input.window}`,
      { fieldClasses: ['P1', 'P3'] },
    );
  },
});

tool({
  name: 'get_watchlist',
  tier: 'R',
  description:
    'Highest-risk accounts for the ops team: score, band, factor list. Mirrors the FirmAnalytics watchlist shape.',
  scopeGroups: READ_GROUPS,
  rateClass: 'heavy',
  schema: z.object({
    limit: z.number().int().min(1).max(50).default(25),
    band: z.enum(['low', 'medium', 'high']).optional(),
  }),
  handler: async (ctx, client, input: { limit: number; band?: string }) => {
    const params: unknown[] = [ctx.firmId];
    let bandClause = '';
    if (input.band) {
      bandClause = 'AND rp.band = $2';
      params.push(input.band);
    }
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT a.id AS account_id, a.user_id, rp.score, rp.band, rp.factors
         FROM accounts a
         JOIN LATERAL (
           SELECT score, band, factors FROM risk_profiles rp
            WHERE rp.firm_id = a.firm_id AND rp.user_id = a.user_id
            ORDER BY computed_at DESC LIMIT 1
         ) rp ON true
        WHERE a.firm_id = $1 AND a.status = 'active' ${bandClause}
        ORDER BY rp.score DESC LIMIT $${params.length + 1}`,
      [...params, input.limit],
    );
    const accRefs = await refsFor(
      client,
      ctx.firmId,
      'account',
      r.rows.map((x) => Number(x.account_id)),
    );
    const rows = r.rows.map((x: Record<string, unknown>) => ({
      account_ref: accRefs.get(Number(x.account_id)),
      score: Number(x.score),
      band: x.band,
      factors: Array.isArray(x.factors)
        ? (x.factors as unknown[]).map((f) => untrustedText(String(f), 120))
        : [],
    }));
    return singleResult({ rows }, `${rows.length} watchlist rows`, { fieldClasses: ['P1', 'P3'] });
  },
});

// ---------------------------------------------------------------------------
// Breaches, rules, alerts
// ---------------------------------------------------------------------------
tool({
  name: 'list_breaches',
  tier: 'R',
  description: 'Rule violations and breaches with severity and rule type.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    window: windowSchema,
    severity: z.enum(['warning', 'lock', 'breach']).optional(),
    rule: z.string().max(60).optional(),
    tier: refString('tir').optional(),
    account_ref: refString('acc').optional(),
    ...paginationSchema,
  }),
  refInputs: { tier: 'tier', account_ref: 'account' },
  handler: async (
    ctx,
    client,
    input: {
      window: '7d' | '30d' | '90d';
      severity?: string;
      rule?: string;
      tier?: string;
      account_ref?: string;
      limit: number;
      cursor?: string;
    },
  ) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId, String(windowToDays(input.window))];
    const where: string[] = ['v.firm_id = $1', `v.created_at > now() - ($2 || ' days')::interval`];
    let i = 3;
    if (input.severity) {
      where.push(`v.severity = $${i++}`);
      params.push(input.severity);
    }
    if (input.rule) {
      where.push(`v.rule_type = $${i++}`);
      params.push(input.rule);
    }
    if (input.account_ref) {
      const accId = await resolveRef(client, ctx.firmId, 'account', input.account_ref);
      where.push(`v.account_id = $${i++}`);
      params.push(accId);
    }
    if (input.tier) {
      const tierId = await resolveRef(client, ctx.firmId, 'tier', input.tier);
      where.push(`a.tier_id = $${i++}`);
      params.push(tierId);
    }
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT v.id, v.account_id, v.user_id, v.rule_type, v.severity, v.created_at, v.detail
         FROM prop_rule_violations v
         LEFT JOIN accounts a ON a.id = v.account_id AND a.firm_id = v.firm_id
        WHERE ${where.join(' AND ')}
        ORDER BY v.created_at DESC LIMIT $${i++} OFFSET $${i++}`,
      [...params, input.limit + 1, offset],
    );
    const vioRefs = await refsFor(
      client,
      ctx.firmId,
      'violation',
      r.rows.map((x) => Number(x.id)),
    );
    const accRefs = await refsFor(
      client,
      ctx.firmId,
      'account',
      r.rows.map((x) => Number(x.account_id)),
    );
    const trdRefs = await refsFor(
      client,
      ctx.firmId,
      'trader',
      r.rows.map((x) => Number(x.user_id)),
    );
    let rows = r.rows.map((x: Record<string, unknown>) => ({
      violation_ref: vioRefs.get(Number(x.id)),
      account_ref: accRefs.get(Number(x.account_id)) ?? null,
      trader_ref: trdRefs.get(Number(x.user_id)) ?? null,
      rule_type: x.rule_type,
      severity: x.severity,
      time: x.created_at ? new Date(String(x.created_at)).toISOString() : null,
      detail: untrustedText(String(x.detail ?? ''), 200),
    }));
    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} breaches`,
      fieldClasses: ['P1', 'P3', 'T'],
      rowCount: rows.length,
    };
  },
});

tool({
  name: 'get_breach_stats',
  tier: 'R',
  description: 'Violation trends: by day, by rule, near-limit accounts count.',
  scopeGroups: READ_GROUPS,
  rateClass: 'heavy',
  schema: z.object({ window: windowSchema }),
  handler: async (ctx, client, input: { window: '7d' | '30d' | '90d' }) => {
    const days = windowToDays(input.window);
    const byDay = await client.query(
      `SELECT date_trunc('day', created_at) AS day, COUNT(*) AS n
         FROM prop_rule_violations
        WHERE firm_id = $1 AND created_at > now() - ($2 || ' days')::interval
        GROUP BY day ORDER BY day`,
      [ctx.firmId, String(days)],
    );
    const byRule = await client.query(
      `SELECT rule_type, COUNT(*) AS n
         FROM prop_rule_violations
        WHERE firm_id = $1 AND created_at > now() - ($2 || ' days')::interval
        GROUP BY rule_type ORDER BY n DESC`,
      [ctx.firmId, String(days)],
    );
    return singleResult(
      {
        window: input.window,
        near_limit_accounts: Number(
          (
            await client.query(
              `SELECT count(*) AS n FROM accounts a JOIN prop_tiers t ON (a.tier_id,a.firm_id)=(t.id,t.firm_id)
          WHERE a.firm_id=$1 AND a.status='active' AND ((t.soft_daily_drawdown_minor>0 AND a.daily_start_balance_minor-a.equity_minor>=0.8*t.soft_daily_drawdown_minor)
            OR (t.hard_loss_limit_minor>0 AND t.starting_balance_minor-a.balance_minor>=0.8*t.hard_loss_limit_minor))`,
              [ctx.firmId],
            )
          ).rows[0].n,
        ),
        by_day: byDay.rows.map((x: Record<string, unknown>) => ({
          day: x.day instanceof Date ? x.day.toISOString().slice(0, 10) : String(x.day),
          count: Number(x.n),
        })),
        by_rule: byRule.rows.map((x: Record<string, unknown>) => ({ rule: x.rule_type, count: Number(x.n) })),
      },
      `Breach stats for ${input.window}`,
      { fieldClasses: ['P3'] },
    );
  },
});

tool({
  name: 'list_near_limit_accounts',
  tier: 'R',
  description: 'Accounts close to a limit (default 80% used).',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    threshold: z.number().min(0).max(1).default(0.8),
    ...paginationSchema,
  }),
  handler: async (ctx, client, input: { threshold: number; limit: number; cursor?: string }) => {
    const r = await client.query(
      `SELECT * FROM (
        SELECT a.id,
          CASE WHEN t.soft_daily_drawdown_minor>0 THEN greatest(0,a.daily_start_balance_minor-a.equity_minor)::numeric/t.soft_daily_drawdown_minor ELSE 0 END AS daily,
          CASE WHEN t.hard_loss_limit_minor>0 THEN greatest(0,t.starting_balance_minor-a.balance_minor)::numeric/t.hard_loss_limit_minor ELSE 0 END AS hard
        FROM accounts a JOIN prop_tiers t ON (t.firm_id,t.id)=(a.firm_id,a.tier_id)
        WHERE a.firm_id=$1 AND a.status='active') s
        WHERE greatest(daily,hard)>=$2 ORDER BY greatest(daily,hard) DESC,id LIMIT $3 OFFSET $4`,
      [ctx.firmId, input.threshold, input.limit + 1, decodeCursor(input.cursor)],
    );
    const rows = r.rows
      .slice(0, input.limit)
      .map((x) => ({ account_id: Number(x.id), daily: Number(x.daily), hard: Number(x.hard) }));
    const accRefs = await refsFor(
      client,
      ctx.firmId,
      'account',
      rows.map((x) => x.account_id),
    );
    return singleResult(
      {
        threshold: input.threshold,
        next_cursor:
          r.rows.length > input.limit ? encodeCursor(decodeCursor(input.cursor) + input.limit) : null,
        rows: rows.map((x) => ({
          account_ref: accRefs.get(x.account_id),
          drawdown_used_fraction: round3(Math.max(x.daily, x.hard)),
          limit: x.daily >= x.hard ? 'soft_daily_drawdown' : 'hard_loss_limit',
        })),
      },
      `${rows.length} near-limit accounts`,
      { fieldClasses: ['P1', 'P3'], rowCount: rows.length },
    );
  },
});

tool({
  name: 'list_risk_profiles',
  tier: 'R',
  description: 'Latest profiler category per trader, with confidence and sanitised reasoning summary.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ category: z.string().max(40).optional(), ...paginationSchema }),
  handler: async (ctx, client, input: { category?: string; limit: number; cursor?: string }) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId];
    let catClause = '';
    if (input.category) {
      catClause = 'AND rp.category = $2';
      params.push(input.category);
    }
    params.push(input.limit + 1, offset);
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT * FROM (SELECT DISTINCT ON (rp.user_id) rp.user_id, rp.category, rp.confidence, rp.reasoning, rp.computed_at
         FROM risk_profiles rp
        WHERE rp.firm_id = $1 ORDER BY rp.user_id, rp.computed_at DESC) rp WHERE true ${catClause} ORDER BY rp.user_id
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const trdRefs = await refsFor(
      client,
      ctx.firmId,
      'trader',
      r.rows.map((x) => Number(x.user_id)),
    );
    let rows = r.rows.map((x: Record<string, unknown>) => ({
      trader_ref: trdRefs.get(Number(x.user_id)),
      category: x.category,
      confidence: x.confidence === null ? null : Number(x.confidence),
      reasoning_summary: untrustedText(String(x.reasoning ?? ''), 300),
      computed_at: x.computed_at ? new Date(String(x.computed_at)).toISOString() : null,
    }));
    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} risk profiles`,
      fieldClasses: ['P1', 'T'],
      rowCount: rows.length,
    };
  },
});

tool({
  name: 'list_copy_trading_flags',
  tier: 'R',
  description: 'Open and past group or copy trading flags.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    status: z.enum(['flagged', 'cleared', 'confirmed']).optional(),
    ...paginationSchema,
  }),
  handler: async (ctx, client, input: { status?: string; limit: number; cursor?: string }) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId];
    let stClause = '';
    if (input.status) {
      stClause = 'AND status = $2';
      params.push(input.status);
    }
    params.push(input.limit + 1, offset);
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT id, member_user_ids, pattern, status, created_at, reviewed_at
         FROM group_trading_flags
        WHERE firm_id = $1 ${stClause}
        ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const flagRefs = await refsFor(
      client,
      ctx.firmId,
      'flag',
      r.rows.map((x) => Number(x.id)),
    );
    const allMembers = r.rows.flatMap((x) => (x.member_user_ids as number[] | null) ?? []);
    const trdRefs = await refsFor(client, ctx.firmId, 'trader', allMembers.map(Number));
    let rows = r.rows.map((x: Record<string, unknown>) => ({
      flag_ref: flagRefs.get(Number(x.id)),
      member_trader_refs: ((x.member_user_ids as number[] | null) ?? []).map((id) => trdRefs.get(Number(id))),
      pattern: untrustedText(String(x.pattern ?? ''), 200),
      status: x.status,
      created_at: x.created_at ? new Date(String(x.created_at)).toISOString() : null,
      reviewed_at: x.reviewed_at ? new Date(String(x.reviewed_at)).toISOString() : null,
    }));
    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} flags`,
      fieldClasses: ['P1', 'T'],
      rowCount: rows.length,
    };
  },
});
