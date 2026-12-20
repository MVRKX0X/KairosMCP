// Only template fields can be returned, even from reports written by staff.
const reportFields = new Set([
  'rows',
  'summary',
  'by_rule_and_severity',
  'by_status',
  'accounts',
  'locked',
  'simulated_pnl_minor',
  'bought',
  'started',
  'reached',
  'passed',
  'post_eval',
  'breached',
  'week',
  'status',
  'requests',
  'total_minor',
  'currency',
  'rule_type',
  'severity',
  'n',
  'account_ref',
  'tier',
  'findings',
  'rule',
  'evidence',
  'used_minor',
  'allowed_minor',
  'kind',
  'ref',
  'symbol',
  'side',
  'bucket',
  'trader_refs',
  'pattern',
  'strength',
]);
function reportBody(x: unknown, depth = 0): unknown {
  if (depth > 12) return null;
  if (Array.isArray(x)) return x.map((v) => reportBody(v, depth + 1));
  if (x && typeof x === 'object')
    return Object.fromEntries(
      Object.entries(x)
        .filter(([key]) => reportFields.has(key))
        .map(([key, v]) => [key, reportBody(v, depth + 1)]),
    );
  return x;
}
import { applyAllowlist } from '../lib/sanitize.js';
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
import { refFor, refsFor, resolveRef } from '../db/refs.js';
import { untrustedText } from '../lib/sanitize.js';
import { notFound } from '../lib/errors.js';
import type { FirmContext } from '../lib/context.js';
import type pg from 'pg';

/** Read tools, part 3: alerts, rewards queue, work items, connections,
 * audit trail, approval status (spec 3.2 and 3.6). */

const READ_GROUPS = ['group:reads'];
const APPROVAL_GROUPS = ['group:approval_status'];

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
// Alerts
// ---------------------------------------------------------------------------
tool({
  name: 'list_alerts',
  tier: 'R',
  description:
    'One feed of things that need attention: breaches, near-limit, flags, aged rewards, expiring evaluations, assistant-raised.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    severity: z.enum(['info', 'warning', 'high']).optional(),
    status: z.enum(['open', 'acknowledged', 'dismissed']).optional(),
    since: z.string().datetime().optional(),
    kind: z.string().max(40).optional(),
    ...paginationSchema,
  }),
  handler: async (
    ctx,
    client,
    input: {
      severity?: string;
      status?: string;
      since?: string;
      kind?: string;
      limit: number;
      cursor?: string;
    },
  ) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId];
    const where: string[] = ['firm_id = $1'];
    let i = 2;
    if (input.severity) {
      where.push(`severity = $${i++}`);
      params.push(input.severity);
    }
    if (input.status) {
      where.push(`status = $${i++}`);
      params.push(input.status);
    }
    if (input.kind) {
      where.push(`kind = $${i++}`);
      params.push(input.kind);
    }
    if (input.since) {
      where.push(`created_at > $${i++}`);
      params.push(input.since);
    }
    params.push(input.limit + 1, offset);
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT alert_ref, kind, severity, title, subject_refs, status, created_at
         FROM partner_alerts WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC,alert_ref LIMIT $${i++} OFFSET $${i++}`,
      params,
    );
    let rows = r.rows.map((x: Record<string, unknown>) => ({
      alert_ref: x.alert_ref,
      kind: x.kind,
      severity: x.severity,
      title: untrustedText(String(x.title ?? ''), 120),
      subject_refs: x.subject_refs,
      status: x.status,
      created_at: x.created_at ? new Date(String(x.created_at)).toISOString() : null,
    }));
    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} alerts`,
      fieldClasses: ['P3', 'T'],
      rowCount: rows.length,
    };
  },
});

tool({
  name: 'get_alert',
  tier: 'R',
  description: 'One alert with evidence: references to underlying records, no raw PII.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ alert_ref: refString('alr') }),
  refInputs: { alert_ref: 'alert' },
  handler: async (ctx, client, input: { alert_ref: string }) => {
    const r = await client.query(
      `SELECT alert_ref, kind, severity, title, body, subject_refs, status, created_at, updated_at
         FROM partner_alerts WHERE firm_id = $1 AND alert_ref = $2`,
      [ctx.firmId, input.alert_ref],
    );
    if (!r.rows[0]) throw notFound();
    const x = r.rows[0] as Record<string, unknown>;
    return singleResult(
      {
        alert_ref: x.alert_ref,
        kind: x.kind,
        severity: x.severity,
        title: untrustedText(String(x.title ?? ''), 120),
        body: untrustedText(String(x.body ?? ''), 500),
        subject_refs: x.subject_refs,
        evidence: x.subject_refs, // refs only, never raw PII
        status: x.status,
        created_at: x.created_at ? new Date(String(x.created_at)).toISOString() : null,
      },
      `Alert ${input.alert_ref}`,
      { fieldClasses: ['P3', 'T'], targetRefs: [input.alert_ref] },
    );
  },
});

