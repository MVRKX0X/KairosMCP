import type pg from 'pg';
import { createHash, createHmac } from 'node:crypto';
import type { FirmContext } from '../lib/context.js';
import { stableStringify } from '../lib/refs.js';

/**
 * Connector audit log (spec section 6). Every call, including reads and
 * denials, writes exactly one row. The write is fail-closed (2.7 step 9):
 * if the audit write fails, the call fails.
 *
 * Immutability: DB grants give the app roles INSERT/SELECT only (spec 6.4),
 * and each row carries prev_hash/row_hash chained per firm so tampering is
 * detectable by the nightly verifier (scripts/verify-chain.mjs).
 */
export interface AuditEntry {
  kind: 'tool_call' | 'auth_failure' | 'rate_limited' | 'proposal_event' | 'key_event' | 'kill_switch';
  tool?: string;
  tier?: 'R' | 'L' | 'P';
  outcome: 'ok' | 'denied' | 'error' | 'rate_limited' | 'stale';
  errorCode?: string;
  params?: Record<string, unknown>;
  targetRefs?: string[];
  rowCount?: number;
  responseBytes?: number;
  fieldClasses?: string[];
  piiMasked?: number;
  beforeState?: Record<string, unknown>;
  afterState?: Record<string, unknown>;
  proposalRef?: string;
  undoOf?: number;
  undoable?: boolean;
  durationMs?: number;
}

const AUDIT_PEPPER = () => process.env.MCP_KEY_PEPPER ?? 'dev-only-pepper';

/** Free text in parameters is stored as hash + length, never as text (6.3). */
export function redactParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === 'string' && (k === 'reason' || k === 'title' || k === 'body' || k === 'note' || k === 'text' || k === 'rationale')) {
      out[k] = {
        sha256: createHash('sha256').update(v).digest('hex'),
        length: v.length,
      };
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      out[k] = redactParams(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export async function writeAudit(
  client: pg.PoolClient,
  ctx: Pick<FirmContext, 'firmId' | 'keyId' | 'ip' | 'userAgent' | 'requestId'>,
  entry: AuditEntry,
): Promise<number> {
  const paramsRedacted = entry.params ? redactParams(entry.params) : null;
  const paramsHash = createHash('sha256')
    .update(stableStringify(entry.params ?? {}))
    .digest();

  // Hash chain per firm (spec 6.4). Serialised by taking the last row FOR
  // UPDATE inside this transaction.
  const prev = await client.query<{ row_hash: Buffer | null }>(
    'SELECT row_hash FROM mcp_audit_log WHERE firm_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE',
    [ctx.firmId],
  );
  const prevHash = prev.rows[0]?.row_hash ?? null;

  const canonical = stableStringify({
    firm_id: ctx.firmId,
    key_id: ctx.keyId,
    request_id: ctx.requestId,
    kind: entry.kind,
    tool: entry.tool ?? null,
    tier: entry.tier ?? null,
    outcome: entry.outcome,
    error_code: entry.errorCode ?? null,
    params_redacted: paramsRedacted,
    target_refs: entry.targetRefs ?? null,
    row_count: entry.rowCount ?? null,
    proposal_ref: entry.proposalRef ?? null,
    ip: ctx.ip,
    at: null, // timestamp filled by DB; excluded from chain for determinism
  });
  const rowHash = createHmac('sha256', AUDIT_PEPPER())
    .update((prevHash ?? Buffer.alloc(0)) as Uint8Array)
    .update(canonical)
    .digest();

  const r = await client.query<{ id: string }>(
    `INSERT INTO mcp_audit_log
       (firm_id, key_id, request_id, kind, tool, tier, outcome, error_code,
        params_redacted, params_hash, target_refs, row_count, response_bytes,
        field_classes, pii_masked, before_state, after_state, proposal_ref,
        undo_of, undoable, ip, user_agent, duration_ms, prev_hash, row_hash)
     VALUES
       ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
     RETURNING id`,
    [
      ctx.firmId,
      ctx.keyId,
      ctx.requestId,
      entry.kind,
      entry.tool ?? null,
      entry.tier ?? null,
      entry.outcome,
      entry.errorCode ?? null,
      paramsRedacted ? JSON.stringify(paramsRedacted) : null,
      paramsHash,
      entry.targetRefs ?? null,
      entry.rowCount ?? null,
      entry.responseBytes ?? null,
      entry.fieldClasses ?? null,
      entry.piiMasked ?? null,
      entry.beforeState ? JSON.stringify(entry.beforeState) : null,
      entry.afterState ? JSON.stringify(entry.afterState) : null,
      entry.proposalRef ?? null,
      entry.undoOf ?? null,
      entry.undoable ?? false,
      ctx.ip,
      ctx.userAgent,
      entry.durationMs ?? null,
      prevHash,
      rowHash,
    ],
  );
  return Number(r.rows[0]!.id);
}
