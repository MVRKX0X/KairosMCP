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
import { singleResult, capResponse } from './envelope.js';
import { refFor, refsFor, resolveRef } from '../db/refs.js';
import { sanitizeText, untrustedText } from '../lib/sanitize.js';
import type { FirmContext } from '../lib/context.js';
import type pg from 'pg';

/**
 * Read tools (spec 3.2), tier R. All queries are firm-scoped through the DAL
 * and RLS; outputs pass per-tool allowlists and P1 pseudonymisation. Money is
 * integer minor units with a currency code; all balances/P&L simulated.
 */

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
// Firm and rules
// ---------------------------------------------------------------------------
tool({
  name: 'get_firm_profile',
  tier: 'R',
  description:
    'Who this key is connected to and what it can do. Returns firm display name, time zone, granted tools and rate limit state.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({}),
  handler: async (ctx) => {
    const granted = [...new Set([...ctx.scopes])].sort();
    return singleResult(
      {
        firm: ctx.firmDisplayName,
        time_zone: ctx.firmTimeZone,
        key_id: ctx.keyId,
        granted_scopes: granted,
        switches: {
          share_names: ctx.shareNames && ctx.firmShareNames,
          allow_actions: ctx.allowActions,
          allow_proposals: ctx.allowProposals,
        },
      },
      `Firm "${ctx.firmDisplayName}", key ${ctx.keyId}`,
      { fieldClasses: ['P3'] },
    );
  },
});