// ---------------------------------------------------------------------------
// Rewards queue (read). Destination details never (spec 3.2).
// ---------------------------------------------------------------------------
tool({
  name: 'list_reward_requests',
  tier: 'R',
  description: 'The rewards queue. Destination details are never returned.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    status: z.enum(['pending', 'approved', 'rejected', 'sent', 'paid']).optional(),
    min_age_hours: z.number().int().min(0).optional(),
    ...paginationSchema,
  }),
  handler: async (
    ctx,
    client,
    input: { status?: string; min_age_hours?: number; limit: number; cursor?: string },
  ) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId];
    const where: string[] = ['firm_id = $1'];
    let i = 2;
    if (input.status) {
      where.push(`status = $${i++}`);
      params.push(input.status);
    }
    if (input.min_age_hours !== undefined) {
      where.push(`requested_at < now() - ($${i++} || ' hours')::interval`);
      params.push(String(input.min_age_hours));
    }
    params.push(input.limit + 1, offset);
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT id, account_id, user_id, amount_minor, fee_minor, currency, status,
              requested_at, reviewed_at, reviewer_role
         FROM prop_reward_requests
        WHERE ${where.join(' AND ')}
        ORDER BY requested_at DESC LIMIT $${i++} OFFSET $${i++}`,
      params,
    );
    const rwdRefs = await refsFor(
      client,
      ctx.firmId,
      'reward',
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
    let rows = r.rows.map((x: Record<string, unknown>) => {
      const amount = Number(x.amount_minor);
      const fee = Number(x.fee_minor ?? 0);
      return {
        reward_ref: rwdRefs.get(Number(x.id)),
        account_ref: accRefs.get(Number(x.account_id)) ?? null,
        trader_ref: trdRefs.get(Number(x.user_id)) ?? null,
        requested_amount_minor: amount,
        fee_minor: fee,
        net_amount_minor: amount - fee,
        currency: x.currency ?? 'USD',
        status: x.status,
        requested_at: x.requested_at ? new Date(String(x.requested_at)).toISOString() : null,
        age_hours: x.requested_at
          ? Math.floor((Date.now() - new Date(String(x.requested_at)).getTime()) / 3600000)
          : null,
        reviewer_role: x.reviewer_role ?? null,
      };
    });
    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} reward requests`,
      fieldClasses: ['P1', 'P3'],
      rowCount: rows.length,
    };
  },
});

