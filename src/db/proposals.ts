import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { withFirmWrite, adminPool } from './pool.js';
import { writeAudit } from './audit.js';
import { fingerprint } from '../lib/refs.js';
import { conflict, notFound, McpError } from '../lib/errors.js';
import { newRef } from '../lib/refs.js';
import { EXPIRY_HOURS } from './executor.js';

/** Pending-proposal outstanding caps (spec 7.1). */
export const PENDING_CAP_PER_KEY = 50;
export const PENDING_CAP_PER_FIRM = 100;

/**
 * Approval queue store (spec section 5). Proposals are created pending,
 * decided only by a human in the dashboard, and re-validated at approval and
 * execution (5.8). The MCP service exposes no way to approve.
 */
export interface ProposalRow {
  id: string;
  proposal_ref: string;
  firm_id: string;
  key_id: string;
  kind: string;
  state: string;
  target_kind: string;
  target_ref: string;
  target_internal_id: number;
  params: Record<string, unknown>;
  rationale: string | null;
  evidence_refs: unknown[];
  precondition_snapshot: Record<string, unknown> | null;
  precondition_fingerprint: string | null;
  idempotency_key: string | null;
  version: number;
  created_at: Date;
  expires_at: Date;
  decided_by: number | null;
  decided_at: Date | null;
  decision_note: string | null;
  executed_at: Date | null;
  execution_result: Record<string, unknown> | null;
  failure_reason: string | null;
  four_eyes_approver: number | null;
  approved_digest: string | null;
  claimed_at: Date | null;
}

/**
 * Compute a precondition snapshot for the target (spec 5.2, 5.8 step 5). The
 * main prop tables live in the Kairos database; we query them read-only
 * through the firm-scoped connection. Shape depends on target kind.
 */
export async function computePrecondition(
  client: pg.PoolClient,
  firmId: string,
  targetKind: string,
  internalId: number,
  params: Record<string, unknown> = {},
): Promise<{ snapshot: Record<string, unknown>; fingerprint: string }> {
  let snapshot: Record<string, unknown>;
  if (targetKind === 'account') {
    const r = await client.query(
      `SELECT id, status, evaluation_phase AS phase, locked, lock_reason,
              balance_minor AS balance_minor
         FROM accounts WHERE id = $1 AND firm_id = $2`,
      [internalId, firmId],
    );
    if (r.rowCount === 0) throw notFound();
    const row = r.rows[0] as Record<string, unknown>;
    snapshot = {
      status: row.status ?? null,
      phase: row.phase ?? null,
      locked: row.locked ?? null,
      lock_reason: row.lock_reason ?? null,
      // Balance bucket, not the exact number, so routine fills don't stale
      // proposals (spec 5.8 step 5 "balance bucket").
      balance_bucket:
        row.balance_minor === null || row.balance_minor === undefined
          ? null
          : Math.floor(Number(row.balance_minor) / 1_000_000),
    };
  } else if (targetKind === 'reward') {
    const r = await client.query(
      `SELECT r.status,r.amount_minor,r.destination_hash,r.currency,a.status AS standing,a.locked
         FROM prop_reward_requests r JOIN accounts a ON (a.firm_id,a.id)=(r.firm_id,r.account_id)
         WHERE r.id = $1 AND r.firm_id = $2 AND r.user_id=a.user_id`,
      [internalId, firmId],
    );
    if (r.rowCount === 0) throw notFound();
    const row = r.rows[0] as Record<string, unknown>;
    snapshot = { ...row };
  } else if (targetKind === 'tier') {
    const r = await client.query(
      `SELECT soft_daily_drawdown_minor AS soft_daily_drawdown_limit_minor,hard_loss_limit_minor,
       min_seconds_between_trades,hedging_allowed,news_lockout_minutes,purchase_price_minor,reset_price_minor FROM prop_tiers WHERE id = $1 AND firm_id = $2`,
      [internalId, firmId],
    );
    if (r.rowCount === 0) throw notFound();
    const field = String(params.field);
    if (
      !Object.hasOwn(r.rows[0], field) ||
      (field === 'hedging_allowed'
        ? typeof params.new_value !== 'boolean'
        : !Number.isSafeInteger(params.new_value) || Number(params.new_value) < 0)
    )
      throw new McpError('invalid_input', 'invalid rule change', 400);
    snapshot = { field, value: r.rows[0][field] };
  } else if (targetKind === 'trader') {
    const members = Array.isArray(params.member_internal_ids) ? params.member_internal_ids : [internalId];
    const r = await client.query('SELECT id FROM profiles WHERE firm_id=$1 AND id=ANY($2)', [
      firmId,
      members,
    ]);
    if (r.rowCount !== members.length || !members.map(Number).includes(Number(internalId))) throw notFound();
    snapshot = { exists: true, members: members.length };
  } else if (targetKind === 'flag') {
    const r = await client.query(
      `SELECT id, status FROM group_trading_flags WHERE id = $1 AND firm_id = $2`,
      [internalId, firmId],
    );
    if (r.rowCount === 0) throw notFound();
    snapshot = { status: (r.rows[0] as Record<string, unknown>).status ?? null };
  } else {
    throw notFound();
  }
  return { snapshot, fingerprint: fingerprint(snapshot) };
}