tool({
  name: 'list_tiers',
  tier: 'R',
  description:
    'Account sizes and rules the firm runs. prop_tiers (firm-scoped). Some limits may be null until configured.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ include_inactive: z.boolean().default(false), ...paginationSchema }),
  handler: async (ctx, client, input: { include_inactive: boolean; limit: number; cursor?: string }) => {
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT id, label, starting_balance_minor, currency, soft_daily_drawdown_minor,
              hard_loss_limit_minor, min_seconds_between_trades, hedging_allowed,
              news_lockout_minutes, purchase_price_minor, reset_price_minor, active
         FROM prop_tiers
        WHERE firm_id = $1 ${input.include_inactive ? '' : 'AND active'}
        ORDER BY starting_balance_minor ASC,id LIMIT $2 OFFSET $3`,
      [ctx.firmId, input.limit + 1, decodeCursor(input.cursor)],
    );
    const next_cursor =
      r.rows.length > input.limit ? encodeCursor(decodeCursor(input.cursor) + input.limit) : null;
    r.rows = r.rows.slice(0, input.limit);
    const refMap = await refsFor(
      client,
      ctx.firmId,
      'tier',
      r.rows.map((x) => Number(x.id)),
    );
    const rows = r.rows.map((x) => ({
      tier_ref: refMap.get(Number(x.id)),
      label: x.label,
      starting_simulated_balance_minor: x.starting_balance_minor,
      currency: x.currency ?? 'USD',
      soft_daily_drawdown_limit_minor: x.soft_daily_drawdown_minor,
      hard_loss_limit_minor: x.hard_loss_limit_minor,
      min_seconds_between_trades: x.min_seconds_between_trades,
      hedging_allowed: x.hedging_allowed,
      news_lockout_minutes: x.news_lockout_minutes,
      purchase_price_minor: x.purchase_price_minor,
      reset_price_minor: x.reset_price_minor,
      active: x.active,
    }));
    return singleResult({ tiers: rows, next_cursor }, `${rows.length} tiers`, {
      fieldClasses: ['P3'],
      rowCount: rows.length,
    });
  },
});

tool({
  name: 'get_rules_summary',
  tier: 'R',
  description:
    'Plain-language summary of the live rule set for one tier, with which rules are enforced vs not yet configured.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ tier_id: refString('tir') }),
  refInputs: { tier_id: 'tier' },
  handler: async (ctx, client, input: { tier_id: string }) => {
    const tierId = await resolveRef(client, ctx.firmId, 'tier', input.tier_id);
    const r = await client.query(
      `SELECT label, soft_daily_drawdown_minor, hard_loss_limit_minor,
              min_seconds_between_trades, hedging_allowed, news_lockout_minutes,
              starting_balance_minor, currency
         FROM prop_tiers WHERE id = $1 AND firm_id = $2`,
      [tierId, ctx.firmId],
    );
    const t = r.rows[0];
    if (!t) {
      const { notFound } = await import('../lib/errors.js');
      throw notFound();
    }
    const rules = [
      {
        rule: 'soft_daily_drawdown',
        configured: t.soft_daily_drawdown_minor !== null,
        value_minor: t.soft_daily_drawdown_minor,
        enforced: t.soft_daily_drawdown_minor !== null,
        plain:
          t.soft_daily_drawdown_minor !== null
            ? `Daily simulated losses beyond ${t.soft_daily_drawdown_minor} minor units trigger the soft daily drawdown rule.`
            : 'Not configured.',
      },
      {
        rule: 'hard_loss_limit',
        configured: t.hard_loss_limit_minor !== null,
        value_minor: t.hard_loss_limit_minor,
        enforced: t.hard_loss_limit_minor !== null,
        plain:
          t.hard_loss_limit_minor !== null
            ? `Simulated losses beyond ${t.hard_loss_limit_minor} minor units breach the account.`
            : 'Not configured.',
      },
      {
        rule: 'min_seconds_between_trades',
        configured: t.min_seconds_between_trades !== null,
        value: t.min_seconds_between_trades,
        enforced: t.min_seconds_between_trades !== null,
        plain:
          t.min_seconds_between_trades !== null
            ? `Trades must be at least ${t.min_seconds_between_trades} seconds apart.`
            : 'Not configured.',
      },
      {
        rule: 'hedging_allowed',
        configured: t.hedging_allowed !== null,
        value: t.hedging_allowed,
        enforced: true,
        plain: t.hedging_allowed ? 'Hedging is allowed.' : 'Hedging is not allowed.',
      },
      {
        rule: 'news_lockout_minutes',
        configured: t.news_lockout_minutes !== null,
        value: t.news_lockout_minutes,
        enforced: t.news_lockout_minutes !== null,
        plain:
          t.news_lockout_minutes !== null
            ? `Trading is locked ${t.news_lockout_minutes} minutes around major news.`
            : 'Not configured.',
      },
    ];
    return singleResult(
      { tier: input.tier_id, label: t.label, currency: t.currency ?? 'USD', rules },
      `Rules for ${input.tier_id}`,
      { fieldClasses: ['P3'] },
    );
  },
});

// ---------------------------------------------------------------------------
// Traders and accounts
// ---------------------------------------------------------------------------
tool({
  name: 'list_traders',
  tier: 'R',
  description:
    'Find traders by status or behaviour. Pseudonymised trader refs only; no names unless the firm-level opt-in is on.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    status: z.string().max(40).optional(),
    tier: refString('tir').optional(),
    phase: z.enum(['evaluation', 'post-evaluation']).optional(),
    risk_band: z.enum(['low', 'medium', 'high']).optional(),
    active_in: windowSchema.optional(),
    tag: z.string().max(32).optional(),
    has_open_flag: z.boolean().optional(),
    sort: z.enum(['last_active', 'violations', 'accounts']).default('last_active'),
    ...paginationSchema,
  }),
  refInputs: { tier: 'tier' },
  handler: async (
    ctx,
    client,
    input: {
      status?: string;
      tier?: string;
      phase?: string;
      risk_band?: string;
      active_in?: '7d' | '30d' | '90d';
      tag?: string;
      has_open_flag?: boolean;
      sort: string;
      limit: number;
      cursor?: string;
    },
  ) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId];
    const where: string[] = ['a.firm_id = $1'];
    let i = 2;
    if (input.status) {
      where.push(`a.status = $${i++}`);
      params.push(input.status);
    }
    if (input.phase) {
      where.push(`a.evaluation_phase = $${i++}`);
      params.push(input.phase);
    }
    if (input.tier) {
      const tierId = await resolveRef(client, ctx.firmId, 'tier', input.tier);
      where.push(`a.tier_id = $${i++}`);
      params.push(tierId);
    }
    if (input.active_in) {
      where.push(`a.last_trade_at > now() - ($${i++} || ' days')::interval`);
      params.push(String(windowToDays(input.active_in)));
    }
    if (input.tag) {
      where.push(
        `EXISTS (SELECT 1 FROM mcp_account_tags t WHERE t.firm_id = a.firm_id AND t.account_internal_id = a.id AND t.tag = $${i++})`,
      );
      params.push(input.tag);
    }
    if (input.risk_band) {
      where.push(
        '(SELECT band FROM risk_profiles rp WHERE rp.firm_id=a.firm_id AND rp.user_id=a.user_id ORDER BY computed_at DESC LIMIT 1)=$' +
          i++,
      );
      params.push(input.risk_band);
    }
    if (input.has_open_flag === false)
      where.push(
        "NOT EXISTS(SELECT FROM group_trading_flags f WHERE f.firm_id=a.firm_id AND f.status='flagged' AND a.user_id=ANY(f.member_user_ids))",
      );
    if (input.has_open_flag === true) {
      where.push(
        `EXISTS (SELECT 1 FROM group_trading_flags f WHERE f.firm_id = a.firm_id AND f.status = 'flagged' AND a.user_id = ANY(f.member_user_ids))`,
      );
    }
    const orderBy =
      input.sort === 'violations'
        ? 'violations DESC NULLS LAST'
        : input.sort === 'accounts'
          ? 'account_count DESC'
          : 'last_active DESC NULLS LAST';

    const sql = `
      SELECT a.user_id,
             COUNT(*) AS account_count,
             ARRAY(SELECT DISTINCT tag FROM mcp_account_tags g JOIN accounts a2 ON a2.id=g.account_internal_id AND a2.firm_id=g.firm_id
               WHERE a2.firm_id=a.firm_id AND a2.user_id=a.user_id ORDER BY tag) AS tags,
             (SELECT rp.band FROM risk_profiles rp WHERE rp.firm_id=a.firm_id AND rp.user_id=a.user_id ORDER BY computed_at DESC LIMIT 1) AS band,
             array_agg(DISTINCT a.evaluation_phase) AS phases,
             array_agg(DISTINCT t.label) AS tiers,
             MAX(a.last_trade_at) AS last_active,
             (SELECT COUNT(*) FROM prop_rule_violations v
               WHERE v.firm_id = a.firm_id AND v.user_id = a.user_id) AS violations,
             (SELECT COUNT(*) FROM group_trading_flags f
               WHERE f.firm_id = a.firm_id AND f.status = 'flagged' AND a.user_id = ANY(f.member_user_ids)) AS open_flags,
             (SELECT rp.category FROM risk_profiles rp
               WHERE rp.firm_id = a.firm_id AND rp.user_id = a.user_id
               ORDER BY rp.computed_at DESC LIMIT 1) AS profiler_category
        FROM accounts a
        LEFT JOIN prop_tiers t ON t.id = a.tier_id AND t.firm_id = a.firm_id
       WHERE ${where.join(' AND ')}
       GROUP BY a.firm_id,a.user_id
       ORDER BY ${orderBy},a.user_id
       LIMIT $${i++} OFFSET $${i++}`;
    params.push(input.limit + 1, offset);
    const r = await client.query(sql, params);

    const userIds = r.rows.map((x) => Number(x.user_id));
    const traderRefs = await refsFor(client, ctx.firmId, 'trader', userIds);

    // P2: display names only if firm switch AND key flag (spec 8.3).
    let names = new Map<number, string>();
    if (ctx.shareNames && ctx.firmShareNames && userIds.length > 0) {
      const nr = await client.query(
        `SELECT id, display_name AS name FROM profiles WHERE id = ANY($1) AND firm_id=$2 AND display_name IS NOT NULL`,
        [userIds, ctx.firmId],
      );
      names = new Map(nr.rows.map((x) => [Number(x.id), String(x.name)]));
    }

    let rows = r.rows.map((x) => ({
      trader_ref: traderRefs.get(Number(x.user_id)),
      account_count: Number(x.account_count),
      phases: x.phases,
      tiers: x.tiers,
      tags: x.tags,
      risk_band: x.band ?? riskBand(x.profiler_category),
      last_active_date: x.last_active ? new Date(x.last_active).toISOString().slice(0, 10) : null,
      open_flag_count: Number(x.open_flags),
      violation_count: Number(x.violations),
      ...(names.has(Number(x.user_id))
        ? { display_name: sanitizeText(names.get(Number(x.user_id))!, 100) }
        : {}),
    }));

    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} traders`,
      fieldClasses: ['P1', 'P3', ...(ctx.shareNames && ctx.firmShareNames ? ['P2'] : [])],
      piiMasked: names.size === 0 ? userIds.length : 0,
      rowCount: rows.length,
    };
  },
});

