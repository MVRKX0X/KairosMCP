import express, { type Request } from 'express';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type pg from 'pg';
import { decide, member, staffTx, publicSnapshot, canDecide, type Session, type Host } from './workflow.js';
import { createKey, rotateKey, revokeKey, keyEvent, authenticateKey } from '../db/keys.js';
import { computePrecondition, expireSweep, type ProposalRow } from '../db/proposals.js';
import { allTools } from '../tools/registry.js';
import { McpError, forbidden, notFound } from '../lib/errors.js';
import { runToolCall } from '../pipeline.js';
import { randomUUID } from 'node:crypto';
import '../tools/reads.js';
import '../tools/reads2.js';
import '../tools/reads3.js';
import '../tools/insights.js';
import '../tools/actions.js';
import '../tools/proposals.js';

export interface Dashboard {
  pool: pg.Pool;
  session: (req: Request) => Promise<Session | null>;
  csrf: (req: Request) => Promise<boolean>;
  host: Host;
  endpoint: string;
  target: (c: pg.PoolClient, firm: string, ref: string) => Promise<{ label: string; path: string }>;
}
const deny = () => forbidden('forbidden', 'permission denied');
const token = z.string().uuid();
const scopeSchema = z
  .array(z.string().refine((name) => allTools().some((t) => t.name === name)))
  .min(1)
  .max(63);
const decision = z
  .object({
    ref: z.string().regex(/^prp_[a-z2-7]{20}$/),
    approve: z.boolean(),
    version: z.number().int().positive(),
    note: z.string().max(500),
  })
  .strict();