export interface CreateProposalInput {
  firmId: string;
  keyId: string;
  kind: string;
  targetKind: 'account' | 'trader' | 'reward' | 'tier' | 'flag';
  targetRef: string;
  targetInternalId: number;
  params: Record<string, unknown>;
  rationale?: string;
  evidenceRefs?: Array<{ kind: string; ref: string }>;
  idempotencyKey?: string;
  expiresInHours?: number;
}

/**
 * Create a pending proposal (spec 3.5, 5.9). Idempotent on
 * (key_id, idempotency_key) within 24h, plus a natural-key guard of one
 * pending proposal per (firm, kind, target).
 */
export async function createProposal(
  client: pg.PoolClient,
  input: CreateProposalInput,
): Promise<{ row: ProposalRow; reused: boolean }> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,42))', [input.firmId]);
  // Idempotency replay: same key + same idempotency key in 24h returns first.
  if (input.idempotencyKey) {
    const prev = await client.query<ProposalRow>(
      `SELECT * FROM partner_proposals
        WHERE key_id = $1 AND idempotency_key = $2
          AND created_at > now() - interval '24 hours'
        ORDER BY created_at DESC LIMIT 1`,
      [input.keyId, input.idempotencyKey],
    );
    if (prev.rows[0]) return { row: prev.rows[0], reused: true };
  }

  const existing = await client.query<ProposalRow>(
    "SELECT * FROM partner_proposals WHERE firm_id=$1 AND kind=$2 AND target_kind=$3 AND target_internal_id=$4 AND state='pending'",
    [input.firmId, input.kind, input.targetKind, input.targetInternalId],
  );
  if (existing.rows[0]) {
    const row = existing.rows[0];
    if (fingerprint(row.params) !== fingerprint(input.params))
      throw conflict('different change already pending');
    return { row, reused: true };
  }
  // Outstanding-pending caps (spec 7.1): 50 pending per key, 100 per firm.
  const caps = await client.query<{ key_pending: string; firm_pending: string }>(
    `SELECT count(*) FILTER (WHERE key_id = $1) AS key_pending, count(*) AS firm_pending
       FROM partner_proposals WHERE firm_id = $2 AND state = 'pending'`,
    [input.keyId, input.firmId],
  );
  const keyPending = Number(caps.rows[0]?.key_pending ?? 0);
  const firmPending = Number(caps.rows[0]?.firm_pending ?? 0);
  if (keyPending >= PENDING_CAP_PER_KEY || firmPending >= PENDING_CAP_PER_FIRM) {
    throw new McpError('rate_limited', 'pending proposal cap reached', 429, 300);
  }

  const { snapshot, fingerprint: fp } = await computePrecondition(
    client,
    input.firmId,
    input.targetKind,
    input.targetInternalId,
    input.params,
  );

  const bounds = EXPIRY_HOURS[input.kind] ?? { def: 24, max: 72 };
  const hours = Math.min(Math.max(input.expiresInHours ?? bounds.def, 1), bounds.max);
  const proposalRef = newRef('proposal');

  const r = await client.query<ProposalRow>(
    `INSERT INTO partner_proposals
         (proposal_ref, firm_id, key_id, kind, state, target_kind, target_ref,
          target_internal_id, params, rationale, evidence_refs,
          precondition_snapshot, precondition_fingerprint, idempotency_key, expires_at)
       VALUES ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,$12,$13, now() + ($14 || ' hours')::interval)
       RETURNING *`,
    [
      proposalRef,
      input.firmId,
      input.keyId,
      input.kind,
      input.targetKind,
      input.targetRef,
      input.targetInternalId,
      JSON.stringify(input.params),
      input.rationale ?? null,
      JSON.stringify(input.evidenceRefs ?? []),
      JSON.stringify(snapshot),
      fp,
      input.idempotencyKey ?? null,
      String(hours),
    ],
  );
  await client.query("INSERT INTO mcp_outbox(firm_id,event,ref,kind) VALUES($1,'pending',$2,$3)", [
    input.firmId,
    proposalRef,
    input.kind,
  ]);
  return { row: r.rows[0]!, reused: false };
}

