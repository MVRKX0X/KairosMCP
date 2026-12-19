import type { FirmContext } from './lib/context.js';
import { scopeAllows } from './lib/context.js';
import { McpError, rateLimited } from './lib/errors.js';
import { getTool, type ToolResult } from './tools/registry.js';
import { withFirmRead, withFirmWrite } from './db/pool.js';
import { writeAudit } from './db/audit.js';
import { checkRate, checkPendingProposalCaps, acquireInflight, releaseInflight, recordNotFound, tripBreaker } from './lib/ratelimit.js';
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

const READ_ROLES = new Set(['read', 'heavy']);
const TIER_OF_CLASS: Record<string, 'R' | 'L' | 'P'> = {
  read: 'R', heavy: 'R', action: 'L', review: 'L', proposal: 'P',
};

export async function runToolCall(
  ctx: FirmContext,
  toolName: string,
  rawInput: unknown,
): Promise<CallOutcome> {
  const start = Date.now();
  const tool = getTool(toolName);

  const finish = async (
    outcome: 'ok' | 'denied' | 'error' | 'rate_limited' | 'stale',
    status: number,
    body: Record<string, unknown>,
    extras?: {
      result?: ToolResult;
      errorCode?: string;
      auditInWriteTx?: boolean;
    },
  ): Promise<CallOutcome> => {
    const durationMs = Date.now() - start;
    // Step 9: audit row, fail closed. Runs inside the write role so
    // mcp_audit_log INSERT is permitted. If it throws, the call fails.
    try {
      await withFirmWrite(ctx.firmId, async (client) => {
        await writeAudit(client, ctx, {
          kind: 'tool_call',
          tool: toolName,
          tier: (tool?.tier ?? TIER_OF_CLASS[tool?.rateClass ?? 'read'] ?? 'R') as 'R' | 'L' | 'P',
          outcome,
          ...(extras?.errorCode !== undefined ? { errorCode: extras.errorCode } : {}),
          params: (rawInput ?? {}) as Record<string, unknown>,
          ...(extras?.result?.targetRefs !== undefined ? { targetRefs: extras.result.targetRefs } : {}),
          ...(extras?.result?.rowCount !== undefined ? { rowCount: extras.result.rowCount } : {}),
          responseBytes: Buffer.byteLength(JSON.stringify(body)),
          ...(extras?.result?.fieldClasses !== undefined ? { fieldClasses: extras.result.fieldClasses } : {}),
          ...(extras?.result?.piiMasked !== undefined ? { piiMasked: extras.result.piiMasked } : {}),
          ...(extras?.result?.beforeState !== undefined ? { beforeState: extras.result.beforeState } : {}),
          ...(extras?.result?.afterState !== undefined ? { afterState: extras.result.afterState } : {}),
          ...(extras?.result?.proposalRef !== undefined ? { proposalRef: extras.result.proposalRef } : {}),
          ...(extras?.result?.undoable !== undefined ? { undoable: extras.result.undoable } : {}),
          durationMs,
        });
      });
    } catch (err) {
      logger.error({ err, tool: toolName }, 'audit write failed; failing closed');
      return {
        ok: false,
        status: 500,
        body: { error: { code: 'internal', message: 'audit unavailable' } },
      };
    }
    return { ok: outcome === 'ok', status, body };
  };

  if (!tool) {
    return finish('denied', 404, { error: { code: 'not_found', message: 'unknown tool' } }, { errorCode: 'not_found' });
  }

  // Kill switches (spec 7.4): global, class-level, tool-level, key, firm.
  const killScopes = [`tool:${toolName}`, `key:${ctx.keyId}`, `firm:${ctx.firmId}`];
  if (tool.tier === 'L') killScopes.push('actions');
  if (tool.tier === 'P') killScopes.push('proposals');
  const killedBy = await isKilled(writePool, killScopes);
  if (killedBy) {
    return finish(
      'denied',
      503,
      { error: { code: 'unavailable', message: 'connector temporarily unavailable' } },
      { errorCode: 'kill_switch' },
    );
  }

  // Step 3: scope check + firm-level switches (spec 3.1, 4.5).
  if (!scopeAllows(ctx, toolName, tool.scopeGroups)) {
    return finish(
      'denied',
      403,
      { error: { code: 'tool_not_permitted', message: 'tool not permitted for this key' } },
      { errorCode: 'tool_not_permitted' },
    );
  }
  if (tool.tier === 'L' && !ctx.allowActions) {
    return finish('denied', 403, { error: { code: 'tool_not_permitted', message: 'actions disabled for this firm' } }, { errorCode: 'tool_not_permitted' });
  }
  if (tool.tier === 'P' && !ctx.allowProposals) {
    return finish('denied', 403, { error: { code: 'tool_not_permitted', message: 'proposals disabled for this firm' } }, { errorCode: 'tool_not_permitted' });
  }

  // Step 5: zod validation, unknown fields rejected.
  let input: unknown;
  try {
    input = tool.inputSchema.parse(rawInput ?? {});
  } catch {
    return finish(
      'denied',
      400,
      { error: { code: 'invalid_input', message: 'invalid input' } },
      { errorCode: 'invalid_input' },
    );
  }

  // Step 4: rate limit + concurrency.
  if (!acquireInflight('key', ctx.keyId)) {
    return finish('rate_limited', 429, { error: { code: 'rate_limited', message: 'too many concurrent requests', retry_after: 5 } }, { errorCode: 'rate_limited' });
  }
  if (!acquireInflight('firm', ctx.firmId)) {
    releaseInflight('key', ctx.keyId);
    return finish('rate_limited', 429, { error: { code: 'rate_limited', message: 'firm concurrency limit', retry_after: 5 } }, { errorCode: 'rate_limited' });
  }
  const isReview = tool.rateClass === 'review';
  if (isReview && !acquireInflight('review', ctx.keyId)) {
    releaseInflight('key', ctx.keyId);
    releaseInflight('firm', ctx.firmId);
    return finish('rate_limited', 429, { error: { code: 'rate_limited', message: 'review already running', retry_after: 60 } }, { errorCode: 'rate_limited' });
  }

  try {
    let result: ToolResult;
    const cls = tool.rateClass;
    if (READ_ROLES.has(cls)) {
      // Reads run in the read role. Rate counters need a write, so they run
      // first through the write role in the same firm context.
      await withFirmWrite(ctx.firmId, async (client) => {
        const verdict = await checkRate(client, cls, ctx.keyId, ctx.firmId);
        if (!verdict.allowed) throw rateLimited(verdict.retryAfterSec);
      });
      result = await withFirmRead(ctx.firmId, async (client) => tool.handler(ctx, client, input));
    } else {
      result = await withFirmWrite(ctx.firmId, async (client) => {
        const verdict = await checkRate(client, cls, ctx.keyId, ctx.firmId);
        if (!verdict.allowed) throw rateLimited(verdict.retryAfterSec);
        if (cls === 'proposal') {
          // Outstanding-pending caps (spec 7.1): 50 per key, 100 per firm,
          // checked before any target resolution.
          await checkPendingProposalCaps(client, ctx.keyId, ctx.firmId);
        }
        return tool.handler(ctx, client, input);
      });
    }

    // Step 8: post-condition check (spec 2.5 layer 4, 8.5). Independent of
    // how rows were fetched: no P0 pattern may appear anywhere in the
    // payload, and every ref in the payload must resolve to this firm.
    result = capResponse(result);
    if (scanForP0(result.data)) {
      logger.error({ tool: toolName, key: ctx.keyId }, 'P0 pattern detected in output');
      await withFirmWrite(ctx.firmId, async (client) => {
        await tripBreaker(client, ctx.keyId, 'p0_in_output');
      });
      return finish('error', 500, { error: { code: 'internal', message: 'output blocked' } }, { errorCode: 'p0_detected' });
    }

    // Layer 4 (T8): every ref in the payload must belong to this firm.
    // partner_refs is checked for the standard kinds, partner_proposals for
    // prp_ refs (proposal rows live in their own table). Any ref that does
    // not resolve here fails the call closed and trips the breaker.
    const refsInPayload = collectRefs(result.data);
    if (refsInPayload.length > 0) {
      const foreign = await withFirmRead(ctx.firmId, async (client) => {
        const r = await client.query<{ ref: string }>(
          `SELECT ref FROM partner_refs WHERE firm_id = $1 AND ref = ANY($2::text[])
             UNION
           SELECT proposal_ref AS ref FROM partner_proposals
             WHERE firm_id = $1 AND proposal_ref = ANY($2::text[])`,
          [ctx.firmId, refsInPayload],
        );
        const have = new Set(r.rows.map((row) => row.ref));
        return refsInPayload.filter((ref) => !have.has(ref));
      });
      if (foreign.length > 0) {
        logger.error(
          { tool: toolName, key: ctx.keyId, foreignRefs: foreign.length },
          'post-condition firm mismatch detected in output',
        );
        await withFirmWrite(ctx.firmId, async (client) => {
          await tripBreaker(client, ctx.keyId, 'postcondition_firm_mismatch');
        });
        return finish('error', 500, { error: { code: 'internal', message: 'output blocked' } }, { errorCode: 'postcondition_firm_mismatch' });
      }
    }

    // Envelope meta (spec 3.1).
    const body = {
      data: result.data,
      meta: {
        as_of: new Date().toISOString(),
        firm: ctx.firmDisplayName,
        row_count: result.rowCount ?? null,
        truncated: Boolean((result.data as Record<string, unknown> | null)?.truncated ?? false),
        schema_version: '1.0',
        request_id: ctx.requestId,
      },
      summary: result.summary,
    };
    return finish('ok', 200, body, { result });
  } catch (err) {
    if (err instanceof McpError) {
      if (err.code === 'rate_limited') {
        // Retry-After on every 429 (spec 7.3): body value drives the HTTP
        // Retry-After header added by the transport layer.
        const retryAfter = err.retryAfterSec ?? 60;
        return finish('rate_limited', 429, { error: { code: err.code, message: err.message, retry_after: retryAfter } }, { errorCode: err.code });
      }
      if (err.code === 'not_found') {
        // Circuit breaker on ref-guessing storms (spec 7.3).
        await withFirmWrite(ctx.firmId, async (client) => {
          await recordNotFound(client, ctx.keyId);
        }).catch(() => undefined);
      }
      const outcome = err.code === 'stale' ? 'stale' : err.status >= 500 ? 'error' : 'denied';
      return finish(outcome, err.status, { error: { code: err.code, message: err.message } }, { errorCode: err.code });
    }
    logger.error({ err, tool: toolName }, 'tool error');
    return finish('error', 500, { error: { code: 'internal', message: 'internal error' } }, { errorCode: 'internal' });
  } finally {
    releaseInflight('key', ctx.keyId);
    releaseInflight('firm', ctx.firmId);
    if (isReview) releaseInflight('review', ctx.keyId);
  }
}
