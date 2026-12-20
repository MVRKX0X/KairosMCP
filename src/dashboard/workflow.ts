// Host application only. Do not import from the MCP listener.
import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { computePrecondition, type ProposalRow } from '../db/proposals.js';
import { APPROVER_CAPABILITY, PROPOSAL_KIND_BY_TOOL } from '../db/executor.js';
import { writeAudit } from '../db/audit.js';
import { fingerprint } from '../lib/refs.js';
import { conflict, forbidden, McpError, notFound } from '../lib/errors.js';
import { isKilled } from '../lib/killSwitch.js';
import { resolveRef } from '../db/refs.js';

export type Session = { firmId: string; userId: number; impersonating: boolean; stepUp: boolean };
type Kind = (typeof PROPOSAL_KIND_BY_TOOL)[keyof typeof PROPOSAL_KIND_BY_TOOL];
type Command = {
  firmId: string;
  actor: number;
  idempotencyKey: string;
  target: number;
  params: Readonly<Record<string, unknown>>;
};
export type Host = {
  // The host must bind existing transactional services. No generic paid/send endpoint.
  handlers: Record<Kind, (c: pg.PoolClient, cmd: Command) => Promise<void>>;
  allowed: (c: pg.PoolClient, kind: Kind, cmd: Command) => Promise<boolean>;
  recordAuditLog: (c: pg.PoolClient, kind: Kind, cmd: Command) => Promise<void>;
  reconcile: (c: pg.PoolClient, kind: Kind, cmd: Command) => Promise<'applied' | 'absent' | 'uncertain'>;
};
export async function staffTx<T>(
  pool: pg.Pool,
  firm: string,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN;SET LOCAL ROLE kairos_mcp_staff;SET LOCAL search_path=pg_catalog,mcp_source,public');
    await c.query("SELECT set_config('app.firm_id',$1,true)", [firm]);
    const result = await fn(c);
    if ((await c.query('COMMIT')).command !== 'COMMIT') throw Error('transaction failed');
    return result;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
const denied = () => forbidden('forbidden', 'staff capability required');
export async function member(c: pg.PoolClient, s: Session) {
  if (s.impersonating !== false || !Number.isSafeInteger(s.userId)) throw denied();
  const role = (
    await c.query('SELECT role FROM admin_roles WHERE firm_id=$1 AND user_id=$2', [s.firmId, s.userId])
  ).rows[0]?.role;
  if (!role) throw denied();
  return role as string;
}
export function canDecide(role: string, kind: string) {
  const cap = APPROVER_CAPABILITY[kind];
  return (
    Object.hasOwn(APPROVER_CAPABILITY, kind) &&
    (['admin', 'super'].includes(role) ||
      (role === 'risk' && cap === 'prop.risk') ||
      (role === 'finance' && cap === 'prop.rewards'))
  );
}
const command = (p: ProposalRow, actor: number): Command => ({
  firmId: p.firm_id,
  actor,
  idempotencyKey: p.proposal_ref,
  target: Number(p.target_internal_id),
  params: structuredClone(p.params),
});
const digest = (p: ProposalRow) =>
  fingerprint([
    p.firm_id,
    p.key_id,
    p.proposal_ref,
    p.kind,
    p.target_kind,
    p.target_ref,
    p.target_internal_id,
    p.params,
    p.precondition_fingerprint,
    p.expires_at.toISOString(),
  ]);
export function publicSnapshot(snapshot: Record<string, unknown> | null) {
  const safe = { ...snapshot };
  delete safe.destination_hash;
  delete safe.internal_id;
  delete safe.row;
  return safe;
}
async function lock(c: pg.PoolClient, firm: string, ref: string) {
  const r = await c.query<ProposalRow>(
    'SELECT * FROM partner_proposals WHERE firm_id=$1 AND proposal_ref=$2 FOR UPDATE',
    [firm, ref],
  );
  if (!r.rows[0]) throw notFound();
  return r.rows[0];
}
async function transition(
  c: pg.PoolClient,
  p: ProposalRow,
  state: string,
  actor: number,
  opts: {
    role?: string;
    note?: string;
    first?: boolean;
    diff?: string[];
    reason?: string;
  } = {},
) {
  const decision = ['approved', 'rejected'].includes(state);
  const r = await c.query<ProposalRow>(
    `UPDATE partner_proposals SET state=$2,version=version+1,
  decided_by=CASE WHEN $5 THEN $6 ELSE decided_by END,decided_role=CASE WHEN $5 THEN $7 ELSE decided_role END,
  decided_at=CASE WHEN $5 THEN now() ELSE decided_at END,decision_note=CASE WHEN $5 THEN $8 ELSE decision_note END,
  four_eyes_approver=CASE WHEN $9 THEN $6 ELSE four_eyes_approver END,
  approved_digest=CASE WHEN $9 OR $2='approved' THEN $10 ELSE approved_digest END,
  stale_diff=$11,claimed_at=CASE WHEN $2='executing' THEN now() ELSE claimed_at END,
  executed_at=CASE WHEN $2 IN ('executed','failed') THEN now() ELSE executed_at END,
  execution_result=CASE WHEN $2='executed' THEN '{"status":"executed"}'::jsonb ELSE NULL END,failure_reason=$12
  WHERE id=$1 AND state=$3 AND version=$4 RETURNING *`,
    [
      p.id,
      state,
      p.state,
      p.version,
      decision,
      actor,
      opts.role ?? null,
      opts.note ?? null,
      opts.first ?? false,
      digest(p),
      opts.diff ? JSON.stringify(opts.diff) : null,
      opts.reason ?? null,
    ],
  );
  if (!r.rows[0]) throw conflict('already decided');
  await writeAudit(
    c,
    { firmId: p.firm_id, keyId: p.key_id, requestId: randomUUID(), userAgent: 'dashboard', ip: null },
    {
      kind: 'proposal_event',
      tier: 'P',
      outcome: state === 'failed' ? 'error' : ['stale', 'expired'].includes(state) ? 'stale' : 'ok',
      proposalRef: p.proposal_ref,
      targetRefs: [p.target_ref],
      beforeState: { state: p.state, version: p.version },
      afterState: { state, actor, first: opts.first ?? false },
    },
  );
  return { state, version: r.rows[0].version, diff: opts.diff };
}
async function validate(c: pg.PoolClient, p: ProposalRow, s: Session, host: Host) {
  const role = await member(c, s);
  if (p.firm_id !== s.firmId || !canDecide(role, p.kind)) throw denied();
  const stop = (state: string, reason: string, diff?: string[]) =>
    transition(c, p, state, s.userId, { reason, ...(diff ? { diff } : {}) });
  if (p.expires_at.getTime() <= Date.now()) return stop('expired', 'expired');
  const k = (
    await c.query(
      `SELECT k.status,k.created_by,k.expires_at,k.breaker_open_until,f.status AS firm_status,f.allow_proposals,
    f.no_self_approval,f.rewards_four_eyes_threshold_minor AS threshold FROM partner_api_keys k JOIN firms f ON f.id=k.firm_id
    WHERE k.firm_id=$1 AND k.key_id=$2 FOR SHARE`,
      [s.firmId, p.key_id],
    )
  ).rows[0];
  if (!k || k.status !== 'active' || (k.expires_at && k.expires_at <= new Date()))
    return stop('withdrawn', 'key inactive');
  if (k.no_self_approval && k.created_by === s.userId) throw denied();
  if (p.state !== 'pending' && !p.approved_digest) throw denied();
  if (p.approved_digest && p.approved_digest !== digest(p))
    return stop('stale', 'change modified', ['change']);
  let current;
  try {
    const target = await resolveRef(
      c,
      s.firmId,
      p.target_kind as Parameters<typeof resolveRef>[2],
      p.target_ref,
    );
    if (target !== Number(p.target_internal_id)) throw notFound();
    current = await computePrecondition(c, s.firmId, p.target_kind, target, p.params);
  } catch (e) {
    if (e instanceof McpError && e.code === 'not_found') return stop('stale', 'target missing', ['target']);
    throw e;
  }
  const snap = current.snapshot;
  if (current.fingerprint !== p.precondition_fingerprint) {
    const diff = Object.keys(snap)
      .filter((key) => snap[key] !== p.precondition_snapshot?.[key])
      .map((k) => (k === 'destination_hash' ? 'destination changed' : k));
    return stop('stale', 'precondition changed', diff);
  }
  const dual =
    p.kind === 'reward_approval' && k.threshold != null && Number(snap.amount_minor) > Number(k.threshold);
  if (p.four_eyes_approver != null) {
    if (p.four_eyes_approver === s.userId) throw conflict('different approver required');
    if (
      !canDecide(await member(c, { ...s, userId: p.four_eyes_approver }), p.kind) ||
      (k.no_self_approval && p.four_eyes_approver === k.created_by)
    )
      throw denied();
  } else if (dual && p.state !== 'pending')
    return stop('stale', 'second approval required', ['approval policy']);
  if (
    (p.kind === 'account_unlock' && snap.status === 'breached') ||
    (p.target_kind === 'reward' && snap.status !== 'pending') ||
    (p.kind === 'reward_approval' && (snap.locked || snap.standing !== 'active')) ||
    !(await host.allowed(c, p.kind as Kind, command(p, s.userId)))
  )
    return stop('stale', 'rule denied', ['eligibility']);
  if (
    !k.allow_proposals ||
    k.firm_status !== 'active' ||
    k.breaker_open_until > new Date() ||
    (await isKilled(c, ['proposals', 'firm:' + s.firmId, 'key:' + p.key_id, 'tool:propose_' + p.kind]))
  )
    throw denied();
  return { role, dual };
}
export async function decide(
  pool: pg.Pool,
  s: Session,
  ref: string,
  version: number,
  approve: boolean,
  note: string,
  host: Host,
) {
  return staffTx(pool, s.firmId, async (c) => {
    const p = await lock(c, s.firmId, ref);
    if (p.state !== 'pending' || p.version !== version) throw conflict('already decided');
    const role = await member(c, s);
    if (!canDecide(role, p.kind) || (p.target_kind === 'reward' && s.stepUp !== true)) throw denied();
    if (p.expires_at <= new Date()) return transition(c, p, 'expired', s.userId);
    if (!approve) {
      if (!note.trim()) throw conflict('rejection requires a note');
      return transition(c, p, 'rejected', s.userId, { role, note });
    }
    const check = await validate(c, p, s, host);
    if ('state' in check) return check;
    if (check.dual && !p.four_eyes_approver) return transition(c, p, 'pending', s.userId, { first: true });
    return transition(c, p, 'approved', s.userId, { role, note });
  });
}

// This worker belongs to the main app. The only externally supplied selector is the ref.
export function executor(pool: pg.Pool, firm: string, host: Host) {
  return async (ref: string) => {
    const claimed = await staffTx(pool, firm, async (c) => {
      const p = await lock(c, firm, ref);
      if (!p.decided_by) throw conflict('not approved');
      if (p.state === 'executing' && p.claimed_at && p.claimed_at.getTime() < Date.now() - 300000)
        return { recover: true };
      if (p.state !== 'approved' || !p.approved_digest) throw conflict('not approved');
      const check = await validate(
        c,
        p,
        { firmId: firm, userId: p.decided_by, impersonating: false, stepUp: false },
        host,
      );
      if ('state' in check) return check;
      await transition(c, p, 'executing', p.decided_by);
      return { recover: false };
    });
    if ('state' in claimed) return claimed;
    return staffTx(pool, firm, async (c) => {
      const p = await lock(c, firm, ref);
      if (p.state !== 'executing' || !p.decided_by || p.approved_digest !== digest(p))
        throw conflict('not executable');
      const actor = p.decided_by,
        kind = p.kind as Kind,
        cmd = command(p, actor);
      if (claimed.recover) {
        const actual = await host.reconcile(c, kind, cmd);
        if (actual === 'applied') {
          await host.recordAuditLog(c, kind, cmd);
          return transition(c, p, 'executed', actor);
        }
        if (actual !== 'absent')
          return transition(c, p, 'failed', actor, { reason: 'manual reconciliation required' });
      }
      const check = await validate(
        c,
        p,
        { firmId: firm, userId: actor, impersonating: false, stepUp: false },
        host,
      );
      if ('state' in check) return check;
      await c.query('SAVEPOINT service');
      try {
        await host.handlers[kind](c, cmd);
        await host.recordAuditLog(c, kind, cmd);
      } catch {
        await c.query('ROLLBACK TO SAVEPOINT service');
        return transition(c, p, 'failed', actor, { reason: 'service rejected change' });
      }
      return transition(c, p, 'executed', actor);
    });
  };
}