tool({
  name: 'get_reward_request',
  tier: 'R',
  description:
    'One reward request with context: account standing, violations, open flags, profiler category, time since last request.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ reward_ref: refString('rwd') }),
  refInputs: { reward_ref: 'reward' },
  handler: async (ctx, client, input: { reward_ref: string }) => {
    const rwdId = await resolveRef(client, ctx.firmId, 'reward', input.reward_ref);
    const r = await client.query(
      `SELECT id, account_id, user_id, amount_minor, fee_minor, currency, status,
              requested_at, reviewed_at, reviewer_role
         FROM prop_reward_requests WHERE firm_id = $1 AND id = $2`,
      [ctx.firmId, rwdId],
    );
    if (!r.rows[0]) throw notFound();
    const x = r.rows[0] as Record<string, unknown>;
    const accRef = await refFor(client, ctx.firmId, 'account', Number(x.account_id));
    const trdRef = await refFor(client, ctx.firmId, 'trader', Number(x.user_id));
    const violations = await client.query(
      `SELECT COUNT(*) AS n FROM prop_rule_violations
        WHERE firm_id = $1 AND user_id = $2 AND created_at > now() - interval '30 days'`,
      [ctx.firmId, x.user_id],
    );
    const flags = await client.query(
      `SELECT COUNT(*) AS n FROM group_trading_flags
        WHERE firm_id = $1 AND status = 'flagged' AND $2 = ANY(member_user_ids)`,
      [ctx.firmId, x.user_id],
    );
    const standing = (
      await client.query(
        `SELECT a.status,a.locked,(SELECT category FROM risk_profiles r WHERE r.firm_id=a.firm_id AND r.user_id=a.user_id ORDER BY computed_at DESC LIMIT 1) AS category FROM accounts a WHERE a.firm_id=$1 AND a.id=$2`,
        [ctx.firmId, x.account_id],
      )
    ).rows[0];
    const last = await client.query(
      `SELECT MAX(requested_at) AS prev FROM prop_reward_requests
        WHERE firm_id = $1 AND user_id = $2 AND requested_at < $3`,
      [ctx.firmId, x.user_id, x.requested_at],
    );
    const amount = Number(x.amount_minor);
    const fee = Number(x.fee_minor ?? 0);
    return singleResult(
      {
        reward_ref: input.reward_ref,
        account_ref: accRef,
        trader_ref: trdRef,
        requested_amount_minor: amount,
        fee_minor: fee,
        net_amount_minor: amount - fee,
        currency: x.currency ?? 'USD',
        status: x.status,
        requested_at: x.requested_at ? new Date(String(x.requested_at)).toISOString() : null,
        reviewer_role: x.reviewer_role ?? null,
        age_hours: x.requested_at
          ? Math.floor((Date.now() - new Date(String(x.requested_at)).getTime()) / 3600000)
          : null,
        context: {
          account_standing: standing.status,
          locked: standing.locked,
          profiler_category: standing.category,
          violations_30d: Number(violations.rows[0]?.n ?? 0),
          open_flags: Number(flags.rows[0]?.n ?? 0),
          hours_since_last_request: last.rows[0]?.prev
            ? Math.floor((Date.now() - new Date(String(last.rows[0].prev)).getTime()) / 3600000)
            : null,
        },
      },
      `Reward ${input.reward_ref}`,
      { fieldClasses: ['P1', 'P3'], targetRefs: [input.reward_ref, accRef, trdRef] },
    );
  },
});

tool({
  name: 'get_rewards_summary',
  tier: 'R',
  description:
    'Liability and history: pending liability, paid in window and all time, averages, by week, by status.',
  scopeGroups: READ_GROUPS,
  rateClass: 'heavy',
  schema: z.object({ window: windowSchema }),
  handler: async (ctx, client, input: { window: '7d' | '30d' | '90d' }) => {
    const days = windowToDays(input.window);
    const r = await client.query(
      `SELECT status, COUNT(*) AS n, COALESCE(SUM(amount_minor), 0) AS total
         FROM prop_reward_requests WHERE firm_id = $1 GROUP BY status`,
      [ctx.firmId],
    );
    const inWindow = await client.query(
      `SELECT COALESCE(SUM(amount_minor), 0) AS paid, COUNT(*) AS n
         FROM prop_reward_requests
        WHERE firm_id = $1 AND status = 'paid'
          AND coalesce(paid_at,reviewed_at,requested_at) > now() - ($2 || ' days')::interval`,
      [ctx.firmId, String(days)],
    );
    const weekly = await client.query(
      `SELECT date_trunc('week',requested_at) AS week,currency,count(*)::int AS requests,sum(amount_minor) AS total_minor
     FROM prop_reward_requests WHERE firm_id=$1 AND requested_at>=now()-$2::int*interval '1 day' GROUP BY 1,2 ORDER BY 1`,
      [ctx.firmId, days],
    );
    const stats = (
      await client.query(
        `SELECT round(avg(amount_minor)) AS average_minor,avg(auto_approved::int)::float8 AS auto_approved_share,
     avg((status='rejected')::int)::float8 AS rejected_share,max(ceiling_minor) AS ceiling_minor,min(currency) AS currency,count(distinct currency) AS currencies
     FROM prop_reward_requests WHERE firm_id=$1`,
        [ctx.firmId],
      )
    ).rows[0];
    if (+stats.currencies > 1) throw Error('mixed-currency liability requires separate summaries');
    const byStatus = Object.fromEntries(
      r.rows.map((x: Record<string, unknown>) => [
        String(x.status),
        { count: Number(x.n), total_minor: Number(x.total) },
      ]),
    );
    return singleResult(
      {
        window: input.window,
        ...stats,
        by_week: weekly.rows,
        pending_liability_minor: (byStatus.pending?.total_minor ?? 0) + (byStatus.approved?.total_minor ?? 0),
        paid_in_window_minor: Number(inWindow.rows[0]?.paid ?? 0),
        paid_all_time_minor: byStatus.paid?.total_minor ?? 0,
        by_status: byStatus,
      },
      `Rewards summary ${input.window}`,
      { fieldClasses: ['P3'] },
    );
  },
});