const action = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('create'),
      name: z.string().trim().min(1).max(80),
      scopes: scopeSchema,
      share: z.boolean(),
      days: z.number().int().min(1).max(730),
      ips: z.array(z.string().max(80)).max(30),
    })
    .strict(),
  z.object({ op: z.literal('scopes'), id: token, scopes: scopeSchema, share: z.boolean() }).strict(),
  z.object({ op: z.enum(['rotate', 'exposed', 'revoke']), id: token }).strict(),
  z
    .object({
      op: z.literal('settings'),
      names: z.boolean(),
      actions: z.boolean(),
      proposals: z.boolean(),
      digest: z.boolean(),
      self: z.boolean(),
      threshold: z.number().int().nonnegative().nullable(),
    })
    .strict(),
]);
const admin = (role: string) => ['admin', 'super'].includes(role);
export function dashboard(d: Dashboard) {
  const router = express.Router();
  router.use(express.json({ limit: '64kb' }));
  router.use(async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const s = await d.session(req);
    if (!s || s.impersonating !== false || (req.method !== 'GET' && !(await d.csrf(req)))) throw deny();
    res.locals.session = s;
    res.locals.role = await staffTx(d.pool, s.firmId, (c) => member(c, s));
    next();
  });
  router.get('/state', async (req, res) => {
    const s = res.locals.session as Session;
    const f = s.firmId;
    await expireSweep(f);
    const result = await staffTx(d.pool, f, async (c) => {
      const role = await member(c, s);
      const firm = (
        await c.query(
          'SELECT display_name,status,sandbox,share_names,allow_actions,allow_proposals,daily_digest,no_self_approval,rewards_four_eyes_threshold_minor FROM firms WHERE id=$1',
          [f],
        )
      ).rows[0];
      const queue = (
        await c.query<ProposalRow & { name: string }>(
          `SELECT p.*,k.name FROM partner_proposals p JOIN partner_api_keys k ON k.firm_id=p.firm_id AND k.key_id=p.key_id
     WHERE p.firm_id=$1 ORDER BY (p.state='pending') DESC,p.created_at DESC LIMIT 200`,
          [f],
        )
      ).rows;
      const proposals = [];
      for (const p of queue) {
        const target = await d.target(c, f, p.target_ref);
        const row = {
          ref: p.proposal_ref,
          kind: p.kind,
          state: p.state,
          version: p.version,
          name: p.name,
          target,
          created: p.created_at,
          expires: p.expires_at,
          first: p.four_eyes_approver != null,
          can: canDecide(role, p.kind) && p.state === 'pending' && p.four_eyes_approver !== s.userId,
        };
        if (req.query.ref !== p.proposal_ref) {
          proposals.push(row);
          continue;
        }
        let current;
        try {
          current = (await computePrecondition(c, f, p.target_kind, Number(p.target_internal_id), p.params))
            .snapshot;
        } catch (e) {
          if (!(e instanceof McpError && e.code === 'not_found')) throw e;
          current = { missing: true };
        }
        const evidence = [];
        for (const item of p.evidence_refs as { ref: string }[])
          evidence.push(await d.target(c, f, item.ref));
        const fields = [
          'field',
          'new_value',
          'effective_from',
          'decision',
          'resolution',
          'scope',
          'trader_refs',
          'rejection_reason',
          'pattern',
        ];
        proposals.push({
          ...row,
          evidence,
          params: Object.fromEntries(Object.entries(p.params).filter(([k]) => fields.includes(k))),
          rationale: p.rationale,
          decision: p.decision_note,
          snapshot: publicSnapshot(p.precondition_snapshot),
          current: publicSnapshot(current),
          destinationChanged: current.destination_hash !== p.precondition_snapshot?.destination_hash,
        });
      }
      if (!admin(role)) return { firm, proposals, admin: false };
      const keys = (
        await c.query(
          `SELECT id,key_id,name,scopes,share_names,created_by,created_at,last_used_at,last_used_ip,expires_at,
      CASE WHEN status='active' AND expires_at<=now() THEN 'expired' ELSE status END AS status FROM partner_api_keys WHERE firm_id=$1 ORDER BY created_at DESC`,
          [f],
        )
      ).rows;
      const usage = (
        await c.query(
          `SELECT count(*) FILTER(WHERE at>=now()-interval '24 hours') AS day,count(*) AS week,
       count(*) FILTER(WHERE outcome='denied') AS blocked,count(*) FILTER(WHERE outcome='rate_limited') AS limits
       FROM mcp_audit_log WHERE firm_id=$1 AND kind='tool_call' AND at>=now()-interval '7 days'`,
          [f],
        )
      ).rows[0];
      const filters = z
        .object({
          tool: z.string().max(100).optional(),
          key: z.string().max(30).optional(),
          outcome: z.string().max(30).optional(),
          day: z.string().date().optional(),
          page: z.coerce.number().int().min(0).max(10000).default(0),
        })
        .parse(req.query);
      const activity = (
        await c.query(
          `SELECT at,kind,tool,key_id,tier,outcome,row_count,duration_ms,proposal_ref,request_id FROM mcp_audit_log
      WHERE firm_id=$1 AND ($2::text IS NULL OR tool=$2) AND ($3::text IS NULL OR key_id=$3)
      AND ($4::text IS NULL OR outcome=$4) AND ($5::date IS NULL OR (at AT TIME ZONE 'UTC')::date=$5)
      ORDER BY id DESC LIMIT 51 OFFSET $6`,
          [
            f,
            filters.tool ?? null,
            filters.key ?? null,
            filters.outcome ?? null,
            filters.day ?? null,
            filters.page * 50,
          ],
        )
      ).rows;
      return {
        firm,
        keys,
        proposals,
        usage,
        activity,
        admin: true,
        endpoint: d.endpoint,
        tools: allTools().map((t) => ({ name: t.name, tier: t.tier, groups: t.scopeGroups })),
      };
    });
    res.json(result);
  });
  router.get('/activity.csv', async (_req, res) => {
    const s = res.locals.session as Session;
    if (!admin(res.locals.role)) throw deny();
    res.attachment('assistant-activity.csv').type('text/csv');
    await staffTx(d.pool, s.firmId, async (c) => {
      await keyEvent(c, s.firmId, 'dashboard', s.userId, 'audit_export');
      let last = '0';
      res.write(
        'time,kind,tool,key,tier,outcome,rows,bytes,classes,masked,duration_ms,proposal,targets\\r\\n',
      );
      for (;;) {
        const rows = (
          await c.query(
            `SELECT id,at,kind,tool,key_id,tier,outcome,row_count,response_bytes,field_classes,pii_masked,
       duration_ms,proposal_ref,target_refs FROM mcp_audit_log WHERE firm_id=$1 AND id>$2 ORDER BY id LIMIT 500`,
            [s.firmId, last],
          )
        ).rows;
        for (const row of rows) {
          last = row.id;
          delete row.id;
          row.at = row.at.toISOString();
          const csv = Object.values(row)
            .map(
              (v) =>
                '"' +
                String(v ?? '')
                  .replace(/^[=+@-]/, "'")
                  .replaceAll('"', '""') +
                '"',
            )
            .join(',');
          res.write(csv + '\\r\\n');
        }
        if (rows.length < 500 || res.destroyed) break;
      }
    });
    res.end();
  });
  router.post('/decide', async (req, res) => {
    const s = res.locals.session as Session;
    const v = decision.parse(req.body);
    res.json(await decide(d.pool, s, v.ref, v.version, v.approve, v.note, d.host));
  });
  router.post('/test', async (req, res) => {
    const s = res.locals.session as Session;
    if (!admin(res.locals.role)) throw deny();
    const key = z.string().max(90).parse(req.body.key);
    const ctx = await authenticateKey(key, req.ip ?? null, 'dashboard test', randomUUID());
    if (ctx.firmId !== s.firmId) throw deny();
    const out = await runToolCall(ctx, 'get_firm_profile', {});
    res.status(out.status).json(out.body);
  });
  router.post('/manage', async (req, res) => {
    const s = res.locals.session as Session;
    const f = s.firmId;
    const v = action.parse(req.body);
    const result = await staffTx(d.pool, f, async (c) => {
      if (!admin(await member(c, s)) || !s.stepUp) throw deny();
      const firm = (await c.query('SELECT * FROM firms WHERE id=$1 FOR UPDATE', [f])).rows[0];
      if (v.op === 'settings') {
        await c.query(
          `UPDATE firms SET share_names=$2,allow_actions=$3,allow_proposals=$4,daily_digest=$5,no_self_approval=$6,rewards_four_eyes_threshold_minor=$7 WHERE id=$1`,
          [f, v.names, v.actions, v.proposals, v.digest, v.self, v.threshold],
        );
        await keyEvent(c, f, 'dashboard', s.userId, 'settings', v);
        return { ok: true };
      }
      if (v.op === 'create' || v.op === 'scopes') {
        const scopes = [...new Set(v.scopes)];
        if (
          allTools().some(
            (t) =>
              scopes.includes(t.name) &&
              ((t.tier === 'L' && !firm.allow_actions) || (t.tier === 'P' && !firm.allow_proposals)),
          )
        )
          throw deny();
        if (v.share && !firm.share_names) throw deny();
        if (v.op === 'create')
          return createKey(
            {
              firmId: f,
              createdBy: s.userId,
              scopes,
              name: v.name,
              expiresInDays: v.days,
              ipAllowlist: v.ips,
              shareNames: v.share,
              live: !firm.sandbox,
            },
            c,
          );
        const updated = await c.query(
          "UPDATE partner_api_keys SET scopes=$3,share_names=$4 WHERE firm_id=$1 AND id=$2 AND status='active' RETURNING key_id",
          [f, v.id, scopes, v.share],
        );
        if (!updated.rowCount) throw notFound();
        await keyEvent(c, f, updated.rows[0].key_id, s.userId, 'scope_change', { scopes, share: v.share });
        return { ok: true };
      }
      if (v.op === 'revoke') {
        await revokeKey(v.id, s.userId, 'dashboard', f, c);
        return { ok: true };
      }
      return rotateKey(c, f, v.id, s.userId, v.op === 'exposed');
    });
    res.json(result);
  });
  router.use(
    express.static(fileURLToPath(new URL('../../dashboard', import.meta.url)), { index: 'index.html' }),
  );
  router.use((err: unknown, _req: Request, res: express.Response, _next: express.NextFunction) => {
    void _next;
    res
      .status(err instanceof McpError ? err.status : err instanceof z.ZodError ? 400 : 500)
      .json({ error: err instanceof McpError ? err.message : 'Unable to complete this request' });
  });
  return router;
}
