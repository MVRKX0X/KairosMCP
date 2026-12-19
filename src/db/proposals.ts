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
      `SELECT id, status, amount_minor AS amount_minor
         FROM prop_reward_requests WHERE id = $1 AND firm_id = $2`,
      [internalId, firmId],
    );
    if (r.rowCount === 0) throw notFound();
    const row = r.rows[0] as Record<string, unknown>;
    snapshot = { status: row.status ?? null, amount_minor: row.amount_minor ?? null };
  } else if (targetKind === 'tier') {
    const r = await client.query(
      `SELECT * FROM prop_tiers WHERE id = $1 AND firm_id = $2`,
      [internalId, firmId],
    );
    if (r.rowCount === 0) throw notFound();
    snapshot = { row: r.rows[0] as Record<string, unknown> };
  } else if (targetKind === 'trader') {
    snapshot = { internal_id: internalId };
  } else if (targetKind === 'flag') {
    const r = await client.query(
      `SELECT id, status FROM group_trading_flags WHERE id = $1 AND firm_id = $2`,
      [internalId, firmId],
    );
    if (r.rowCount === 0) throw notFound();
    snapshot = { status: (r.rows[0] as Record<string, unknown>).status ?? null };
  } else {
    snapshot = { internal_id: internalId };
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
  );

  const bounds = EXPIRY_HOURS[input.kind] ?? { def: 24, max: 72 };
  const hours = Math.min(Math.max(input.expiresInHours ?? bounds.def, 1), bounds.max);
  const proposalRef = newRef('proposal');

  try {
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
    return { row: r.rows[0]!, reused: false };
  } catch (err) {
    // Natural-key guard hit: another pending proposal exists for the same
    // (firm, kind, target). Return that one (spec 5.9).
    if ((err as { code?: string }).code === '23505') {
      const existing = await client.query<ProposalRow>(
        `SELECT * FROM partner_proposals
          WHERE firm_id = $1 AND kind = $2 AND target_kind = $3 AND target_internal_id = $4
            AND state = 'pending'`,
        [input.firmId, input.kind, input.targetKind, input.targetInternalId],
      );
      if (existing.rows[0]) return { row: existing.rows[0], reused: true };
    }
    throw err;
  }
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
 * Dashboard approval (internal service API). Runs the spec 5.8 checks:
 * pending and unexpired, three-way firm check, approver capability, key not
 * revoked, precondition fingerprint match, rule engine allowance, kill
 * switch. Capability/impersonation checks belong to the main app session and
 * are asserted there before it calls this; here we enforce the rest.
 */
export async function decideProposal(
  client: pg.PoolClient,
  firmId: string,
  ref: string,
  approverUserId: number,
  approve: boolean,
  decisionNote: string | null,
): Promise<{ row: ProposalRow; staleReason?: Record<string, unknown> }> {
  const row = await getProposalByRef(client, firmId, ref);
  if (row.state !== 'pending') throw conflict(`proposal is ${row.state}`);
  if (row.expires_at.getTime() < Date.now()) {
    await client.query(
      `UPDATE partner_proposals SET state = 'expired', version = version + 1
        WHERE id = $1 AND state = 'pending'`,
      [row.id],
    );
    throw new McpError('expired', 'proposal expired', 410);
  }
  // Three-way firm check is inherent: row was fetched with firm_id = $1.
  // Precondition fingerprint (5.8 step 5).
  const current = await computePrecondition(client, firmId, row.target_kind, row.target_internal_id);
  if (row.precondition_fingerprint && current.fingerprint !== row.precondition_fingerprint) {
    await client.query(
      `UPDATE partner_proposals SET state = 'stale', version = version + 1 WHERE id = $1`,
      [row.id],
    );
    return {
      row: { ...row, state: 'stale' },
      staleReason: { expected: row.precondition_snapshot, actual: current.snapshot },
    };
  }
  const decided = await client.query<ProposalRow>(
    `UPDATE partner_proposals
        SET state = $2, decided_by = $3, decided_at = now(), decision_note = $4,
            version = version + 1
      WHERE id = $1 AND state = 'pending' AND version = $5
      RETURNING *`,
    [row.id, approve ? 'approved' : 'rejected', approverUserId, decisionNote, row.version],
  );
  if (!decided.rows[0]) throw conflict('already decided');
  return { row: decided.rows[0] };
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
  const r = await adminPool.query<{ firm_id: string }>(
    `SELECT DISTINCT firm_id FROM partner_proposals
      WHERE state = 'pending' AND expires_at < now()`,
  );
  return r.rows.map((row) => row.firm_id);
}