// ---------------------------------------------------------------------------
// Work items: notes, tasks, tags, reports, connections, audit trail
// ---------------------------------------------------------------------------
tool({
  name: 'list_notes',
  tier: 'R',
  description: 'Staff notes on a trader. Author role (not name), time, sanitised untrusted text.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ trader_ref: refString('trd'), ...paginationSchema }),
  refInputs: { trader_ref: 'trader' },
  handler: async (ctx, client, input: { trader_ref: string; limit: number; cursor?: string }) => {
    const userId = await resolveRef(client, ctx.firmId, 'trader', input.trader_ref);
    const r = await client.query(
      `SELECT n.id, n.created_at, n.body, ar.role AS author_role
         FROM crm_notes n LEFT JOIN admin_roles ar ON ar.user_id = n.author_id AND n.firm_id=ar.firm_id
        WHERE n.firm_id = $1 AND n.subject_user_id = $2
        ORDER BY n.created_at DESC,n.id LIMIT $3 OFFSET $4`,
      [ctx.firmId, userId, input.limit + 1, decodeCursor(input.cursor)],
    );
    const next_cursor =
      r.rows.length > input.limit ? encodeCursor(decodeCursor(input.cursor) + input.limit) : null;
    r.rows = r.rows.slice(0, input.limit);
    const rows = r.rows.map((x: Record<string, unknown>) => ({
      author_role: x.author_role ?? null,
      time: x.created_at ? new Date(String(x.created_at)).toISOString() : null,
      untrusted_text: untrustedText(String(x.body ?? ''), 500),
    }));
    return singleResult({ notes: rows, next_cursor }, `${rows.length} notes`, {
      fieldClasses: ['T'],
      targetRefs: [input.trader_ref],
      rowCount: rows.length,
    });
  },
});