/** List proposals for the firm (spec 3.6). */
export async function listProposals(
  client: pg.PoolClient,
  firmId: string,
  opts: { state?: string; kind?: string; limit: number; offset: number },
) {
  const where: string[] = ['firm_id = $1'];
  const params: unknown[] = [firmId];
  let i = 2;
  if (opts.state) {
    where.push(`state = $${i++}`);
    params.push(opts.state);
  }
  if (opts.kind) {
    where.push(`kind = $${i++}`);
    params.push(opts.kind);
  }
  params.push(opts.limit, opts.offset);
  const r = await client.query<ProposalRow>(
    // eslint-disable-next-line no-restricted-syntax -- vetted: only $n placeholders from the param counter are interpolated; all values bound via params[]
    `SELECT * FROM partner_proposals WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC LIMIT $${i++} OFFSET $${i++}`,
    params,
  );
  return r.rows;
}

export async function getProposalByRef(
  client: pg.PoolClient,
  firmId: string,
  ref: string,
): Promise<ProposalRow> {
  const r = await client.query<ProposalRow>(
    `SELECT * FROM partner_proposals WHERE firm_id = $1 AND proposal_ref = $2`,
    [firmId, ref],
  );
  if (!r.rows[0]) throw notFound();
  return r.rows[0];
}

export async function withdrawProposal(
  client: pg.PoolClient,
  firmId: string,
  keyId: string,
  ref: string,
): Promise<ProposalRow> {
  const r = await client.query<ProposalRow>(
    `UPDATE partner_proposals
        SET state = 'withdrawn', version = version + 1
      WHERE firm_id = $1 AND proposal_ref = $2 AND key_id = $3 AND state = 'pending'
      RETURNING *`,
    [firmId, ref, keyId],
  );
  if (!r.rows[0]) throw notFound();
  return r.rows[0];
}

/**
 * Expiry sweep (spec 5.4): set every past-due pending proposal to expired
 * and write one audit row per expired proposal. Scheduled in-process every
 * 5 minutes from index.ts; the internal endpoint triggers it manually.
 * Returns the expired rows.
 */
export async function expireSweep(firmId: string): Promise<ExpiredProposal[]> {
  return withFirmWrite(firmId, async (client) => {
    const r = await client.query<{ id: string; proposal_ref: string; key_id: string; kind: string }>(
      `UPDATE partner_proposals SET state = 'expired', version = version + 1
        WHERE firm_id = $1 AND state = 'pending' AND expires_at < now()
        RETURNING id, proposal_ref, key_id, kind`,
      [firmId],
    );
    for (const row of r.rows) {
      await writeAudit(
        client,
        { firmId, keyId: row.key_id, ip: null, userAgent: 'mcp-sweeper', requestId: randomUUID() },
        {
          kind: 'proposal_event',
          outcome: 'stale',
          errorCode: 'expired',
          proposalRef: row.proposal_ref,
          params: { proposal: row.proposal_ref, kind: row.kind },
        },
      );
    }
    await client.query(
      `INSERT INTO mcp_outbox(firm_id,event,ref,kind)
      SELECT firm_id,stage,proposal_ref,kind FROM partner_proposals CROSS JOIN (VALUES ('half',0.5),('escalate',0.8)) t(stage,fraction)
      WHERE firm_id=$1 AND state='pending' AND now() >= created_at + (expires_at-created_at)*fraction::float8
      ON CONFLICT DO NOTHING`,
      [firmId],
    );
    return r.rows;
  });
}

export interface ExpiredProposal {
  id: string;
  proposal_ref: string;
  key_id: string;
  kind: string;
}

/** Find every firm that has at least one past-due pending proposal. */
export async function firmsWithExpiredProposals(): Promise<string[]> {
  const r = await adminPool.query<{ firm_id: string }>('SELECT id AS firm_id FROM firms');
  return r.rows.map((row) => row.firm_id);
}
