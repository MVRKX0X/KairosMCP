// Mount only in the platform operations application, never in the partner dashboard.
import express, { type Request } from 'express';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { writeAudit } from '../db/audit.js';
import { getTool } from '../tools/registry.js';
import { McpError, notFound, forbidden } from '../lib/errors.js';

interface Operator {
  userId: number;
  role: string;
  stepUp: boolean;
  impersonating: boolean;
}
interface Options {
  pool: pg.Pool;
  session: (req: Request) => Promise<Operator | null>;
  csrf: (req: Request) => Promise<boolean>;
}
const invalid = () => forbidden('forbidden', 'operations access required');
const change = z
  .object({ scope: z.string().max(110), paused: z.boolean(), reason: z.string().trim().min(1).max(300) })
  .strict();
const lookup = z
  .object({
    firms: z.array(z.string().uuid()).min(1).max(20),
    before: z
      .string()
      .regex(/^[0-9]{1,18}$/)
      .optional(),
  })
  .strict();

export function operations(d: Options) {
  const router = express.Router();
  router.use(express.json({ limit: '8kb' }));
  router.post(['/activity', '/switch'], async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = await d.session(req);
    if (
      !actor ||
      actor.impersonating !== false ||
      !Number.isSafeInteger(actor.userId) ||
      !['support', 'admin'].includes(actor.role) ||
      !(await d.csrf(req))
    )
      throw invalid();
    const switching = req.path.replace(/\/$/, '').toLowerCase() === '/switch';
    if (switching && (actor.role !== 'admin' || !actor.stepUp)) throw invalid();
    const v = switching ? change.parse(req.body) : null;
    const search = v ? null : lookup.parse(req.body);
    const c = await d.pool.connect();
    try {
      await c.query(
        "BEGIN; SET LOCAL ROLE kairos_mcp_ops; SET LOCAL search_path=pg_catalog,public; SET LOCAL statement_timeout='10s'",
      );
      let firms: string[] = [];
      let previous = false;
      if (v) {
        const { scope, paused, reason } = v;
        if (scope.startsWith('firm:')) firms = [z.string().uuid().parse(scope.slice(5)).toLowerCase()];
        else if (/^key:[a-z2-7]{8}$/.test(scope))
          firms = (
            await c.query('SELECT firm_id FROM partner_api_keys WHERE key_id=$1', [scope.slice(4)])
          ).rows.map((x) => x.firm_id);
        else if (
          ['global', 'actions', 'proposals'].includes(scope) ||
          (scope.startsWith('tool:') && getTool(scope.slice(5)))
        )
          firms = (await c.query('SELECT id FROM firms ORDER BY id')).rows.map((x) => x.id);
        else throw invalid();
        if (!firms.length || (scope.startsWith('firm:') && scope !== 'firm:' + firms[0])) throw notFound();
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,43))', [scope]);
        previous =
          (await c.query('SELECT "on" FROM mcp_kill_switch WHERE scope=$1', [scope])).rows[0]?.on ?? false;
        await c.query(
          `INSERT INTO mcp_kill_switch(scope,"on",note,changed_by) VALUES($1,$2,$3,$4)
      ON CONFLICT(scope) DO UPDATE SET "on"=excluded."on",note=excluded.note,changed_by=excluded.changed_by,changed_at=now()`,
          [scope, paused, reason, String(actor.userId)],
        );
      } else firms = [...new Set(search!.firms.map((f) => f.toLowerCase()))].sort();
      const rows = [];
      for (const firmId of firms) {
        if (!(await c.query('SELECT id FROM firms WHERE id=$1', [firmId])).rowCount) throw notFound();
        await c.query("SELECT set_config('app.firm_id',$1,true)", [firmId]);
        if (!v)
          rows.push(
            ...(
              await c.query(
                `SELECT id,at,firm_id,key_id,tool,outcome,kind,proposal_ref
       FROM mcp_audit_log WHERE firm_id=$1 AND ($2::bigint IS NULL OR id<$2) ORDER BY id DESC LIMIT 100`,
                [firmId, search?.before ?? null],
              )
            ).rows,
          );
        await writeAudit(
          c,
          { firmId, keyId: 'ops', requestId: randomUUID(), ip: null, userAgent: 'operations' },
          {
            kind: v ? 'kill_switch' : 'tool_call',
            tool: v ? 'switch' : 'operations_activity',
            outcome: 'ok',
            params: v ? { reason: v.reason } : {},
            afterState: { actor: actor.userId, ...(v ? { scope: v.scope, paused: v.paused } : {}) },
            ...(v ? { beforeState: { paused: previous } } : {}),
          },
        );
      }
      await c.query('COMMIT');
      res.json(
        v
          ? { ok: true }
          : { items: rows.sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1)).slice(0, 100) },
      );
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  });
  router.use((err: unknown, _req: Request, res: express.Response, next: express.NextFunction) => {
    void next;
    res
      .status(err instanceof McpError ? err.status : err instanceof z.ZodError ? 400 : 500)
      .json({ error: 'operations request failed' });
  });
  return router;
}