tool({
  name: 'list_tasks',
  tier: 'R',
  description: 'Open follow-up tasks.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    status: z.enum(['open', 'done', 'cancelled']).optional(),
    assignee_role: z.string().max(40).optional(),
    ...paginationSchema,
  }),
  handler: async (
    ctx,
    client,
    input: { status?: string; assignee_role?: string; limit: number; cursor?: string },
  ) => {
    const params: unknown[] = [ctx.firmId];
    const where: string[] = ['firm_id = $1'];
    let i = 2;
    if (input.status) {
      where.push(`status = $${i++}`);
      params.push(input.status);
    }
    if (input.assignee_role) {
      where.push(`assignee_role = $${i++}`);
      params.push(input.assignee_role);
    }
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT id, subject_user_id, title, status, due_at
         FROM crm_tasks WHERE ${where.join(' AND ')}
        ORDER BY due_at ASC NULLS LAST,id LIMIT $${i++} OFFSET $${i++}`,
      [...params, input.limit + 1, decodeCursor(input.cursor)],
    );
    const next_cursor =
      r.rows.length > input.limit ? encodeCursor(decodeCursor(input.cursor) + input.limit) : null;
    r.rows = r.rows.slice(0, input.limit);
    const taskRefs = await refsFor(
      client,
      ctx.firmId,
      'task',
      r.rows.map((x) => Number(x.id)),
    );
    const trdRefs = await refsFor(
      client,
      ctx.firmId,
      'trader',
      r.rows.map((x) => Number(x.subject_user_id)).filter((n) => Number.isFinite(n)),
    );
    const rows = r.rows.map((x: Record<string, unknown>) => ({
      task_ref: taskRefs.get(Number(x.id)),
      subject_ref: x.subject_user_id ? (trdRefs.get(Number(x.subject_user_id)) ?? null) : null,
      status: x.status,
      due: x.due_at ? new Date(String(x.due_at)).toISOString().slice(0, 10) : null,
      untrusted_text: untrustedText(String(x.title ?? ''), 200),
    }));
    return singleResult({ tasks: rows, next_cursor }, `${rows.length} tasks`, {
      fieldClasses: ['T'],
      rowCount: rows.length,
    });
  },
});

tool({
  name: 'list_tags',
  tier: 'R',
  description: 'Tags in use, with count of accounts.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object(paginationSchema),
  handler: async (ctx, client, input: { limit: number; cursor?: string }) => {
    const r = await client.query(
      `SELECT tag, COUNT(*) AS accounts FROM mcp_account_tags WHERE firm_id = $1 GROUP BY tag ORDER BY accounts DESC,tag LIMIT $2 OFFSET $3`,
      [ctx.firmId, input.limit + 1, decodeCursor(input.cursor)],
    );
    const next_cursor =
      r.rows.length > input.limit ? encodeCursor(decodeCursor(input.cursor) + input.limit) : null;
    r.rows = r.rows.slice(0, input.limit);
    const rows = r.rows.map((x: Record<string, unknown>) => ({ tag: x.tag, accounts: Number(x.accounts) }));
    return singleResult({ tags: rows, next_cursor }, `${rows.length} tags`, { fieldClasses: ['P3'] });
  },
});

tool({
  name: 'list_reports',
  tier: 'R',
  description: 'Saved reports the assistant or staff created.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ type: z.string().max(40).optional(), ...paginationSchema }),
  handler: async (ctx, client, input: { type?: string; limit: number; cursor?: string }) => {
    const params: unknown[] = [ctx.firmId];
    let typeClause = '';
    if (input.type) {
      typeClause = 'AND type = $2';
      params.push(input.type);
    }
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT report_ref, type, title, "window", created_at, archived_at
         FROM partner_reports WHERE firm_id = $1 ${typeClause}
        ORDER BY created_at DESC,report_ref LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, input.limit + 1, decodeCursor(input.cursor)],
    );
    const next_cursor =
      r.rows.length > input.limit ? encodeCursor(decodeCursor(input.cursor) + input.limit) : null;
    r.rows = r.rows.slice(0, input.limit);
    const rows = r.rows.map((x: Record<string, unknown>) => ({
      report_ref: x.report_ref,
      type: x.type,
      title: untrustedText(String(x.title ?? ''), 120),
      window: x.window,
      archived: x.archived_at !== null,
      created_at: x.created_at ? new Date(String(x.created_at)).toISOString() : null,
    }));
    return singleResult({ reports: rows, next_cursor }, `${rows.length} reports`, {
      fieldClasses: ['P3', 'T'],
    });
  },
});

tool({
  name: 'get_report',
  tier: 'R',
  description: 'One saved report with metadata and body.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({ report_ref: refString('rep') }),
  refInputs: { report_ref: 'report' },
  handler: async (ctx, client, input: { report_ref: string }) => {
    const r = await client.query(
      `SELECT report_ref, type, title, "window", filters, body, row_counts, created_at
         FROM partner_reports WHERE firm_id = $1 AND report_ref = $2`,
      [ctx.firmId, input.report_ref],
    );
    if (!r.rows[0]) throw notFound();
    const x = r.rows[0] as Record<string, unknown>;
    return singleResult(
      {
        report_ref: x.report_ref,
        type: x.type,
        title: untrustedText(String(x.title ?? ''), 120),
        window: x.window,
        filters: applyAllowlist((x.filters ?? {}) as Record<string, unknown>, [
          'scope',
          'lookback_hours',
          'tier_id',
        ]),
        body: reportBody(x.body),
        row_counts: applyAllowlist((x.row_counts ?? {}) as Record<string, unknown>, [
          'rows',
          'findings',
          'clusters',
        ]),
        created_at: x.created_at ? new Date(String(x.created_at)).toISOString() : null,
      },
      `Report ${input.report_ref}`,
      { fieldClasses: ['P3', 'T'], targetRefs: [input.report_ref] },
    );
  },
});

tool({
  name: 'list_connections',
  tier: 'R',
  description:
    'Health of platform connections the firm uses (optional for v1 — spec 3.2 notes no firm-level health endpoint exists).',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object(paginationSchema),
  handler: async (ctx, client, input: { limit: number; cursor?: string }) => {
    const r = await client.query(
      'SELECT provider,status,last_sync_at FROM connections WHERE firm_id=$1 ORDER BY provider LIMIT $2 OFFSET $3',
      [ctx.firmId, input.limit + 1, decodeCursor(input.cursor)],
    );
    const next_cursor =
      r.rows.length > input.limit ? encodeCursor(decodeCursor(input.cursor) + input.limit) : null;
    r.rows = r.rows.slice(0, input.limit);
    return singleResult({ connections: r.rows, next_cursor }, 'Connection health', { fieldClasses: ['P3'] });
  },
});

tool({
  name: 'get_my_audit_trail',
  tier: 'R',
  description: 'What this key (or the firm) did: audit rows without parameters that contained personal data.',
  scopeGroups: READ_GROUPS,
  rateClass: 'read',
  schema: z.object({
    key: z.string().max(20).optional(),
    tool: z.string().max(60).optional(),
    since: z.string().datetime().optional(),
    ...paginationSchema,
  }),
  handler: async (
    ctx,
    client,
    input: { key?: string; tool?: string; since?: string; limit: number; cursor?: string },
  ) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId];
    const where: string[] = ['firm_id = $1'];
    let i = 2;
    if (input.key) {
      where.push(`key_id = $${i++}`);
      params.push(input.key);
    }
    if (input.tool) {
      where.push(`tool = $${i++}`);
      params.push(input.tool);
    }
    if (input.since) {
      where.push(`at > $${i++}`);
      params.push(input.since);
    }
    params.push(input.limit + 1, offset);
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT id, key_id, at, kind, tool, tier, outcome, error_code, target_refs,
              row_count, duration_ms, proposal_ref, undo_of, undoable
         FROM mcp_audit_log WHERE ${where.join(' AND ')}
        ORDER BY at DESC,id DESC LIMIT $${i++} OFFSET $${i++}`,
      params,
    );
    let rows = r.rows.map((x: Record<string, unknown>) => ({
      audit_id: Number(x.id),
      key_id: x.key_id,
      at: x.at ? new Date(String(x.at)).toISOString() : null,
      kind: x.kind,
      tool: x.tool,
      tier: x.tier,
      outcome: x.outcome,
      error_code: x.error_code,
      target_refs: x.target_refs,
      row_count: x.row_count,
      duration_ms: x.duration_ms,
      proposal_ref: x.proposal_ref,
      undo_of: x.undo_of ? Number(x.undo_of) : null,
      undoable: x.undoable,
    }));
    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} audit rows`,
      fieldClasses: ['P3'],
      rowCount: rows.length,
    };
  },
});

// ---------------------------------------------------------------------------
// Approval status tools (spec 3.6)
// ---------------------------------------------------------------------------
tool({
  name: 'list_proposals',
  tier: 'R',
  description: 'See what the assistant has proposed, with state and timing. Decider role shown, never name.',
  scopeGroups: APPROVAL_GROUPS,
  rateClass: 'read',
  schema: z.object({
    state: z
      .enum([
        'pending',
        'approved',
        'rejected',
        'expired',
        'stale',
        'failed',
        'withdrawn',
        'executed',
        'executing',
      ])
      .optional(),
    kind: z.string().max(60).optional(),
    ...paginationSchema,
  }),
  handler: async (ctx, client, input: { state?: string; kind?: string; limit: number; cursor?: string }) => {
    const offset = decodeCursor(input.cursor);
    const params: unknown[] = [ctx.firmId];
    const where: string[] = ['firm_id = $1'];
    let i = 2;
    if (input.state) {
      where.push(`state = $${i++}`);
      params.push(input.state);
    }
    if (input.kind) {
      where.push(`kind = $${i++}`);
      params.push(input.kind);
    }
    params.push(input.limit + 1, offset);
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT proposal_ref, kind, decided_role, target_kind, target_ref, state, created_at, expires_at,
              decided_at
         FROM partner_proposals WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC,proposal_ref LIMIT $${i++} OFFSET $${i++}`,
      params,
    );
    let rows = r.rows.map((x: Record<string, unknown>) => ({
      proposal_ref: x.proposal_ref,
      kind: x.kind,
      target: { type: x.target_kind, ref: x.target_ref },
      state: x.state,
      created_at: x.created_at ? new Date(String(x.created_at)).toISOString() : null,
      expires_at: x.expires_at ? new Date(String(x.expires_at)).toISOString() : null,
      decider_role: x.decided_role,
      decided_at: x.decided_at ? new Date(String(x.decided_at)).toISOString() : null,
    }));
    const truncated = rows.length > input.limit;
    rows = rows.slice(0, input.limit);
    return {
      data: { items: rows, next_cursor: truncated ? encodeCursor(offset + input.limit) : null },
      summary: `${rows.length} proposals`,
      fieldClasses: ['P3'],
      rowCount: rows.length,
    };
  },
});

