import express, { type Request, type Response } from 'express';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';
import { logger } from './lib/logger.js';
import { authenticateKey, recordAuthFailure, isIpBlocked } from './db/keys.js';
import { parseKey } from './lib/refs.js';
import { dispatch } from './jsonrpc.js';
import { McpError } from './lib/errors.js';

// Side-effect imports: register all tools.
import './tools/reads.js';
import './tools/reads2.js';
import './tools/reads3.js';
import './tools/insights.js';
import './tools/actions.js';
import './tools/proposals.js';

/**
 * Stateless, partner-facing listener only.
 */
export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  if (process.env.MCP_TRUSTED_PROXIES) app.set('trust proxy', process.env.MCP_TRUSTED_PROXIES.split(','));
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
    if (req.headers.origin && !process.env.MCP_ALLOWED_ORIGINS?.split(',').includes(req.headers.origin)) {
      res.status(403).json({ error: { code: 'forbidden', message: 'origin not allowed' } });
      return;
    }
    const valid = (v: unknown, d = 0): boolean =>
      d <= 24 &&
      (typeof v !== 'string' || !v.includes(String.fromCharCode(0))) &&
      (!v ||
        typeof v !== 'object' ||
        (Object.keys(v).length <= 256 && Object.values(v).every((x) => valid(x, d + 1))));
    if (!valid(req.body)) {
      res.status(400).json({ error: { code: 'invalid_input', message: 'invalid request' } });
      return;
    }
    const auth = req.headers.authorization;
    const ip = (req.ip ?? req.socket.remoteAddress)?.replace(/^::ffff:(?=\d+\.)/i, '') ?? null;
    const ua = (req.headers['user-agent'] as string | undefined) ?? null;

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Request-ID', requestId);
    if (!auth?.startsWith('Bearer ')) {
      if (!ip || !(await isIpBlocked(ip))) await recordAuthFailure(null, ip);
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
      logger.error({ type: (err as Error).name, key: ctx.keyId }, 'mcp dispatch failed');
      res.status(500).json({ error: { code: 'internal', message: 'internal error' } });
    }
  });

  // ------------------------------------------------------------------
  // Staff features mount in the host dashboard only. No approval, key
  // management, control or execution routes on the partner listener.
  // Error handler: never leak internals.
  app.use((err: unknown, _req: Request, res: Response, _next: unknown) => {
    void _next; // Express error middleware requires the four-argument signature.
    const status = (err as { status?: number }).status;
    if (status === 413 || status === 400) {
      res.status(status).json({ error: { code: 'invalid_input', message: 'invalid request' } });
      return;
    }
    logger.error({ status }, 'unhandled error');
    res.status(500).json({ error: { code: 'internal', message: 'internal error' } });
  });

  return app;
}
