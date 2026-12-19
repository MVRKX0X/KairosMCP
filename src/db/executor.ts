import type pg from 'pg';

/**
 * Executor bridge (spec 2.3, 5.10, 8.9.4). The connector itself has no write
 * path to trader or money state. On human approval in the dashboard, the main
 * Kairos app executes the stored proposal in the approver's context by
 * calling its existing service functions (breachAccount, suspendAccount...).
 *
 * This module defines the handoff: the main app polls or is told of
 * approved proposals, fetches them through `fetchApprovedProposal`, runs
 * its own function, then reports via `recordExecutionResult`. It never takes
 * parameters from the connector at execution time — everything is read from
 * the stored proposal row.
 */
export interface ApprovedProposal {
  id: string;
  proposal_ref: string;
  firm_id: string;
  kind: string;
  target_kind: string;
  target_ref: string;
  target_internal_id: number;
  params: Record<string, unknown>;
  precondition_fingerprint: string | null;
  decided_by: number;
  version: number;
}

/** Claim an approved proposal for execution using compare-and-set (5.9). */
export async function claimForExecution(
  client: pg.PoolClient,
  proposalRef: string,
): Promise<ApprovedProposal | null> {
  const r = await client.query<ApprovedProposal>(
    `UPDATE partner_proposals
        SET state = 'executing', version = version + 1
      WHERE proposal_ref = $1 AND state = 'approved'
      RETURNING id, proposal_ref, firm_id, kind, target_kind, target_ref,
                target_internal_id, params, precondition_fingerprint,
                decided_by, version`,
    [proposalRef],
  );
  return r.rows[0] ?? null;
}

export async function recordExecutionResult(
  client: pg.PoolClient,
  proposalRef: string,
  expectedVersion: number,
  ok: boolean,
  result: Record<string, unknown> | null,
  failureReason: string | null,
): Promise<void> {
  await client.query(
    `UPDATE partner_proposals
        SET state = $2,
            executed_at = now(),
            execution_result = $3,
            failure_reason = $4,
            version = version + 1
      WHERE proposal_ref = $1 AND state = 'executing' AND version = $5`,
    [
      proposalRef,
      ok ? 'executed' : 'failed',
      result ? JSON.stringify(result) : null,
      failureReason,
      expectedVersion,
    ],
  );
}

/**
 * Main app callback contract (documents the boundary, spec 8.9.4): the main
 * app implements this function per proposal kind, mapping to existing service
 * functions. Kept as a typed interface here so the contract is explicit.
 */
export type ExecutorFn = (
  approverUserId: number,
  proposal: ApprovedProposal,
) => Promise<Record<string, unknown>>;

export interface ExecutorRegistry {
  account_breach: ExecutorFn;
  account_suspend: ExecutorFn;
  account_unlock: ExecutorFn;
  account_cancel: ExecutorFn;
  account_reset: ExecutorFn;
  trader_ban: ExecutorFn;
  reward_approval: ExecutorFn;
  reward_rejection: ExecutorFn;
  sim_live_decision: ExecutorFn;
  rule_change: ExecutorFn;
  flag_creation: ExecutorFn;
  flag_resolution: ExecutorFn;
}

/** Tool-name → proposal kind mapping (spec 3.5). */
export const PROPOSAL_KIND_BY_TOOL = {
  propose_rule_change: 'rule_change',
  propose_account_reset: 'account_reset',
  propose_account_breach: 'account_breach',
  propose_account_suspend: 'account_suspend',
  propose_account_unlock: 'account_unlock',
  propose_account_cancel: 'account_cancel',
  propose_trader_ban: 'trader_ban',
  propose_reward_approval: 'reward_approval',
  propose_reward_rejection: 'reward_rejection',
  propose_sim_live_decision: 'sim_live_decision',
  propose_flag_creation: 'flag_creation',
  propose_flag_resolution: 'flag_resolution',
} as const;

/** Required approver capability per kind (spec 5.5). */
export const APPROVER_CAPABILITY: Record<string, string> = {
  account_breach: 'prop.risk',
  account_suspend: 'prop.risk',
  account_unlock: 'prop.risk',
  account_cancel: 'prop.risk',
  account_reset: 'prop.risk',
  trader_ban: 'users.suspend',
  rule_change: 'prop.rules',
  reward_approval: 'prop.rewards',
  reward_rejection: 'prop.rewards',
  sim_live_decision: 'prop.rewards',
  flag_creation: 'prop.risk',
  flag_resolution: 'prop.risk',
};

/** Default and max expiry hours per kind (spec 5.4). */
export const EXPIRY_HOURS: Record<string, { def: number; max: number }> = {
  account_breach: { def: 24, max: 72 },
  account_suspend: { def: 24, max: 72 },
  account_unlock: { def: 24, max: 72 },
  account_cancel: { def: 24, max: 72 },
  account_reset: { def: 24, max: 72 },
  trader_ban: { def: 24, max: 72 },
  reward_approval: { def: 72, max: 168 },
  reward_rejection: { def: 72, max: 168 },
  sim_live_decision: { def: 72, max: 168 },
  rule_change: { def: 168, max: 336 },
  flag_creation: { def: 168, max: 336 },
  flag_resolution: { def: 168, max: 336 },
};
