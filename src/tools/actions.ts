import { z } from 'zod';
import type { ToolResult } from './registry.js';
import { registerTool, refString, idempotencySchema, windowSchema } from './registry.js';
import { resolveRef, refsFor } from '../db/refs.js';
import { notFound, conflict } from '../lib/errors.js';
import { newRef } from '../lib/refs.js';
import type { FirmContext } from '../lib/context.js';
import type pg from 'pg';

/**
 * Low-risk action tools (spec 3.4), tier L. These run immediately, are
 * logged, write only to new firm-scoped tables, and are undoable where
 * possible. None of them touches accounts, prop_*, profiles, money, or any
 * trader-visible state.
 */
const GROUPS = ['group:actions'];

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

const TAG_RE = /^[a-z0-9][a-z0-9-_]{0,31}$/;

tool({
  name: 'tag_accounts',
  tier: 'L',
  description:
    "Add or remove internal labels on accounts. Labels are visible only to the firm's staff. Undo via undo_action.",
  scopeGroups: GROUPS,
  rateClass: 'action',
  schema: z.object({
    account_refs: z.array(refString('acc')).min(1).max(50),
    add: z.array(z.string().regex(TAG_RE)).max(10).optional(),
    remove: z.array(z.string().regex(TAG_RE)).max(10).optional(),
    reason: z.string().min(1).max(500),
    ...idempotencySchema,
  }),
  refInputs: { account_refs: 'account' },
  handler: async (
    ctx,
    client,
    input: {
      account_refs: string[];
      add?: string[];
      remove?: string[];
      reason: string;
    },
  ) => {
    const before: Record<string, string[]> = {};
    const after: Record<string, string[]> = {};
    let changed = 0;
    for (const ref of new Set(input.account_refs)) {
      const accId = await resolveRef(client, ctx.firmId, 'account', ref);
      const cur = await client.query(
        'SELECT tag FROM mcp_account_tags WHERE firm_id = $1 AND account_internal_id = $2',
        [ctx.firmId, accId],
      );
      const tagsBefore = cur.rows.map((x: Record<string, unknown>) => String(x.tag));
      before[ref] = tagsBefore;
      for (const t of input.remove ?? []) {
        await client.query(
          'DELETE FROM mcp_account_tags WHERE firm_id = $1 AND account_internal_id = $2 AND tag = $3',
          [ctx.firmId, accId, t],
        );
      }
      for (const t of input.add ?? []) {
        if (
          new Set([...tagsBefore.filter((tag) => !input.remove?.includes(tag)), ...(input.add ?? [])]).size >
          5
        ) {
          throw conflict(`account ${ref} would exceed 5 tags`);
        }
        await client.query(
          'INSERT INTO mcp_account_tags (firm_id, account_internal_id, tag) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [ctx.firmId, accId, t],
        );
      }
      const next = await client.query(
        'SELECT tag FROM mcp_account_tags WHERE firm_id = $1 AND account_internal_id = $2',
        [ctx.firmId, accId],
      );
      after[ref] = next.rows.map((x: Record<string, unknown>) => String(x.tag));
      if (tagsBefore.sort().join() !== after[ref]!.sort().join()) changed++;
    }
    return {
      data: { accounts_changed: changed, tags_before: before, tags_after: after },
      summary: `Tagged ${changed} accounts`,
      fieldClasses: ['P1'],
      targetRefs: input.account_refs,
      beforeState: before as unknown as Record<string, unknown>,
      afterState: after as unknown as Record<string, unknown>,
      undoable: true,
    };
  },
});