tool({
  name: 'get_proposal',
  tier: 'R',
  description: 'One proposal in full, including decision note, execution result and any staleness diff.',
  scopeGroups: APPROVAL_GROUPS,
  rateClass: 'read',
  schema: z.object({ proposal_ref: refString('prp') }),
  refInputs: { proposal_ref: 'proposal' },
  handler: async (ctx, client, input: { proposal_ref: string }) => {
    const r = await client.query(`SELECT * FROM partner_proposals WHERE firm_id = $1 AND proposal_ref = $2`, [
      ctx.firmId,
      input.proposal_ref,
    ]);
    if (!r.rows[0]) throw notFound();
    const x = r.rows[0] as Record<string, unknown>;
    return singleResult(
      {
        proposal_ref: x.proposal_ref,
        kind: x.kind,
        state: x.state,
        target: { type: x.target_kind, ref: x.target_ref },
        params: applyAllowlist(x.params as Record<string, unknown>, [
          'reason',
          'scope',
          'resolution',
          'field',
          'new_value',
          'effective_from',
          'decision',
          'note',
          'notes',
          'pattern',
          'trader_refs',
          'rejection_reason',
        ]),
        firm: ctx.firmDisplayName,
        created_by_key: x.key_id,
        stale_diff: x.stale_diff,
        undo: {
          possible: ['account_suspend', 'account_unlock'].includes(String(x.kind)),
          how:
            x.kind === 'account_suspend'
              ? 'propose_account_unlock'
              : x.kind === 'account_unlock'
                ? 'propose_account_suspend'
                : null,
        },
        rationale: x.rationale ? untrustedText(String(x.rationale), 500) : null,
        evidence_refs: x.evidence_refs,
        precondition: x.precondition_snapshot
          ? {
              fingerprint: x.precondition_fingerprint,
              snapshot: applyAllowlist(x.precondition_snapshot as Record<string, unknown>, [
                'status',
                'standing',
                'locked',
                'lock_reason',
                'amount_minor',
                'currency',
                'value',
                'field',
                'phase',
                'balance_bucket',
                'exists',
                'members',
              ]),
            }
          : null,
        created_at: x.created_at ? new Date(String(x.created_at)).toISOString() : null,
        expires_at: x.expires_at ? new Date(String(x.expires_at)).toISOString() : null,
        decision: x.decided_at
          ? {
              role: x.decided_role,
              decided_at: new Date(String(x.decided_at)).toISOString(),
              note: x.decision_note ? untrustedText(String(x.decision_note), 300) : null,
            }
          : null,
        execution: x.executed_at
          ? {
              executed_at: new Date(String(x.executed_at)).toISOString(),
              result: applyAllowlist((x.execution_result ?? {}) as Record<string, unknown>, [
                'status',
                'ref',
                'state',
              ]),
              failure_reason: x.failure_reason,
            }
          : null,
      },
      `Proposal ${input.proposal_ref} (${String(x.state)})`,
      { fieldClasses: ['P3', 'T'], targetRefs: [input.proposal_ref] },
    );
  },
});

