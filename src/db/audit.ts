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
 * detectable by the nightly verifier (scripts/audit.mjs).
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
  const visit = (k: string, v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((item) => visit(k, item));
    if (v && typeof v === 'object') return redactParams(v as Record<string, unknown>);
    if (typeof v === 'string' && !/^(?:trd|acc|rwd|vio|flg|alr|rep|prp|tsk|tir)_[a-z2-7]{20}$/.test(v)) {
      return { sha256: createHash('sha256').update(v).digest('hex'), length: v.length };
    }
    return v;
  };
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, visit(k, v)]));
}

function digest(prev: Buffer | null, fields: unknown) {
  return createHmac('sha256', AUDIT_PEPPER())
    .update(prev ?? Buffer.alloc(0))
    .update(stableStringify(JSON.parse(JSON.stringify(fields))))
    .digest();
}

// Use the same normalised representation before INSERT and on read-back.
function canonical(r: Record<string, unknown>) {
  return [
    r.firm_id,
    r.key_id,
    r.request_id,
    r.kind,
    r.tool,
    r.tier,
    r.outcome,
    r.error_code,
    r.params_redacted,
    r.params_hash,
    r.target_refs,
    r.row_count,
    r.response_bytes,
    r.field_classes,
    r.pii_masked,
    r.before_state,
    r.after_state,
    r.proposal_ref,
    r.undo_of == null ? null : Number(r.undo_of),
    r.undoable,
    r.ip,
    r.user_agent,
    r.duration_ms,
    r.at,
  ];
}

export async function verifyChain(client: pg.PoolClient, firmId: string) {
  let last = '0',
    head: Buffer | null = null;
  let legacy = 0,
    modern = false;
  for (;;) {
    const batch = await client.query(
      `WITH ids AS (
       (SELECT id,false AS retired FROM mcp_audit_log WHERE firm_id=$1 AND id>$2 ORDER BY id LIMIT 500)
       UNION ALL (SELECT id,true FROM mcp_audit_retired WHERE firm_id=$1 AND id>$2 ORDER BY id LIMIT 500))
       SELECT a.*,ids.id AS id,ids.retired,coalesce(a.prev_hash,t.prev_hash) AS prev_hash,coalesce(a.row_hash,t.row_hash) AS row_hash
       FROM ids LEFT JOIN mcp_audit_log a ON a.firm_id=$1 AND a.id=ids.id
       LEFT JOIN mcp_audit_retired t ON t.firm_id=$1 AND t.id=ids.id ORDER BY ids.id LIMIT 500`,
      [firmId, last],
    );
    for (const row of batch.rows) {
      if ((head?.toString('hex') ?? '') !== (row.prev_hash?.toString('hex') ?? ''))
        throw Error('broken link at ' + row.id);
      if (row.retired) {
        head = row.row_hash;
        last = row.id;
        continue;
      }
      if (row.chain_version === 2) {
        modern = true;
        if (!digest(head, canonical(row)).equals(row.row_hash)) throw Error('invalid audit record ' + row.id);
      } else {
        if (row.chain_version !== 1 || modern) throw Error('unknown chain version');
        legacy++;
      }
      head = row.row_hash;
      last = row.id;
    }
    if (batch.rows.length < 500) return { last, head: head?.toString('hex') ?? null, legacy };
  }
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

  // Lock the stream, not its last row (the stream can be empty and the
  // audit role must never need UPDATE). Read the latest head after locking.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,41))', [ctx.firmId]);
  const prev = await client.query(
    `(SELECT id,row_hash FROM mcp_audit_log WHERE firm_id=$1 ORDER BY id DESC LIMIT 1)
     UNION ALL (SELECT id,row_hash FROM mcp_audit_retired WHERE firm_id=$1 ORDER BY id DESC LIMIT 1) ORDER BY id DESC LIMIT 1`,
    [ctx.firmId],
  );
  const prevHash = prev.rows[0]?.row_hash ?? null;
  const at = new Date();
  const ip = ctx.ip ? (await client.query('SELECT host($1::inet) AS ip', [ctx.ip])).rows[0].ip : null;
  const fields = [
    ctx.firmId,
    ctx.keyId,
    ctx.requestId,
    entry.kind,
    entry.tool ?? null,
    entry.tier ?? null,
    entry.outcome,
    entry.errorCode ?? null,
    paramsRedacted,
    paramsHash,
    entry.targetRefs ?? null,
    entry.rowCount ?? null,
    entry.responseBytes ?? null,
    entry.fieldClasses ?? null,
    entry.piiMasked ?? null,
    entry.beforeState ?? null,
    entry.afterState ?? null,
    entry.proposalRef ?? null,
    entry.undoOf ?? null,
    entry.undoable ?? false,
    ip,
    ctx.userAgent,
    entry.durationMs ?? null,
    at,
  ];
  const rowHash = digest(prevHash, fields);
  const r = await client.query<{ id: string }>(
    `INSERT INTO mcp_audit_log
       (firm_id, key_id, request_id, kind, tool, tier, outcome, error_code,
        params_redacted, params_hash, target_refs, row_count, response_bytes,
        field_classes, pii_masked, before_state, after_state, proposal_ref,
        undo_of, undoable, ip, user_agent, duration_ms, prev_hash, row_hash, at, chain_version)
     VALUES
       ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,2)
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
      at,
    ],
  );
  return Number(r.rows[0]!.id);
}