tool({
  name: 'create_report',
  tier: 'L',
  description: 'Create a saved report from a fixed template. Undo archives (soft delete).',
  scopeGroups: GROUPS,
  rateClass: 'action',
  schema: z.object({
    type: z.enum(['weekly_ops', 'breach_summary', 'rewards_liability', 'conversion', 'cohort']),
    window: windowSchema,
    filters: z
      .object({ tier_id: refString('tir').optional() })
      .strict()
      .optional(),
    title: z.string().max(120).optional(),
    ...idempotencySchema,
  }),
  handler: async (
    ctx,
    client,
    input: { type: string; window: '7d' | '30d' | '90d'; filters?: Record<string, unknown>; title?: string },
  ) => {
    const days = input.window === '7d' ? 7 : input.window === '30d' ? 30 : 90;
    const tier = input.filters?.tier_id
      ? await resolveRef(client, ctx.firmId, 'tier', String(input.filters.tier_id))
      : null;
    const query = {
      breach_summary: `SELECT v.rule_type,v.severity,count(*)::int AS n FROM prop_rule_violations v JOIN accounts a
        ON (a.id,a.firm_id)=(v.account_id,v.firm_id) WHERE a.firm_id=$1 AND v.created_at>now()-$2::int*interval '1 day'
        AND ($3::bigint IS NULL OR a.tier_id=$3) GROUP BY 1,2 ORDER BY 3 DESC`,
      rewards_liability: `SELECT r.status,r.currency,count(*)::int AS requests,sum(r.amount_minor) AS total_minor
        FROM prop_reward_requests r JOIN accounts a ON (a.id,a.firm_id)=(r.account_id,r.firm_id)
        WHERE a.firm_id=$1 AND r.requested_at>now()-$2::int*interval '1 day' AND ($3::bigint IS NULL OR a.tier_id=$3) GROUP BY 1,2`,
      weekly_ops: `SELECT status,count(*)::int AS accounts,count(*) FILTER (WHERE locked)::int AS locked,
        sum(pnl_minor) AS simulated_pnl_minor FROM accounts WHERE firm_id=$1 AND updated_at>now()-$2::int*interval '1 day'
        AND ($3::bigint IS NULL OR tier_id=$3) GROUP BY status`,
      conversion: `SELECT count(*)::int AS bought,count(last_trade_at)::int AS started,count(target_reached_at)::int AS reached,
        count(passed_at)::int AS passed,count(*) FILTER(WHERE evaluation_phase='post-evaluation')::int AS post_eval
        FROM accounts WHERE firm_id=$1 AND created_at>now()-$2::int*interval '1 day' AND ($3::bigint IS NULL OR tier_id=$3)`,
      cohort: `SELECT date_trunc('week',created_at) AS week,count(*)::int AS accounts,count(passed_at)::int AS passed,
        count(*) FILTER (WHERE status='breached')::int AS breached FROM accounts WHERE firm_id=$1
        AND created_at>now()-$2::int*interval '1 day' AND ($3::bigint IS NULL OR tier_id=$3) GROUP BY 1 ORDER BY 1`,
    };
    const rows = (await client.query(query[input.type as keyof typeof query], [ctx.firmId, days, tier])).rows;
    const body = { rows };
    const reportRef = newRef('report');
    const title = input.title ?? `${input.type} ${input.window}`;
    await client.query(
      `INSERT INTO partner_reports (report_ref, firm_id, type, title, "window", filters, body, row_counts, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        reportRef,
        ctx.firmId,
        input.type,
        title,
        input.window,
        JSON.stringify(input.filters ?? {}),
        JSON.stringify(body),
        JSON.stringify({
          rows: (() => {
            const k = Object.keys(body)[0];
            const v = k ? (body as Record<string, unknown>)[k] : undefined;
            return Array.isArray(v) ? v.length : 1;
          })(),
        }),
        ctx.keyId,
      ],
    );
    return {
      data: {
        report_ref: reportRef,
        type: input.type,
        title,
        window: input.window,
        body,
        row_counts: { rows: rows.length },
      },
      summary: `Report ${reportRef} created`,
      fieldClasses: ['P3'],
      targetRefs: [reportRef],
      undoable: true,
    };
  },
});

tool({
  name: 'create_internal_alert',
  tier: 'L',
  description:
    "Raise an alert in the firm's own dashboard and optional staff notification. Never to traders. Undo dismisses.",
  scopeGroups: GROUPS,
  rateClass: 'action',
  schema: z.object({
    title: z.string().min(1).max(200),
    body: z.string().max(1000).optional(),
    severity: z.enum(['info', 'warning', 'high']),
    subject_refs: z.array(z.string().max(40)).max(10).optional(),
    notify_roles: z
      .array(z.enum(['risk', 'finance', 'admin', 'super', 'support', 'viewer']))
      .max(6)
      .optional(),
    ...idempotencySchema,
  }),
  handler: async (
    ctx,
    client,
    input: {
      title: string;
      body?: string;
      severity: string;
      subject_refs?: string[];
      notify_roles?: string[];
    },
  ) => {
    const alertRef = newRef('alert');
    await client.query(
      `INSERT INTO partner_alerts (alert_ref, firm_id, kind, severity, title, body, subject_refs, notify_roles, created_by)
       VALUES ($1,$2,'assistant_raised',$3,$4,$5,$6,$7,$8)`,
      [
        alertRef,
        ctx.firmId,
        input.severity,
        input.title,
        input.body ?? null,
        JSON.stringify(input.subject_refs ?? []),
        input.notify_roles ?? null,
        ctx.keyId,
      ],
    );
    if (input.notify_roles?.length)
      await client.query(
        "INSERT INTO mcp_outbox(firm_id,event,ref,kind) VALUES($1,'alert',$2,'assistant_raised')",
        [ctx.firmId, alertRef],
      );
    return {
      data: { alert_ref: alertRef, severity: input.severity, status: 'open' },
      summary: `Alert ${alertRef} raised`,
      fieldClasses: ['P3'],
      targetRefs: [alertRef, ...(input.subject_refs ?? [])],
      undoable: true,
    };
  },
});

tool({
  name: 'acknowledge_alert',
  tier: 'L',
  description: 'Mark an alert as seen. Undo reopens.',
  scopeGroups: GROUPS,
  rateClass: 'action',
  schema: z.object({
    alert_ref: refString('alr'),
    note: z.string().max(500).optional(),
    ...idempotencySchema,
  }),
  refInputs: { alert_ref: 'alert' },
  handler: async (ctx, client, input: { alert_ref: string; note?: string }) => {
    const before = await client.query(
      `SELECT status FROM partner_alerts WHERE firm_id = $1 AND alert_ref = $2`,
      [ctx.firmId, input.alert_ref],
    );
    if (!before.rows[0]) throw notFound();
    const r = await client.query(
      `UPDATE partner_alerts SET status = 'acknowledged', acknowledgement=$3,updated_at = now()
        WHERE firm_id = $1 AND alert_ref = $2 AND status = 'open' RETURNING status`,
      [ctx.firmId, input.alert_ref, input.note ?? null],
    );
    if (!r.rows[0]) throw conflict('alert is not open');
    return {
      data: { alert_ref: input.alert_ref, status: 'acknowledged' },
      summary: `Alert ${input.alert_ref} acknowledged`,
      fieldClasses: ['P3'],
      targetRefs: [input.alert_ref],
      beforeState: { status: String(before.rows[0].status) },
      afterState: { status: 'acknowledged' },
      undoable: true,
    };
  },
});

tool({
  name: 'run_breach_review',
  tier: 'L',
  description:
    'Re-evaluate stored violations and near-limit accounts against the current tier rules and return findings. Read-only on trader state; findings go to partner_reviews. Undo archives.',
  scopeGroups: GROUPS,
  rateClass: 'review',
  schema: z.object({
    scope: z.enum(['all', 'tier', 'accounts']).default('all'),
    tier_id: refString('tir').optional(),
    account_refs: z.array(refString('acc')).max(50).optional(),
    window: windowSchema,
    save_as_report: z.boolean().default(false),
    ...idempotencySchema,
  }),
  refInputs: { tier_id: 'tier', account_refs: 'account' },
  handler: async (
    ctx,
    client,
    input: {
      scope: string;
      tier_id?: string;
      account_refs?: string[];
      window: '7d' | '30d' | '90d';
      save_as_report: boolean;
    },
  ) => {
    const days = input.window === '7d' ? 7 : input.window === '30d' ? 30 : 90;
    if (
      (input.scope === 'tier' && !input.tier_id) ||
      (input.scope === 'accounts' && !input.account_refs?.length)
    )
      throw conflict('scope requires references');
    const params: unknown[] = [ctx.firmId, String(days)];
    let scopeClause = '';
    if (input.scope === 'tier' && input.tier_id) {
      const tierId = await resolveRef(client, ctx.firmId, 'tier', input.tier_id);
      scopeClause = 'AND a.tier_id = $3';
      params.push(tierId);
    } else if (input.scope === 'accounts' && input.account_refs?.length) {
      const ids: number[] = [];
      for (const ref of input.account_refs) ids.push(await resolveRef(client, ctx.firmId, 'account', ref));
      scopeClause = `AND a.id = ANY($3)`;
      params.push(ids);
    }
    const r = await client.query(
      // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
      `SELECT a.id AS account_id, a.balance_minor, a.daily_start_balance_minor, a.equity_minor,
              t.soft_daily_drawdown_minor, t.hard_loss_limit_minor, t.starting_balance_minor,
              t.label AS tier_label,ARRAY(SELECT v.id FROM prop_rule_violations v WHERE v.firm_id=a.firm_id AND v.account_id=a.id
                AND v.created_at>=now()-$2::int*interval '1 day' ORDER BY v.created_at DESC LIMIT 20) AS violations
         FROM accounts a LEFT JOIN prop_tiers t ON t.id = a.tier_id AND t.firm_id = a.firm_id
        WHERE a.firm_id = $1 AND a.status IN ('active','locked') ${scopeClause}
        LIMIT 500`,
      params,
    );
    const accRefs = await refsFor(
      client,
      ctx.firmId,
      'account',
      r.rows.map((x) => Number(x.account_id)),
    );
    const vio = await refsFor(
      client,
      ctx.firmId,
      'violation',
      r.rows.flatMap((x) => x.violations.map(Number)),
    );
    const findings = r.rows.map((x: Record<string, unknown>) => {
      const checks: Array<{ rule: string; status: string; evidence: unknown }> = [];
      if (
        [x.daily_start_balance_minor, x.starting_balance_minor, x.equity_minor, x.balance_minor].includes(
          null,
        )
      ) {
        checks.push({ rule: 'balances', status: 'data gap', evidence: null });
      } else if (x.soft_daily_drawdown_minor === null || x.hard_loss_limit_minor === null) {
        checks.push({ rule: 'tier_limits', status: 'rule not configured', evidence: null });
      } else {
        const dailyUsed = Math.max(0, Number(x.daily_start_balance_minor ?? 0) - Number(x.equity_minor ?? 0));
        const hardUsed = Math.max(0, Number(x.starting_balance_minor ?? 0) - Number(x.balance_minor ?? 0));
        checks.push({
          rule: 'soft_daily_drawdown',
          status:
            dailyUsed >= Number(x.soft_daily_drawdown_minor)
              ? 'confirmed'
              : dailyUsed / Number(x.soft_daily_drawdown_minor) >= 0.8
                ? 'borderline'
                : 'clear',
          evidence: { used_minor: dailyUsed, allowed_minor: Number(x.soft_daily_drawdown_minor) },
        });
        checks.push({
          rule: 'hard_loss_limit',
          status:
            hardUsed >= Number(x.hard_loss_limit_minor)
              ? 'confirmed'
              : hardUsed / Number(x.hard_loss_limit_minor) >= 0.8
                ? 'borderline'
                : 'clear',
          evidence: { used_minor: hardUsed, allowed_minor: Number(x.hard_loss_limit_minor) },
        });
      }
      return {
        account_ref: accRefs.get(Number(x.account_id)),
        tier: x.tier_label,
        findings: checks,
        evidence: (x.violations as string[]).map((id) => ({ kind: 'violation', ref: vio.get(+id) })),
      };
    });
    let reportRef: string | null = null;
    if (input.save_as_report) {
      reportRef = newRef('report');
      await client.query(
        `INSERT INTO partner_reports (report_ref, firm_id, type, title, "window", filters, body, row_counts, created_by)
         VALUES ($1,$2,'breach_summary','Breach review',$3,$4,$5,$6,$7)`,
        [
          reportRef,
          ctx.firmId,
          input.window,
          JSON.stringify({ scope: input.scope }),
          JSON.stringify(findings),
          JSON.stringify({ findings: findings.length }),
          ctx.keyId,
        ],
      );
    }
    const reviewRef = newRef('report');
    await client.query(
      `INSERT INTO partner_reviews (review_ref, firm_id, kind, params, findings, report_ref, created_by)
       VALUES ($1,$2,'breach_review',$3,$4,$5,$6)`,
      [
        reviewRef,
        ctx.firmId,
        JSON.stringify({ scope: input.scope, window: input.window }),
        JSON.stringify(findings),
        reportRef,
        ctx.keyId,
      ],
    );
    return {
      data: {
        review_ref: reviewRef,
        findings: findings.slice(0, 200),
        truncated: findings.length > 200,
        report_ref: reportRef,
      },
      summary: `Breach review: ${findings.length} accounts checked`,
      fieldClasses: ['P1', 'P3'],
      targetRefs: [reviewRef, ...(reportRef ? [reportRef] : [])],
      undoable: true,
    };
  },
});

tool({
  name: 'run_copy_trading_review',
  tier: 'L',
  description:
    "Look for group or copy trading patterns across the firm's traders and return findings. Does not create flags, lock accounts or contact anyone. Undo archives.",
  scopeGroups: GROUPS,
  rateClass: 'review',
  schema: z.object({
    lookback_hours: z.number().int().min(1).max(720).default(168),
    scope: z.enum(['all']).default('all'),
    save_as_report: z.boolean().default(false),
    ...idempotencySchema,
  }),
  handler: async (ctx, client, input: { lookback_hours: number; save_as_report: boolean }) => {
    // Heuristic clusters: same symbol+side opens within 60s across different
    // users. Source failures must fail the review rather than clear it.
    const r = await client.query(
      `SELECT symbol, side, date_trunc('minute', opened_at) AS bucket,
                array_agg(DISTINCT a.user_id) AS users
           FROM trades tr JOIN accounts a ON a.id = tr.account_id AND a.firm_id = tr.firm_id
          WHERE tr.firm_id = $1 AND tr.opened_at > now() - ($2 || ' hours')::interval
          GROUP BY symbol, side, bucket
         HAVING COUNT(DISTINCT a.user_id) >= 3
          ORDER BY bucket DESC LIMIT 50`,
      [ctx.firmId, String(input.lookback_hours)],
    );
    const allUsers = r.rows.flatMap((x) => (x.users as number[]).map(Number));
    const trdRefs = await refsFor(client, ctx.firmId, 'trader', allUsers);
    const clusters = r.rows.map((x: Record<string, unknown>) => ({
      symbol: x.symbol,
      side: x.side,
      bucket: x.bucket instanceof Date ? x.bucket.toISOString() : x.bucket,
      trader_refs: ((x.users as number[]) ?? []).map((id) => trdRefs.get(Number(id))),
      evidence: (x.users as string[]).map((id) => ({ kind: 'trader', ref: trdRefs.get(+id) })),
      pattern: 'same_symbol_same_side_same_minute',
      strength: Math.min(1, ((x.users as number[] | null) ?? []).length / 5),
    }));
    let reportRef: string | null = null;
    if (input.save_as_report) {
      reportRef = newRef('report');
      await client.query(
        `INSERT INTO partner_reports (report_ref, firm_id, type, title, "window", filters, body, row_counts, created_by)
         VALUES ($1,$2,'breach_summary','Copy trading review','7d',$3,$4,$5,$6)`,
        [
          reportRef,
          ctx.firmId,
          JSON.stringify({ lookback_hours: input.lookback_hours }),
          JSON.stringify(clusters),
          JSON.stringify({ clusters: clusters.length }),
          ctx.keyId,
        ],
      );
    }
    const reviewRef = newRef('report');
    await client.query(
      `INSERT INTO partner_reviews (review_ref, firm_id, kind, params, findings, report_ref, created_by)
       VALUES ($1,$2,'copy_trading_review',$3,$4,$5,$6)`,
      [
        reviewRef,
        ctx.firmId,
        JSON.stringify({ lookback_hours: input.lookback_hours }),
        JSON.stringify(clusters),
        reportRef,
        ctx.keyId,
      ],
    );
    return {
      data: { review_ref: reviewRef, clusters, report_ref: reportRef },
      summary: `Copy trading review: ${clusters.length} candidate clusters`,
      fieldClasses: ['P1'],
      targetRefs: [reviewRef, ...(reportRef ? [reportRef] : [])],
      undoable: true,
    };
  },
});

tool({
  name: 'undo_action',
  tier: 'L',
  description:
    "Reverse one of this key's own earlier low-risk actions, if undoable and the target is still in the state the action left it.",
  scopeGroups: GROUPS,
  rateClass: 'action',
  schema: z.object({ audit_ref: z.number().int().positive(), ...idempotencySchema }),
  handler: async (ctx, client, input: { audit_ref: number }) => {
    const r = await client.query(
      `SELECT id, tool, undoable, before_state, after_state, target_refs, key_id
         FROM mcp_audit_log WHERE firm_id = $1 AND id = $2`,
      [ctx.firmId, input.audit_ref],
    );
    const row = r.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw notFound();
    if (row.key_id !== ctx.keyId) throw conflict('only the same key can undo its own action');
    if (row.undoable !== true) throw conflict('action is not undoable');
    const already = await client.query(
      `SELECT 1 FROM mcp_audit_log WHERE firm_id = $1 AND undo_of = $2 LIMIT 1`,
      [ctx.firmId, input.audit_ref],
    );
    if (already.rowCount) throw conflict('already undone');

    const before = (row.before_state ?? {}) as Record<string, unknown>;
    const targetRefs = (row.target_refs ?? []) as string[];
    let undone = '';
    if (row.tool === 'tag_accounts') {
      for (const [ref, tags] of Object.entries(before)) {
        const accId = await resolveRef(client, ctx.firmId, 'account', ref);
        const now = await client.query(
          'SELECT tag FROM mcp_account_tags WHERE firm_id=$1 AND account_internal_id=$2',
          [ctx.firmId, accId],
        );
        if (
          now.rows
            .map((x) => x.tag)
            .sort()
            .join() !== (row.after_state as Record<string, string[]>)[ref]!.slice().sort().join()
        )
          throw conflict('tags changed');
        await client.query('DELETE FROM mcp_account_tags WHERE firm_id = $1 AND account_internal_id = $2', [
          ctx.firmId,
          accId,
        ]);
        for (const tag of tags as string[]) {
          await client.query(
            'INSERT INTO mcp_account_tags (firm_id, account_internal_id, tag) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
            [ctx.firmId, accId, tag],
          );
        }
      }
      undone = 'tag_accounts restored to before state';
    } else if (row.tool === 'create_report') {
      const ref = targetRefs[0];
      if (!ref) throw conflict('no target recorded');
      const updated = await client.query(
        'UPDATE partner_reports SET archived_at = now() WHERE firm_id = $1 AND report_ref = $2 AND archived_at IS NULL',
        [ctx.firmId, ref],
      );
      if (!updated.rowCount) throw conflict('target changed');
      undone = 'report archived';
    } else if (row.tool === 'create_internal_alert') {
      const ref = targetRefs[0];
      if (!ref) throw conflict('no target recorded');
      const updated = await client.query(
        `UPDATE partner_alerts SET status = 'dismissed', updated_at = now() WHERE firm_id = $1 AND alert_ref = $2 AND status='open'`,
        [ctx.firmId, ref],
      );
      if (!updated.rowCount) throw conflict('target changed');
      undone = 'alert dismissed';
    } else if (row.tool === 'acknowledge_alert') {
      const ref = targetRefs[0];
      if (!ref) throw conflict('no target recorded');
      const updated = await client.query(
        `UPDATE partner_alerts SET status = 'open', acknowledgement=NULL,updated_at = now() WHERE firm_id = $1 AND alert_ref = $2 AND status = 'acknowledged'`,
        [ctx.firmId, ref],
      );
      if (!updated.rowCount) throw conflict('target changed');
      undone = 'alert reopened';
    } else if (row.tool === 'run_breach_review' || row.tool === 'run_copy_trading_review') {
      const ref = targetRefs[0];
      if (!ref) throw conflict('no target recorded');
      const updated = await client.query(
        'UPDATE partner_reviews SET archived_at = now() WHERE firm_id = $1 AND review_ref = $2 AND archived_at IS NULL',
        [ctx.firmId, ref],
      );
      if (!updated.rowCount) throw conflict('target changed');
      if (
        targetRefs[1] &&
        !(
          await client.query(
            'UPDATE partner_reports SET archived_at=now() WHERE firm_id=$1 AND report_ref=$2 AND archived_at IS NULL',
            [ctx.firmId, targetRefs[1]],
          )
        ).rowCount
      )
        throw conflict('report changed');
      undone = 'review archived';
    } else {
      throw conflict(`tool ${String(row.tool)} cannot be undone`);
    }
    return {
      data: { undone, audit_ref: input.audit_ref },
      summary: `Undid ${String(row.tool)}`,
      fieldClasses: ['P3'],
      targetRefs,
      undoOf: input.audit_ref,
      beforeState: row.after_state as Record<string, unknown>,
      afterState: before,
      undoable: false, // an undo is logged and is not undoable (spec 6.6)
    };
  },
});