tool({
  name: 'get_approval_queue_summary',
  tier: 'R',
  description: 'How big is the approval queue: counts by state and kind, oldest pending age.',
  scopeGroups: APPROVAL_GROUPS,
  rateClass: 'read',
  schema: z.object({}),
  handler: async (ctx, client) => {
    const r = await client.query(
      `SELECT state, kind, COUNT(*) AS n FROM partner_proposals WHERE firm_id = $1 GROUP BY state, kind`,
      [ctx.firmId],
    );
    const oldest = await client.query(
      `SELECT MIN(created_at) AS oldest FROM partner_proposals WHERE firm_id = $1 AND state = 'pending'`,
      [ctx.firmId],
    );
    const byState: Record<string, number> = {};
    const byKind: Record<string, number> = {};
    for (const x of r.rows as Record<string, unknown>[]) {
      byState[String(x.state)] = (byState[String(x.state)] ?? 0) + Number(x.n);
      byKind[String(x.kind)] = (byKind[String(x.kind)] ?? 0) + Number(x.n);
    }
    const oldestPending = oldest.rows[0]?.oldest as Date | null;
    return singleResult(
      {
        by_state: byState,
        by_kind: byKind,
        oldest_pending_age_hours: oldestPending
          ? Math.floor((Date.now() - new Date(oldestPending).getTime()) / 3600000)
          : null,
      },
      'Queue summary',
      { fieldClasses: ['P3'] },
    );
  },
});
