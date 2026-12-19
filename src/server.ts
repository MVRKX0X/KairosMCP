import express, { type Request, type Response } from 'express';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';
import { logger } from './lib/logger.js';
import { authenticateKey, recordAuthFailure, isIpBlocked, createKey, revokeKey, listKeys, rotateKey } from './db/keys.js';
import { parseKey } from './lib/refs.js';
import { dispatch } from './jsonrpc.js';
import { withFirmWrite } from './db/pool.js';
import { decideProposal, expireSweep } from './db/proposals.js';
import { claimForExecution, recordExecutionResult } from './db/executor.js';
import { writeAudit } from './db/audit.js';
import { invalidateSwitchCache } from './lib/killSwitch.js';
import { McpError } from './lib/errors.js';

// Side-effect imports: register all tools.
import './tools/reads.js';
import './tools/reads2.js';
import './tools/reads3.js';
import './tools/insights.js';
import './tools/actions.js';
import './tools/proposals.js';

/**
 * Express app: one public MCP endpoint plus an internal service API the
 * Kairos dashboard calls for key management, approvals and execution
 * handoff. Internal routes are guarded by a server-to-server token and are
 * not for partner assistants.
 */
export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  // Request size limit 64 KB (spec 7.3). No cookies, no CORS.
  app.use(express.json({ limit: '64kb' }));

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, service: 'kairos-partner-mcp' });
  });

  // ------------------------------------------------------------------
  // POST /mcp — the only partner-facing endpoint (spec 2.1).
  // ------------------------------------------------------------------
  app.post('/mcp', async (req: Request, res: Response) => {
    const requestId = randomUUID();
    const auth = req.headers.authorization;
    const ip = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ?? req.socket.remoteAddress ?? null;
    const ua = (req.headers['user-agent'] as string | undefined) ?? null;

    if (!auth?.startsWith('Bearer ')) {
      res.status(401).json({ error: { code: 'unauthorized', message: 'unauthorized' } });
      return;
    }
    // Spec 7.1: failed authentication — 10 per minute per IP, then a
    // 15 minute block. Blocked IPs get the same indistinguishable 401.
    if (ip && (await isIpBlocked(ip))) {
      res.status(401).json({ error: { code: 'unauthorized', message: 'unauthorized' } });
      return;
    }
    const rawKey = auth.slice('Bearer '.length).trim();
    const parsed = parseKey(rawKey);
    let ctx;
    try {
      ctx = await authenticateKey(rawKey, ip, ua, requestId);
    } catch (err) {
      await recordAuthFailure(parsed?.keyId ?? null, ip);
      const status = err instanceof McpError ? err.status : 401;
      res.status(status).json({ error: { code: 'unauthorized', message: 'unauthorized' } });
      return;
    }

    try {
      const { status, payload, headers } = await dispatch(ctx, req.body);
      for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
      if (payload === null) {
        res.status(status).end();
        return;
      }
      res.status(status).json(payload);
    } catch (err) {
      logger.error({ err, key: ctx.keyId }, 'mcp dispatch failed');
      res.status(500).json({ error: { code: 'internal', message: 'internal error' } });
    }
  });

  // ------------------------------------------------------------------
  // Internal service API (dashboard ⇄ connector). Guarded by a static
  // server-to-server token, never a partner key (spec 4.7, 5.6, 5.10).
  // ------------------------------------------------------------------
  const requireInternal = (req: Request, res: Response, next: () => void): void => {
    const token = process.env.INTERNAL_SERVICE_TOKEN;
    const got = req.headers['x-internal-token'];
    if (!token || got !== token) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };

  // Firm management (dashboard creates firms).
  app.post('/internal/firms', requireInternal, async (req, res) => {
    const { slug, display_name, time_zone } = req.body ?? {};
    if (typeof slug !== 'string' || typeof display_name !== 'string') {
      res.status(400).json({ error: 'slug and display_name required' });
      return;
    }
    const { writePool } = await import('./db/pool.js');
    const r = await writePool.query(
      `INSERT INTO firms (slug, display_name, time_zone) VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id, slug, display_name, status`,
      [slug, display_name, typeof time_zone === 'string' ? time_zone : 'UTC'],
    );
    res.json(r.rows[0]);
  });

  app.patch('/internal/firms/:id', requireInternal, async (req, res) => {
    const allowed = ['status', 'share_names', 'allow_actions', 'allow_proposals', 'rewards_four_eyes_threshold_minor', 'no_self_approval'] as const;
    const sets: string[] = [];
    const params: unknown[] = [String(req.params.id)];
    let i = 2;
    for (const key of allowed) {
      if (key in (req.body ?? {})) {
        sets.push(`${key} = $${i++}`);
        params.push((req.body as Record<string, unknown>)[key]);
      }
    }
    if (sets.length === 0) {
      res.status(400).json({ error: 'nothing to update' });
      return;
    }
    const { writePool } = await import('./db/pool.js');
    // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
    await writePool.query(`UPDATE firms SET ${sets.join(', ')} WHERE id = $1`, params);
    invalidateSwitchCache();
    res.json({ ok: true });
  });

  // Key lifecycle (dashboard "Assistant connection" page).
  app.post('/internal/keys', requireInternal, async (req, res) => {
    const { firm_id, name, scopes, created_by, expires_in_days, ip_allowlist, share_names, live } = req.body ?? {};
    if (typeof firm_id !== 'string' || typeof name !== 'string' || !Array.isArray(scopes) || typeof created_by !== 'number') {
      res.status(400).json({ error: 'firm_id, name, scopes[], created_by required' });
      return;
    }
    const created = await createKey({
      firmId: firm_id,
      name,
      scopes,
      createdBy: created_by,
      ...(typeof expires_in_days === 'number' ? { expiresInDays: expires_in_days } : {}),
      ...(Array.isArray(ip_allowlist) ? { ipAllowlist: ip_allowlist } : {}),
      ...(typeof share_names === 'boolean' ? { shareNames: share_names } : {}),
      ...(typeof live === 'boolean' ? { live } : {}),
    });
    // Shown once (spec 4.2). The dashboard displays and warns.
    res.status(201).json({ key: created.key, key_id: created.keyId, id: created.rowId });
  });

  app.get('/internal/keys', requireInternal, async (req, res) => {
    const firmId = req.query.firm_id as string | undefined;
    if (!firmId) {
      res.status(400).json({ error: 'firm_id required' });
      return;
    }
    res.json({ keys: await listKeys(firmId) });
  });

  app.post('/internal/keys/:id/revoke', requireInternal, async (req, res) => {
    const { revoked_by, reason } = req.body ?? {};
    if (typeof revoked_by !== 'number') {
      res.status(400).json({ error: 'revoked_by required' });
      return;
    }
    await revokeKey(String(req.params.id), revoked_by, typeof reason === 'string' ? reason : 'revoked');
    res.json({ ok: true });
  });

  app.post('/internal/keys/:id/rotate', requireInternal, async (req, res) => {
    const { by } = req.body ?? {};
    if (typeof by !== 'number') {
      res.status(400).json({ error: 'by required' });
      return;
    }
    const rotated = await rotateKey(String(req.params.id), by);
    res.status(201).json({ key: rotated.key, key_id: rotated.keyId, id: rotated.rowId });
  });

  // Approvals (dashboard "Assistant approvals" page). The main app enforces
  // approver capability, firm membership and non-impersonation before
  // calling; here we run spec 5.8 re-validation and the compare-and-set.
  app.post('/internal/proposals/:ref/decide', requireInternal, async (req, res) => {
    const { firm_id, approver_user_id, approve, decision_note } = req.body ?? {};
    if (typeof firm_id !== 'string' || typeof approver_user_id !== 'number' || typeof approve !== 'boolean') {
      res.status(400).json({ error: 'firm_id, approver_user_id, approve required' });
      return;
    }
    try {
      const out = await withFirmWrite(firm_id, async (client) => {
        const result = await decideProposal(
          client, firm_id, String(req.params.ref), approver_user_id, approve,
          typeof decision_note === 'string' ? decision_note : null,
        );
        await writeAudit(
          client,
          { firmId: firm_id, keyId: result.row.key_id, ip: null, userAgent: 'internal', requestId: randomUUID() },
          {
            kind: 'proposal_event',
            tier: 'P',
            outcome: result.row.state === 'stale' ? 'stale' : 'ok',
            proposalRef: result.row.proposal_ref,
            targetRefs: [result.row.target_ref],
            afterState: { state: result.row.state, decided_by: approver_user_id },
          },
        );
        return result;
      });
      if (out.staleReason) {
        res.status(409).json({ state: 'stale', diff: out.staleReason });
        return;
      }
      res.json({ proposal_ref: out.row.proposal_ref, state: out.row.state, version: out.row.version });
    } catch (err) {
      const e = err as McpError;
      res.status(e.status ?? 400).json({ error: { code: e.code ?? 'error', message: e.message } });
    }
  });

  // Execution handoff (spec 5.10, 8.9.4). Main app claims an approved
  // proposal, executes via its existing service functions as the approver,
  // then reports the result. It never takes parameters from the connector.
  app.post('/internal/executor/:ref/claim', requireInternal, async (req, res) => {
    const { firm_id } = req.body ?? {};
    if (typeof firm_id !== 'string') {
      res.status(400).json({ error: 'firm_id required' });
      return;
    }
    const claimed = await withFirmWrite(firm_id, async (client) =>
      claimForExecution(client, String(req.params.ref)),
    );
    if (!claimed) {
      res.status(409).json({ error: 'not approved or already claimed' });
      return;
    }
    res.json(claimed);
  });

  app.post('/internal/executor/:ref/result', requireInternal, async (req, res) => {
    const { firm_id, version, ok, result, failure_reason } = req.body ?? {};
    if (typeof firm_id !== 'string' || typeof version !== 'number' || typeof ok !== 'boolean') {
      res.status(400).json({ error: 'firm_id, version, ok required' });
      return;
    }
    await withFirmWrite(firm_id, async (client) => {
      await recordExecutionResult(
        client, String(req.params.ref), version, ok,
        result && typeof result === 'object' ? result as Record<string, unknown> : null,
        typeof failure_reason === 'string' ? failure_reason : null,
      );
    });
    res.json({ ok: true });
  });

  // Expiry sweeper manual trigger (the in-process job runs it every 5
  // minutes; this endpoint is for ops and tests, spec 5.4).
  app.post('/internal/sweeper/run', requireInternal, async (req, res) => {
    const { firm_id } = req.body ?? {};
    if (typeof firm_id !== 'string') {
      res.status(400).json({ error: 'firm_id required' });
      return;
    }
    const rows = await expireSweep(firm_id);
    res.json({ expired: rows.length });
  });

  // Kill switch control (spec 7.4).
  app.post('/internal/kill-switch', requireInternal, async (req, res) => {
    const { scope, on, changed_by, note } = req.body ?? {};
    if (typeof scope !== 'string' || typeof on !== 'boolean') {
      res.status(400).json({ error: 'scope and on required' });
      return;
    }
    const { writePool } = await import('./db/pool.js');
    await writePool.query(
      `INSERT INTO mcp_kill_switch (scope, "on", note, changed_by, changed_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (scope) DO UPDATE SET "on" = EXCLUDED."on", note = EXCLUDED.note,
         changed_by = EXCLUDED.changed_by, changed_at = now()`,
      [scope, on, typeof note === 'string' ? note : null, typeof changed_by === 'string' ? changed_by : null],
    );
    invalidateSwitchCache();
    res.json({ ok: true });
  });

  // Error handler: never leak internals.
  app.use((err: unknown, _req: Request, res: Response, _next: unknown) => { // eslint-disable-line @typescript-eslint/no-unused-vars -- express requires the 4-arg shape
    logger.error({ err }, 'unhandled error');
    res.status(500).json({ error: { code: 'internal', message: 'internal error' } });
  });

  return app;
}
