import type { FirmContext } from './lib/context.js';
import { scopeAllows } from './lib/context.js';
import { McpError, rateLimited } from './lib/errors.js';
import { getTool, decodeCursor, type ToolResult } from './tools/registry.js';
import { withFirmRead, withFirmWrite } from './db/pool.js';
import { writeAudit } from './db/audit.js';
import {
  checkPendingProposalCaps,
  checkRate,
  acquireLease,
  recordNotFound,
  tripBreaker,
} from './lib/ratelimit.js';
import { isKilled } from './lib/killSwitch.js';
import { scanForP0 } from './lib/sanitize.js';
import { collectRefs } from './lib/refs.js';
import { capResponse } from './tools/envelope.js';
import { logger } from './lib/logger.js';
import { writePool } from './db/pool.js';

/**
 * The request lifecycle for every tool call (spec 2.7). Steps:
 *   1-2. TLS + key check (done by Express middleware before this).
 *   3. Scope check.
 *   4. Rate limit and concurrency.
 *   5. zod input validation (unknown fields rejected — .strict()).
 *   6. DB transaction with SET LOCAL app.firm_id (RLS layer 3).
 *   7. Output minimisation happens inside each handler (allowlists).
 *   8. Post-condition check (layer 4 + P0 scanner, 8.5).
 *   9. Audit row, fail closed.
 *  10. Return, recording egress metadata.
 */