function riskBand(category: unknown): 'low' | 'medium' | 'high' | null {
  if (typeof category !== 'string') return null;
  if (['clean', 'normal', 'low'].includes(category)) return 'low';
  if (['watch', 'medium', 'unusual'].includes(category)) return 'medium';
  return 'high';
}

tool({
  name: 'get_trader',
  tier: 'R',
  description:
    "One trader's operational summary: accounts, simulated P&L, violations, profiler category, flags, reward counts.",
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ trader_ref: refString('trd') }),
  refInputs: { trader_ref: 'trader' },
  handler: async (ctx, client, input: { trader_ref: string }) => {
    const userId = await resolveRef(client, ctx.firmId, 'trader', input.trader_ref);
    const acc = await client.query(
      `SELECT a.id, a.evaluation_phase, a.status, t.label AS tier, a.balance_minor, a.equity_minor
         FROM accounts a LEFT JOIN prop_tiers t ON t.id = a.tier_id AND t.firm_id = a.firm_id
        WHERE a.firm_id = $1 AND a.user_id = $2`,
      [ctx.firmId, userId],
    );
    const accRefs = await refsFor(
      client,
      ctx.firmId,
      'account',
      acc.rows.map((x) => Number(x.id)),
    );
    const stats = await client.query(
      `SELECT COUNT(*) FILTER (WHERE 1=1) AS accounts,
              COALESCE(SUM(pnl_minor), 0) AS simulated_pnl_minor
         FROM accounts WHERE firm_id = $1 AND user_id = $2`,
      [ctx.firmId, userId],
    );
    const viol = await client.query(
      `SELECT rule_type, COUNT(*) AS n FROM prop_rule_violations
        WHERE firm_id = $1 AND user_id = $2 GROUP BY rule_type`,
      [ctx.firmId, userId],
    );
    const flags = await client.query(
      `SELECT COUNT(*) AS n FROM group_trading_flags
        WHERE firm_id = $1 AND status = 'flagged' AND $2 = ANY(member_user_ids)`,
      [ctx.firmId, userId],
    );
    const rewards = await client.query(
      `SELECT status, COUNT(*) AS n FROM prop_reward_requests
        WHERE firm_id = $1 AND user_id = $2 GROUP BY status`,
      [ctx.firmId, userId],
    );
    const profile = await client.query(
      `SELECT category, reasoning FROM risk_profiles
        WHERE firm_id = $1 AND user_id = $2 ORDER BY computed_at DESC LIMIT 1`,
      [ctx.firmId, userId],
    );
    const trading = (
      await client.query(
        `SELECT count(DISTINCT tr.opened_at::date)::int AS trading_days,
      avg((tr.pnl_minor>0)::int)::float8 AS win_rate,
      sum(greatest(tr.pnl_minor,0))::float8/nullif(sum(greatest(-tr.pnl_minor,0)),0) AS profit_factor,
      (SELECT count(*)::int FROM crm_notes WHERE firm_id=$1 AND subject_user_id=$2) AS note_count,
      (SELECT count(*)::int FROM crm_tasks WHERE firm_id=$1 AND subject_user_id=$2) AS task_count
      FROM trades tr JOIN accounts a ON (a.firm_id,a.id)=(tr.firm_id,tr.account_id) WHERE a.firm_id=$1 AND a.user_id=$2`,
        [ctx.firmId, userId],
      )
    ).rows[0];
    const s = stats.rows[0] ?? { accounts: 0, simulated_pnl_minor: 0 };
    return singleResult(
      {
        trader_ref: input.trader_ref,
        accounts: acc.rows.map((x) => ({
          account_ref: accRefs.get(Number(x.id)),
          tier: x.tier,
          phase: x.evaluation_phase,
          status: x.status,
          simulated_balance_minor: x.balance_minor,
          simulated_equity_minor: x.equity_minor,
        })),
        ...trading,
        simulated_pnl_total_minor: Number(s.simulated_pnl_minor ?? 0),
        violations_by_rule: Object.fromEntries(viol.rows.map((x) => [x.rule_type, Number(x.n)])),
        profiler: profile.rows[0]
          ? {
              category: profile.rows[0].category,
              reasoning_summary: untrustedText(String(profile.rows[0].reasoning ?? ''), 300),
            }
          : null,
        open_flags: Number(flags.rows[0]?.n ?? 0),
        reward_requests: Object.fromEntries(rewards.rows.map((x) => [x.status, Number(x.n)])),
      },
      `Trader ${input.trader_ref}`,
      { fieldClasses: ['P1', 'P3'], targetRefs: [input.trader_ref] },
    );
  },
});

