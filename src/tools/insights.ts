import { z } from 'zod';
import type { ToolResult } from './registry.js';
import { registerTool, windowSchema, windowToDays, refString } from './registry.js';
import { singleResult } from './envelope.js';
import { refsFor, resolveRef } from '../db/refs.js';
import type { FirmContext } from '../lib/context.js';
import type pg from 'pg';

/**
 * Insight and suggestion tools (spec 3.3), tier R. Deterministic, rule-based
 * computations over the firm's own data. Findings carry evidence refs, a
 * score and a plain reason — never a free-form opinion, never trading advice.
 */
const GROUPS = ['group:insights'];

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

tool({
  name: 'summarise_period',
  tier: 'R',
  description:
    'Weekly or daily operations digest as a structure: KPI deltas vs previous period, breaches, rewards queue, funnel changes, open alerts.',
  scopeGroups: GROUPS,
  rateClass: 'heavy',
  schema: z.object({ window: windowSchema }),
  handler: async (ctx, client, input: { window: '7d' | '30d' | '90d' }) => {
    const days = windowToDays(input.window);
    const kpi = async (offsetDays: number) => {
      const r = await client.query(
        `WITH bounds AS (SELECT now()-$2::int*interval '1 day' AS lo,now()-$3::int*interval '1 day' AS hi)
          SELECT count(*) FILTER(WHERE created_at>=lo AND created_at<hi) AS accounts,
            count(*) FILTER(WHERE status='breached' AND updated_at>=lo AND updated_at<hi) AS breached,
            count(*) FILTER(WHERE passed_at>=lo AND passed_at<hi) AS passed,
            (SELECT count(distinct a.user_id) FROM trades tr JOIN accounts a ON (a.id,a.firm_id)=(tr.account_id,tr.firm_id)
             CROSS JOIN bounds WHERE tr.firm_id=$1 AND tr.opened_at>=lo AND tr.opened_at<hi) AS active
          FROM accounts CROSS JOIN bounds WHERE firm_id=$1`,
        [ctx.firmId, offsetDays, offsetDays - days],
      );
      const x = r.rows[0];
      return { accounts: +x.accounts, breached: +x.breached, active: +x.active, passed: +x.passed };
    };
    const [now, prev] = await Promise.all([kpi(days), kpi(days * 2)]);
    const breaches = await client.query(
      `SELECT COUNT(*) AS n FROM prop_rule_violations
        WHERE firm_id = $1 AND created_at > now() - ($2 || ' days')::interval`,
      [ctx.firmId, String(days)],
    );
    const rewards = await client.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'pending') AS pending
         FROM prop_reward_requests WHERE firm_id = $1`,
      [ctx.firmId],
    );
    const alerts = await client.query(
      `SELECT COUNT(*) AS n FROM partner_alerts WHERE firm_id = $1 AND status = 'open'`,
      [ctx.firmId],
    );
    return singleResult(
      {
        window: input.window,
        kpi_deltas: {
          accounts: { current: now.accounts, previous: prev.accounts, delta: now.accounts - prev.accounts },
          breached: { current: now.breached, previous: prev.breached, delta: now.breached - prev.breached },
          active_traders: { current: now.active, previous: prev.active, delta: now.active - prev.active },
        },
        top_changes: (Object.keys(now) as (keyof typeof now)[])
          .map((k) => ({ metric: k, delta: now[k] - prev[k] }))
          .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)),
        funnel_changes: { passed: now.passed - prev.passed, started: now.accounts - prev.accounts },
        breaches_in_window: Number(breaches.rows[0]?.n ?? 0),
        rewards_queue_pending: Number(rewards.rows[0]?.pending ?? 0),
        open_alerts: Number(alerts.rows[0]?.n ?? 0),
      },
      `Ops digest for ${input.window}`,
      { fieldClasses: ['P3'] },
    );
  },
});

tool({
  name: 'suggest_breach_risks',
  tier: 'R',
  description:
    'Accounts most likely to breach soon, and why. Score built from drawdown used, recent loss streak and size changes.',
  scopeGroups: GROUPS,
  rateClass: 'heavy',
  schema: z.object({
    horizon_days: z.number().int().min(1).max(30).default(3),
    limit: z.number().int().min(1).max(50).default(10),
  }),
  handler: async (ctx, client, input: { horizon_days: number; limit: number }) => {
    const r = await client.query(
      `WITH signals AS (SELECT a.id,
              (SELECT count(*) FROM (SELECT pnl_minor FROM trades tr WHERE tr.firm_id=a.firm_id AND tr.account_id=a.id
                 AND tr.opened_at>now()-$2::int*interval '1 day' ORDER BY opened_at DESC LIMIT 3) s WHERE pnl_minor<0) AS recent_losses,
              (SELECT max(size)/nullif(avg(size),0) FROM trades tr WHERE tr.firm_id=a.firm_id AND tr.account_id=a.id
                 AND tr.opened_at>now()-$2::int*interval '1 day') AS size_ratio,
              CASE WHEN t.soft_daily_drawdown_minor > 0 AND a.daily_start_balance_minor IS NOT NULL
                    THEN GREATEST(0, a.daily_start_balance_minor - a.equity_minor)::numeric / t.soft_daily_drawdown_minor
                    ELSE 0 END AS daily_frac,
              CASE WHEN t.hard_loss_limit_minor > 0 AND t.starting_balance_minor IS NOT NULL
                    THEN GREATEST(0, t.starting_balance_minor - a.balance_minor)::numeric / t.hard_loss_limit_minor
                    ELSE 0 END AS hard_frac,
              (SELECT COUNT(*) FROM prop_rule_violations v
                WHERE v.firm_id = a.firm_id AND v.account_id = a.id
                  AND v.created_at > now() - interval '7 days') AS recent_violations
         FROM accounts a JOIN prop_tiers t ON t.id = a.tier_id AND t.firm_id = a.firm_id
        WHERE a.firm_id = $1 AND a.status = 'active'),
        ranked AS (SELECT *,least(1,greatest(daily_frac,hard_frac)*0.7+least(1,recent_violations/3.0)*0.3+
         CASE WHEN recent_losses=3 THEN 0.15 ELSE 0 END+CASE WHEN size_ratio>2 THEN 0.1 ELSE 0 END) AS score FROM signals)
        SELECT * FROM ranked WHERE score>0.3 ORDER BY score DESC,id LIMIT $3`,
      [ctx.firmId, input.horizon_days, input.limit],
    );
    const scored = r.rows
      .map((x: Record<string, unknown>) => {
        const daily = Number(x.daily_frac);
        const hard = Number(x.hard_frac);
        const recent = Number(x.recent_violations);
        const drawdown = Math.max(daily, hard);
        const lossStreak = Number(x.recent_losses) === 3;
        const sizeSpike = Number(x.size_ratio) > 2;
        const score = Number(x.score);
        const factors: string[] = [];
        if (lossStreak) factors.push('three_consecutive_losses');
        if (sizeSpike) factors.push('size_over_twice_average');
        if (drawdown >= 0.8) factors.push('drawdown_used_over_80_percent');
        else if (drawdown >= 0.5) factors.push('drawdown_used_over_50_percent');
        if (recent > 0) factors.push(`violations_last_7d:${recent}`);
        return { account_id: Number(x.id), score, factors, drawdown };
      })
      .filter((x) => x.score > 0.3)
      .sort((a, b) => b.score - a.score)
      .slice(0, input.limit);
    const accRefs = await refsFor(
      client,
      ctx.firmId,
      'account',
      scored.map((x) => x.account_id),
    );
    const rows = scored.map((x) => ({
      account_ref: accRefs.get(x.account_id),
      score: Math.round(x.score * 1000) / 1000,
      band: x.score >= 0.7 ? 'high' : x.score >= 0.5 ? 'medium' : 'low',
      factors: x.factors,
      drawdown_used_fraction: Math.round(x.drawdown * 1000) / 1000,
      evidence: [{ kind: 'account', ref: accRefs.get(x.account_id) }],
      horizon_days: input.horizon_days,
    }));
    return singleResult({ rows }, `${rows.length} accounts at breach risk`, { fieldClasses: ['P1', 'P3'] });
  },
});

tool({
  name: 'suggest_review_candidates',
  tier: 'R',
  description: 'Traders worth a manual review: copy trading patterns, rule evasion, inactivity.',
  scopeGroups: GROUPS,
  rateClass: 'heavy',
  schema: z.object({
    focus: z.enum(['copy_trading', 'rule_evasion', 'inactivity']).default('rule_evasion'),
    limit: z.number().int().min(1).max(50).default(10),
  }),
  handler: async (ctx, client, input: { focus: string; limit: number }) => {
    let rows: Array<{ trader_ref: string | null; reason_codes: string[]; evidence: unknown[] }> = [];
    if (input.focus === 'copy_trading') {
      const r = await client.query(
        `SELECT id, member_user_ids FROM group_trading_flags
          WHERE firm_id = $1 AND status = 'flagged' ORDER BY created_at DESC LIMIT $2`,
        [ctx.firmId, input.limit],
      );
      const flagRefs = await refsFor(
        client,
        ctx.firmId,
        'flag',
        r.rows.map((x) => Number(x.id)),
      );
      const memberIds = r.rows.flatMap((x) => (x.member_user_ids as number[] | null) ?? []).map(Number);
      const trdRefs = await refsFor(client, ctx.firmId, 'trader', memberIds);
      rows = r.rows.map((x: Record<string, unknown>) => ({
        trader_ref: null,
        reason_codes: ['open_copy_trading_flag'],
        evidence: [
          { kind: 'flag', ref: flagRefs.get(Number(x.id)) },
          ...((x.member_user_ids as number[] | null) ?? []).map((id) => ({
            kind: 'trader',
            ref: trdRefs.get(Number(id)),
          })),
        ],
      }));
    } else if (input.focus === 'rule_evasion') {
      const r = await client.query(
        `SELECT user_id, COUNT(DISTINCT rule_type) AS distinct_rules, COUNT(*) AS total
           FROM prop_rule_violations
          WHERE firm_id = $1 AND created_at > now() - interval '30 days'
          GROUP BY user_id HAVING COUNT(*) >= 3
          ORDER BY total DESC LIMIT $2`,
        [ctx.firmId, input.limit],
      );
      const trdRefs = await refsFor(
        client,
        ctx.firmId,
        'trader',
        r.rows.map((x) => Number(x.user_id)),
      );
      rows = r.rows.map((x: Record<string, unknown>) => ({
        trader_ref: trdRefs.get(Number(x.user_id)) ?? null,
        reason_codes: [`violations_30d:${Number(x.total)}`, `distinct_rules:${Number(x.distinct_rules)}`],
        evidence: [{ kind: 'trader', ref: trdRefs.get(Number(x.user_id)) }],
      }));
    } else {
      const r = await client.query(
        `SELECT DISTINCT user_id FROM accounts
          WHERE firm_id = $1 AND status = 'active'
            AND (last_trade_at IS NULL OR last_trade_at < now() - interval '10 days')
          LIMIT $2`,
        [ctx.firmId, input.limit],
      );
      const trdRefs = await refsFor(
        client,
        ctx.firmId,
        'trader',
        r.rows.map((x) => Number(x.user_id)),
      );
      rows = r.rows.map((x: Record<string, unknown>) => ({
        trader_ref: trdRefs.get(Number(x.user_id)) ?? null,
        reason_codes: ['inactive_over_10d'],
        evidence: [{ kind: 'trader', ref: trdRefs.get(Number(x.user_id)) }],
      }));
    }
    return singleResult({ focus: input.focus, rows }, `${rows.length} review candidates`, {
      fieldClasses: ['P1', 'P3'],
    });
  },
});

tool({
  name: 'get_funnel_leaks',
  tier: 'R',
  description: 'Where the funnel loses the most people versus the prior period.',
  scopeGroups: GROUPS,
  rateClass: 'heavy',
  schema: z.object({ window: windowSchema, group_by: z.enum(['none', 'tier']).default('none') }),
  handler: async (ctx, client, input: { window: '7d' | '30d' | '90d'; group_by: string }) => {
    const rows = await client.query(
      `WITH cohort AS (
      SELECT a.user_id,CASE WHEN $3='tier' THEN t.label END AS label,
        a.created_at>=now()-$2::int*interval '1 day' AS recent,
        a.last_trade_at IS NOT NULL AS started,a.target_reached_at IS NOT NULL AS reached,a.passed_at IS NOT NULL AS passed,
        a.evaluation_phase='post-evaluation' AS post,EXISTS(SELECT FROM prop_reward_requests r WHERE r.firm_id=a.firm_id AND r.account_id=a.id) AS reward
      FROM accounts a LEFT JOIN prop_tiers t ON (a.tier_id,a.firm_id)=(t.id,t.firm_id)
      WHERE a.firm_id=$1 AND a.created_at>=now()-2*$2::int*interval '1 day')
      SELECT label,recent,count(distinct user_id) AS people,ARRAY[count(*),count(*) FILTER(WHERE started),count(*) FILTER(WHERE reached),
      count(*) FILTER(WHERE passed),count(*) FILTER(WHERE post),count(*) FILTER(WHERE reward)] AS counts FROM cohort GROUP BY 1,2`,
      [ctx.firmId, windowToDays(input.window), input.group_by],
    );
    const leaks = [];
    for (const row of rows.rows.filter((r) => r.recent)) {
      const prev = rows.rows.find((r) => !r.recent && r.label === row.label);
      if (input.group_by === 'tier' && (+row.people < 5 || (prev && +prev.people < 5))) {
        leaks.push({ label: 'under 5' });
        continue;
      }
      for (const [i, stage] of [
        'started_trading',
        'target',
        'passed',
        'post_evaluation',
        'first_reward',
      ].entries()) {
        const rate = (v: string[] | undefined) =>
          v && Number(v[i]) > 0 ? Number(v[i + 1]) / Number(v[i]) : null;
        const current = rate(row.counts),
          prior = rate(prev?.counts);
        leaks.push({
          label: row.label,
          stage,
          conversion_now: current,
          conversion_previous: prior,
          change: current != null && prior != null ? current - prior : null,
        });
      }
    }
    return singleResult({ window: input.window, leaks }, 'Funnel leaks', { fieldClasses: ['P3'] });
  },
});

tool({
  name: 'get_reward_queue_risk',
  tier: 'R',
  description:
    'Reward requests that need a second look: open flag, recent violation, far above peers, new account.',
  scopeGroups: GROUPS,
  rateClass: 'heavy',
  schema: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
  handler: async (ctx, client, input: { limit: number }) => {
    const r = await client.query(
      `SELECT q.id, q.user_id, q.account_id, q.amount_minor, q.requested_at,(SELECT created_at FROM accounts a WHERE a.firm_id=q.firm_id AND a.id=q.account_id) AS opened,
              (SELECT COUNT(*) FROM prop_rule_violations v
                WHERE v.firm_id = q.firm_id AND v.user_id = q.user_id
                  AND v.created_at > now() - interval '30 days') AS recent_violations,
              (SELECT COUNT(*) FROM group_trading_flags f
                WHERE f.firm_id = q.firm_id AND f.status = 'flagged'
                  AND q.user_id = ANY(f.member_user_ids)) AS open_flags,
              (SELECT AVG(amount_minor) FROM prop_reward_requests
                WHERE firm_id = q.firm_id AND status IN ('approved','sent','paid')) AS avg_paid
         FROM prop_reward_requests q
        WHERE q.firm_id = $1 AND q.status = 'pending'
        ORDER BY q.requested_at ASC LIMIT $2`,
      [ctx.firmId, input.limit],
    );
    const rwdRefs = await refsFor(
      client,
      ctx.firmId,
      'reward',
      r.rows.map((x) => Number(x.id)),
    );
    const rows = r.rows.map((x: Record<string, unknown>) => {
      const reasons: string[] = [];
      if (Number(x.open_flags) > 0) reasons.push('open_flag');
      if (Number(x.recent_violations) > 0) reasons.push('recent_violation');
      if (x.avg_paid !== null && Number(x.amount_minor) > 3 * Number(x.avg_paid))
        reasons.push('far_above_peers');
      if (x.opened && Date.now() - new Date(String(x.opened)).getTime() < 7 * 24 * 3600000)
        reasons.push('new_account_first_week');
      return {
        reward_ref: rwdRefs.get(Number(x.id)),
        reason_codes: reasons.length > 0 ? reasons : ['none'],
        requested_amount_minor: Number(x.amount_minor),
        evidence: [{ kind: 'reward', ref: rwdRefs.get(Number(x.id)) }],
      };
    });
    return singleResult({ rows }, `${rows.length} reward requests to review`, { fieldClasses: ['P1', 'P3'] });
  },
});

tool({
  name: 'suggest_rule_tuning',
  tier: 'R',
  description:
    'Which rules drive breaches and how tight each is. Analysis only — act via propose_rule_change.',
  scopeGroups: GROUPS,
  rateClass: 'heavy',
  schema: z.object({ tier_id: refString('tir').optional(), window: windowSchema }),
  refInputs: { tier_id: 'tier' },
  handler: async (ctx, client, input: { tier_id?: string; window: '7d' | '30d' | '90d' }) => {
    const days = windowToDays(input.window);
    const params: unknown[] = [ctx.firmId, String(days)];
    let tierClause = '';
    if (input.tier_id) {
      const tierId = await resolveRef(client, ctx.firmId, 'tier', input.tier_id);
      tierClause = 'AND a.tier_id = $3';
      params.push(tierId);
    }
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT v.rule_type, COUNT(*) AS hits, COUNT(DISTINCT v.account_id) AS accounts,COUNT(DISTINCT v.account_id) FILTER(WHERE a.passed_at IS NOT NULL) AS passed
         FROM prop_rule_violations v
         LEFT JOIN accounts a ON a.id = v.account_id AND a.firm_id = v.firm_id
        WHERE v.firm_id = $1 AND v.created_at > now() - ($2 || ' days')::interval ${tierClause}
        GROUP BY v.rule_type ORDER BY hits DESC`,
      params,
    );
    const total = r.rows.reduce((a: number, x: Record<string, unknown>) => a + Number(x.hits), 0);
    return singleResult(
      {
        window: input.window,
        rules: r.rows.map((x: Record<string, unknown>) => ({
          rule: x.rule_type,
          hits: Number(x.hits),
          share_of_breaches: total > 0 ? Math.round((Number(x.hits) / total) * 1000) / 1000 : null,
          accounts_affected: Number(x.accounts),
          observed_pass_rate: Number(x.accounts) ? Number(x.passed) / Number(x.accounts) : null,
        })),
        note: 'Analysis only. To change a rule, use propose_rule_change; a human approves in the dashboard.',
      },
      'Rule tuning analysis',
      { fieldClasses: ['P3'] },
    );
  },
});