export interface CallOutcome {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { checkInputs, owned } from './db/ownership.js';
import { project, Blocked } from './lib/output.js';
import { expireSweep } from './db/proposals.js';
import { conflict } from './lib/errors.js';

export async function runToolCall(
  ctx: FirmContext,
  toolName: string,
  rawInput: unknown,
): Promise<CallOutcome> {
  const start = Date.now(),
    lease = randomUUID(),
    tool = getTool(toolName);
  let held = false;
  const audit = async (
    client: pg.PoolClient,
    body: Record<string, unknown>,
    result?: ToolResult,
    err?: McpError,
  ) =>
    writeAudit(client, ctx, {
      kind: 'tool_call',
      tool: tool?.name ?? 'unknown',
      tier: tool?.tier ?? 'R',
      outcome: !err
        ? 'ok'
        : err.code === 'rate_limited'
          ? 'rate_limited'
          : err.status >= 500
            ? 'error'
            : err.code === 'stale'
              ? 'stale'
              : 'denied',
      ...(err ? { errorCode: err.code } : {}),
      params: (rawInput ?? {}) as Record<string, unknown>,
      responseBytes: Buffer.byteLength(JSON.stringify(body)),
      durationMs: Date.now() - start,
      ...(result
        ? {
            targetRefs: result.targetRefs ?? collectRefs(result.data),
            rowCount: result.rowCount ?? 1,
            piiMasked: result.piiMasked ?? 0,
            fieldClasses: result.fieldClasses ?? ['P3'],
            ...(result.proposalRef ? { proposalRef: result.proposalRef } : {}),
            ...(result.undoOf ? { undoOf: result.undoOf } : {}),
            undoable: result.undoable ?? false,
            ...(tool?.tier === 'R'
              ? {}
              : {
                  beforeState: result.beforeState ?? { exists: false },
                  afterState: result.afterState ?? { exists: true },
                }),
          }
        : {}),
    });
  try {
    if (!tool) throw new McpError('not_found', 'not found', 404);
    const scopes = ['tool:' + toolName, 'key:' + ctx.keyId, 'firm:' + ctx.firmId];
    if (tool.tier !== 'R') scopes.push(tool.tier === 'P' ? 'proposals' : 'actions');
    if (await isKilled(writePool, scopes))
      throw new McpError('internal', 'connector temporarily unavailable', 503);
    if (
      !scopeAllows(ctx, tool.name, tool.scopeGroups) ||
      (tool.tier === 'L' && !ctx.allowActions) ||
      (tool.tier === 'P' && !ctx.allowProposals)
    )
      throw new McpError('tool_not_permitted', 'tool not permitted for this key', 403);
    await withFirmWrite(ctx.firmId, async (c) => {
      await acquireLease(c, ctx.firmId, ctx.keyId, lease, tool.rateClass === 'review');
      const verdict = await checkRate(c, tool.rateClass, ctx.keyId, ctx.firmId);
      if (!verdict.allowed) throw rateLimited(verdict.retryAfterSec);
    });
    held = true;
    const parsed = tool.inputSchema.safeParse(rawInput ?? {});
    if (
      !parsed.success &&
      parsed.error.issues.some(
        (issue) => typeof issue.path[0] === 'string' && tool.refInputs?.[issue.path[0]],
      )
    )
      throw new McpError('not_found', 'not found', 404);
    if (!parsed.success) throw new McpError('invalid_input', 'invalid input', 400);
    const args = parsed.data as Record<string, unknown>;
    if (
      toolName.includes('proposal') ||
      toolName === 'get_approval_queue_summary' ||
      tool.tier === 'P' ||
      toolName === 'withdraw_proposal'
    )
      await expireSweep(ctx.firmId);
    const handle = async (client: pg.PoolClient): Promise<ToolResult> => {
      await checkInputs(client, ctx.firmId, args);
      const raw = await tool.handler(ctx, client, args);
      if (tool.tier !== 'R' && !raw.afterState) {
        const fields = (raw.data ?? {}) as Record<string, unknown>;
        raw.afterState = Object.fromEntries(
          Object.entries(fields).filter(([key]) =>
            [
              'alert_ref',
              'review_ref',
              'report_ref',
              'proposal_ref',
              'status',
              'state',
              'type',
              'kind',
            ].includes(key),
          ),
        );
      }
      if (tool.name === 'withdraw_proposal') raw.beforeState = { state: 'pending' };
      const result = capResponse(
        { ...raw, data: project(raw.data, ctx.firmId) },
        decodeCursor(args.cursor as string | undefined),
      );
      if (scanForP0([result.data, result.summary, ctx.firmDisplayName])) throw new Blocked('p0_detected');
      if (!(await owned(client, ctx.firmId, collectRefs([result.data, result.summary, result.targetRefs]))))
        throw new Blocked('postcondition_firm_mismatch');
      return result;
    };
    const read = tool.tier === 'R' ? await withFirmRead(ctx.firmId, handle) : null;
    // Do not commit an action until its output, replay and audit have all succeeded.
    return await withFirmWrite(ctx.firmId, async (c) => {
      const token = typeof args.idempotency_key === 'string' ? args.idempotency_key : null;
      const fresh = (
        await c.query(
          `SELECT k.scopes,k.share_names,f.share_names AS names,f.allow_actions,f.allow_proposals
        FROM partner_api_keys k JOIN firms f ON k.firm_id=f.id WHERE k.firm_id=$1 AND k.key_id=$2 AND k.status='active'
        AND (k.expires_at IS NULL OR k.expires_at>now()) AND f.status='active' FOR SHARE OF k`,
          [ctx.firmId, ctx.keyId],
        )
      ).rows[0];
      if (
        !fresh ||
        !scopeAllows({ ...ctx, scopes: new Set(fresh.scopes) }, tool.name, tool.scopeGroups) ||
        (ctx.shareNames && ctx.firmShareNames && (!fresh.share_names || !fresh.names)) ||
        (tool.tier === 'L' && !fresh.allow_actions) ||
        (tool.tier === 'P' && !fresh.allow_proposals)
      )
        throw new McpError('forbidden', 'not permitted', 403);
      if (!read) {
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,42))', [ctx.firmId]);
        if (token) {
          const previous = await c.query(
            'SELECT response,tool FROM mcp_replays WHERE firm_id=$1 AND key_id=$2 AND token=$3 AND expires_at>now()',
            [ctx.firmId, ctx.keyId, token],
          );
          if (previous.rows[0]) {
            if (previous.rows[0].tool !== toolName) throw conflict('idempotency key already used');
            const body = previous.rows[0].response;
            await audit(c, body, {
              data: body.data,
              summary: body.summary,
              beforeState: { replay: true },
              afterState: { replay: true },
            });
            return { ok: true, status: 200, body };
          }
        }
        if (tool.tier === 'P') await checkPendingProposalCaps(c, ctx.keyId, ctx.firmId);
      }
      const result = read ?? (await handle(c));
      const data = result.data as Record<string, unknown>;
      const body = {
        data,
        meta: {
          as_of: new Date().toISOString(),
          firm: ctx.firmDisplayName,
          row_count: result.rowCount ?? 1,
          truncated: Boolean(data?.truncated || data?.next_cursor),
          schema_version: '1.0',
          request_id: ctx.requestId,
        },
        summary: result.summary,
      };
      if (Buffer.byteLength(JSON.stringify(body)) > 255 * 1024) throw Error('oversized response');
      const id = await audit(c, body, result);
      if (result.undoable) data.audit_ref = id;
      if (token && !read)
        await c.query(
          `INSERT INTO mcp_replays VALUES($1,$2,$3,$4,$5,now()+interval '24 hours')
         ON CONFLICT(firm_id,key_id,token) DO UPDATE SET tool=excluded.tool,response=excluded.response,expires_at=excluded.expires_at`,
          [ctx.firmId, ctx.keyId, token, toolName, body],
        );
      return { ok: true, status: 200, body };
    });
  } catch (cause) {
    const err = cause instanceof McpError ? cause : new McpError('internal', 'internal error', 500);
    if (!(cause instanceof McpError))
      logger.error(
        {
          tool: tool?.name,
          key: ctx.keyId,
          reason: cause instanceof Blocked ? cause.message : (cause as { code?: string })?.code,
        },
        'tool call failed',
      );
    const body = {
      error: {
        code: err.code,
        message: err.message,
        ...(err.status === 429 ? { retry_after: err.retryAfterSec ?? 60 } : {}),
      },
    };
    try {
      await withFirmWrite(ctx.firmId, async (c) => {
        if (cause instanceof Blocked) await tripBreaker(c, ctx.keyId, cause.message);
        if (err.code === 'not_found') await recordNotFound(c, ctx.keyId);
        await audit(c, body, undefined, err);
      });
    } catch {
      return { ok: false, status: 500, body: { error: { code: 'internal', message: 'audit unavailable' } } };
    }
    return { ok: false, status: err.status, body };
  } finally {
    if (held)
      await withFirmWrite(ctx.firmId, async (c) => {
        await c.query('DELETE FROM mcp_leases WHERE firm_id=$1 AND lease_id=$2', [ctx.firmId, lease]);
      }).catch(() => logger.error({ lease }, 'lease cleanup failed'));
  }
}