tool({
  name: 'get_trader_timeline',
  tier: 'R',
  description:
    'Ordered events for one trader: violations, locks, phase changes, purchases, reward requests. Descriptions are sanitised untrusted text.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    trader_ref: refString('trd'),
    limit: z.number().int().min(1).max(100).default(50),
    before: z.string().datetime().optional(),
  }),
  refInputs: { trader_ref: 'trader' },
  handler: async (ctx, client, input: { trader_ref: string; limit: number; before?: string }) => {
    const userId = await resolveRef(client, ctx.firmId, 'trader', input.trader_ref);
    const params: unknown[] = [ctx.firmId, userId, input.limit];
    let beforeClause = '';
    if (input.before) {
      beforeClause = 'AND occurred_at < $4';
      params.push(input.before);
    }
    // Union of event sources into one ordered feed (spec: violation, lock,
    // phase change, order purchase, reward request).
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT occurred_at, type, description FROM (
         SELECT created_at AS occurred_at, 'violation' AS type,
                'Rule violation: ' || COALESCE(rule_type, 'unknown') AS description
           FROM prop_rule_violations WHERE firm_id = $1 AND user_id = $2
         UNION ALL
         SELECT created_at, 'order_purchase', 'Account order: ' || COALESCE(order_type, 'unknown')
           FROM prop_account_orders WHERE firm_id = $1 AND user_id = $2
         UNION ALL
         SELECT requested_at, 'reward_request', 'Reward request: ' || COALESCE(status, 'unknown')
           FROM prop_reward_requests WHERE firm_id = $1 AND user_id = $2
         UNION ALL
         SELECT e.at,e.kind,e.description FROM account_events e JOIN accounts a ON (a.firm_id,a.id)=(e.firm_id,e.account_id)
         WHERE a.firm_id=$1 AND a.user_id=$2
       ) ev
       WHERE 1=1 ${beforeClause}
       ORDER BY occurred_at DESC LIMIT $3`,
      params,
    );
    const rows = r.rows.map((x) => ({
      time: new Date(x.occurred_at).toISOString(),
      type: x.type,
      description: untrustedText(String(x.description), 200),
    }));
    return singleResult({ events: rows }, `${rows.length} events`, {
      fieldClasses: ['P1', 'P3', 'T'],
      targetRefs: [input.trader_ref],
      rowCount: rows.length,
    });
  },
});

tool({
  name: 'list_accounts',
  tier: 'R',
  description:
    'Simulated prop firm accounts with filters. Provider login IDs and external account IDs are never returned.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    status: z.enum(['active', 'locked', 'suspended', 'breached', 'cancelled']).optional(),
    phase: z.enum(['evaluation', 'post-evaluation']).optional(),
    tier: refString('tir').optional(),
    locked: z.boolean().optional(),
    opened_in: windowSchema.optional(),
    ...paginationSchema,
  }),
  refInputs: { tier: 'tier' },
  handler: async (
    ctx,
    client,
    input: {
      status?: string;
      phase?: string;
      tier?: string;
      locked?: boolean;
      opened_in?: '7d' | '30d' | '90d';
      limit: number;
      cursor?: string;
    },
  ) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId];
    const where: string[] = ['a.firm_id = $1'];
    let i = 2;
    if (input.status) {
      where.push(`a.status = $${i++}`);
      params.push(input.status);
    }
    if (input.phase) {
      where.push(`a.evaluation_phase = $${i++}`);
      params.push(input.phase);
    }
    if (input.tier) {
      const tierId = await resolveRef(client, ctx.firmId, 'tier', input.tier);
      where.push(`a.tier_id = $${i++}`);
      params.push(tierId);
    }
    if (input.locked !== undefined) {
      where.push(`a.locked = $${i++}`);
      params.push(input.locked);
    }
    if (input.opened_in) {
      where.push(`a.created_at > now() - ($${i++} || ' days')::interval`);
      params.push(String(windowToDays(input.opened_in)));
    }
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT a.id, a.user_id, t.label AS tier, a.evaluation_phase, a.status,
              a.balance_minor, a.equity_minor, a.locked, a.lock_reason,
              a.created_at, a.provider
         FROM accounts a LEFT JOIN prop_tiers t ON t.id = a.tier_id AND t.firm_id = a.firm_id
        WHERE ${where.join(' AND ')}
        ORDER BY a.created_at DESC,a.id LIMIT $${i++} OFFSET $${i++}`,
      [...params, input.limit + 1, offset],
    );
    const accRefs = await refsFor(
      client,
      ctx.firmId,
      'account',
      r.rows.map((x) => Number(x.id)),
    );
    const traderRefs = await refsFor(
      client,
      ctx.firmId,
      'trader',
      r.rows.map((x) => Number(x.user_id)),
    );
    let rows = r.rows.map((x) => ({
      account_ref: accRefs.get(Number(x.id)),
      trader_ref: traderRefs.get(Number(x.user_id)),
      tier: x.tier,
      phase: x.evaluation_phase,
      status: x.status,
      simulated_balance_minor: x.balance_minor,
      simulated_equity_minor: x.equity_minor,
      locked: x.locked,
      lock_reason_code: x.lock_reason,
      opened_date: x.created_at ? new Date(x.created_at).toISOString().slice(0, 10) : null,
      provider_name: x.provider ?? null,
    }));
    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} accounts`,
      fieldClasses: ['P1', 'P3'],
      rowCount: rows.length,
    };
  },
});

tool({
  name: 'get_account',
  tier: 'R',
  description:
    'One account in detail: daily start balance, drawdown used, target progress, last trade time, lock history.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ account_ref: refString('acc') }),
  refInputs: { account_ref: 'account' },
  handler: async (ctx, client, input: { account_ref: string }) => {
    const accId = await resolveRef(client, ctx.firmId, 'account', input.account_ref);
    const r = await client.query(
      `SELECT a.id, a.user_id, t.label AS tier, a.evaluation_phase, a.status,
              a.balance_minor, a.equity_minor, a.locked, a.lock_reason,
              a.daily_start_balance_minor, a.created_at, a.last_trade_at, a.provider,t.starting_balance_minor,t.profit_target_minor,t.currency
         FROM accounts a LEFT JOIN prop_tiers t ON t.id = a.tier_id AND t.firm_id = a.firm_id
        WHERE a.id = $1 AND a.firm_id = $2`,
      [accId, ctx.firmId],
    );
    const a = r.rows[0];
    if (!a) {
      const { notFound } = await import('../lib/errors.js');
      throw notFound();
    }
    const traderRef = await refFor(client, ctx.firmId, 'trader', Number(a.user_id));
    const history = await client.query(
      "SELECT at,kind,description FROM account_events WHERE firm_id=$1 AND account_id=$2 AND kind IN ('lock','unlock') ORDER BY at DESC LIMIT 100",
      [ctx.firmId, accId],
    );
    return singleResult(
      {
        account_ref: input.account_ref,
        trader_ref: traderRef,
        tier: a.tier,
        phase: a.evaluation_phase,
        status: a.status,
        simulated_balance_minor: a.balance_minor,
        simulated_equity_minor: a.equity_minor,
        lock_history: history.rows,
        currency: a.currency,
        daily_drawdown_used_minor:
          a.daily_start_balance_minor == null || a.equity_minor == null
            ? null
            : Math.max(0, a.daily_start_balance_minor - a.equity_minor),
        hard_drawdown_used_minor:
          a.starting_balance_minor == null || a.balance_minor == null
            ? null
            : Math.max(0, a.starting_balance_minor - a.balance_minor),
        target_progress:
          a.profit_target_minor > 0 && a.starting_balance_minor != null && a.balance_minor != null
            ? Math.max(0, (a.balance_minor - a.starting_balance_minor) / a.profit_target_minor)
            : null,
        daily_start_simulated_balance_minor: a.daily_start_balance_minor,
        locked: a.locked,
        lock_reason_code: a.lock_reason,
        opened_date: a.created_at ? new Date(a.created_at).toISOString().slice(0, 10) : null,
        last_trade_at: a.last_trade_at ? new Date(a.last_trade_at).toISOString() : null,
        provider_name: a.provider ?? null,
      },
      `Account ${input.account_ref}`,
      { fieldClasses: ['P1', 'P3'], targetRefs: [input.account_ref, traderRef] },
    );
  },
});

tool({
  name: 'get_account_limits',
  tier: 'R',
  description: 'How close an account is to each limit: used, allowed, remaining, status.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ account_ref: refString('acc') }),
  refInputs: { account_ref: 'account' },
  handler: async (ctx, client, input: { account_ref: string }) => {
    const accId = await resolveRef(client, ctx.firmId, 'account', input.account_ref);
    const r = await client.query(
      `SELECT a.balance_minor, a.daily_start_balance_minor, a.equity_minor,
              t.soft_daily_drawdown_minor, t.hard_loss_limit_minor, t.starting_balance_minor
         FROM accounts a LEFT JOIN prop_tiers t ON t.id = a.tier_id AND t.firm_id = a.firm_id
        WHERE a.id = $1 AND a.firm_id = $2`,
      [accId, ctx.firmId],
    );
    const a = r.rows[0];
    if (!a) {
      const { notFound } = await import('../lib/errors.js');
      throw notFound();
    }
    const limits: Record<string, unknown>[] = [];
    if (a.soft_daily_drawdown_minor !== null && a.daily_start_balance_minor !== null) {
      const used = Math.max(0, Number(a.daily_start_balance_minor) - Number(a.equity_minor));
      limits.push(limitRow('soft_daily_drawdown', used, Number(a.soft_daily_drawdown_minor)));
    } else {
      limits.push({ limit: 'soft_daily_drawdown', configured: false });
    }
    if (a.hard_loss_limit_minor !== null && a.starting_balance_minor !== null) {
      const used = Math.max(0, Number(a.starting_balance_minor) - Number(a.balance_minor));
      limits.push(limitRow('hard_loss_limit', used, Number(a.hard_loss_limit_minor)));
    } else {
      limits.push({ limit: 'hard_loss_limit', configured: false });
    }
    return singleResult({ account_ref: input.account_ref, limits }, `Limits for ${input.account_ref}`, {
      fieldClasses: ['P1', 'P3'],
      targetRefs: [input.account_ref],
    });
  },
});

function limitRow(limit: string, used: number, allowed: number) {
  const remaining = Math.max(0, allowed - used);
  return {
    limit,
    configured: true,
    used_minor: used,
    allowed_minor: allowed,
    remaining_minor: remaining,
    used_fraction: allowed > 0 ? Math.round((used / allowed) * 1000) / 1000 : null,
    status: used >= allowed ? 'exceeded' : used / allowed >= 0.8 ? 'near' : 'ok',
  };
}

tool({
  name: 'list_evaluations',
  tier: 'R',
  description:
    'Accounts currently in evaluation with progress to target, consistency status and days left before expiry.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    tier: refString('tir').optional(),
    min_progress: z.number().min(0).max(1).optional(),
    max_days_left: z.number().int().min(0).optional(),
    ...paginationSchema,
  }),
  refInputs: { tier: 'tier' },
  handler: async (
    ctx,
    client,
    input: {
      tier?: string;
      min_progress?: number;
      max_days_left?: number;
      limit: number;
      cursor?: string;
    },
  ) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId];
    const where: string[] = [`a.firm_id = $1`, `a.evaluation_phase = 'evaluation'`, `a.status = 'active'`];
    let i = 2;
    if (input.tier) {
      const tierId = await resolveRef(client, ctx.firmId, 'tier', input.tier);
      where.push(`a.tier_id = $${i++}`);
      params.push(tierId);
    }
    if (input.min_progress != null) {
      where.push(
        't.profit_target_minor>0 AND t.starting_balance_minor IS NOT NULL AND a.balance_minor IS NOT NULL AND greatest(0,(a.balance_minor-t.starting_balance_minor)::numeric/t.profit_target_minor)>=$' +
          i++,
      );
      params.push(input.min_progress);
    }
    if (input.max_days_left != null) {
      where.push(
        'a.evaluation_expires_at IS NOT NULL AND greatest(0,extract(day FROM a.evaluation_expires_at-now()))<=$' +
          i++,
      );
      params.push(input.max_days_left);
    }
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- static clauses and placeholders only
      `SELECT a.id,a.consistency_status, t.label AS tier, t.starting_balance_minor, t.profit_target_minor,
              a.balance_minor, a.created_at, a.evaluation_expires_at,
              GREATEST(0, EXTRACT(day FROM now() - a.created_at)) AS days_in_eval,
              CASE WHEN a.evaluation_expires_at IS NOT NULL THEN GREATEST(0, EXTRACT(day FROM a.evaluation_expires_at - now())) END AS days_left
         FROM accounts a LEFT JOIN prop_tiers t ON t.id = a.tier_id AND t.firm_id = a.firm_id
        WHERE ${where.join(' AND ')}
        ORDER BY a.created_at DESC,a.id LIMIT $${i++} OFFSET $${i++}`,
      [...params, input.limit + 1, offset],
    );
    const accRefs = await refsFor(
      client,
      ctx.firmId,
      'account',
      r.rows.map((x) => Number(x.id)),
    );
    let rows = r.rows
      .map((x) => {
        const progress =
          x.profit_target_minor && Number(x.profit_target_minor) > 0 && x.starting_balance_minor !== null
            ? Math.max(
                0,
                (Number(x.balance_minor) - Number(x.starting_balance_minor)) / Number(x.profit_target_minor),
              )
            : null;
        return {
          account_ref: accRefs.get(Number(x.id)),
          tier: x.tier,
          days_in_evaluation: Number(x.days_in_eval),
          progress_to_target: progress === null ? null : Math.round(progress * 1000) / 1000,
          consistency_status: x.consistency_status,
          days_left: x.days_left === null ? null : Number(x.days_left),
        };
      })
      .filter((x) => {
        if (
          input.min_progress !== undefined &&
          (x.progress_to_target === null || x.progress_to_target < input.min_progress)
        )
          return false;
        if (input.max_days_left !== undefined && (x.days_left === null || x.days_left > input.max_days_left))
          return false;
        return true;
      });
    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} evaluations`,
      fieldClasses: ['P1', 'P3'],
      rowCount: rows.length,
    };
  },
});

export { capResponse };