tool({
  name: 'get_data_quality_report',
  tier: 'R',
  description:
    'Gaps that would make answers wrong: tiers with null limits, accounts without a tier, stale connections, missing timestamps.',
  scopeGroups: GROUPS,
  rateClass: 'heavy',
  schema: z.object({}),
  handler: async (ctx, client) => {
    const nullLimits = await client.query(
      `SELECT id, label FROM prop_tiers
        WHERE firm_id = $1 AND active AND (soft_daily_drawdown_minor IS NULL OR hard_loss_limit_minor IS NULL)`,
      [ctx.firmId],
    );
    const noTier = await client.query(
      `SELECT COUNT(*) AS n FROM accounts WHERE firm_id = $1 AND tier_id IS NULL`,
      [ctx.firmId],
    );
    const missingTimestamps = await client.query(
      `SELECT COUNT(*) AS n FROM accounts WHERE firm_id = $1 AND evaluation_phase = 'post-evaluation' AND passed_at IS NULL`,
      [ctx.firmId],
    );
    const tierRefs = await refsFor(
      client,
      ctx.firmId,
      'tier',
      nullLimits.rows.map((x) => Number(x.id)),
    );
    return singleResult(
      {
        tiers_with_null_limits: nullLimits.rows.map((x: Record<string, unknown>) => ({
          tier_ref: tierRefs.get(Number(x.id)),
          label: x.label,
        })),
        accounts_without_tier: Number(noTier.rows[0]?.n ?? 0),
        accounts_missing_phase_timestamps: Number(missingTimestamps.rows[0]?.n ?? 0),
        stale_connections: (
          await client.query(
            "SELECT provider,status,last_sync_at FROM connections WHERE firm_id=$1 AND (last_sync_at IS NULL OR last_sync_at<now()-interval '1 day' OR status='offline')",
            [ctx.firmId],
          )
        ).rows,
      },
      'Data quality report',
      { fieldClasses: ['P3'] },
    );
  },
});
