import { z } from 'zod';
import type { ToolResult } from './registry.js';
import { registerTool, refString, idempotencySchema } from './registry.js';
import { resolveRef } from '../db/refs.js';
import { createProposal } from '../db/proposals.js';
import { PROPOSAL_KIND_BY_TOOL } from '../db/executor.js';
import type { FirmContext } from '../lib/context.js';
import type pg from 'pg';

/**
 * Proposal tools (spec 3.5), tier P. Each creates a proposal in the approval
 * queue and returns immediately with state: "pending". Nothing changes until
 * a human approves in the Kairos dashboard. Reason is required, max 1000
 * chars. Explicitly absent (spec 3.5): send reward, mark paid, edit reward,
 * refund, delete user, impersonate, roles, key management, personal data
 * export, trader contact, orders.
 */
const GROUPS = ['group:proposals'];

type Handler = (ctx: FirmContext, client: pg.PoolClient, input: never) => Promise<ToolResult>;
function tool(
  def: Omit<Parameters<typeof registerTool>[0], 'handler' | 'inputSchema'> & {
    schema: z.ZodTypeAny;
    handler: Handler;
  },
) {
  registerTool({
    name: def.name,
    tier: def.tier,
    description: def.description,
    scopeGroups: def.scopeGroups,
    rateClass: def.rateClass,
    inputSchema: def.schema instanceof z.ZodObject ? def.schema.strict() : def.schema,
    ...(def.refInputs ? { refInputs: def.refInputs } : {}),
    handler: def.handler as never,
  });
}

const reasonSchema = z.string().min(1).max(1000);
const evidenceSchema = z
  .array(z.object({ kind: z.string().min(1).max(20), ref: z.string().max(40) }).strict())
  .max(20)
  .optional();

async function propose(
  ctx: FirmContext,
  client: pg.PoolClient,
  toolName: keyof typeof PROPOSAL_KIND_BY_TOOL,
  targetKind: 'account' | 'trader' | 'reward' | 'tier' | 'flag',
  refKind: 'account' | 'trader' | 'reward' | 'tier' | 'flag',
  targetRef: string,
  params: Record<string, unknown>,
  rationale: string | undefined,
  evidenceRefs: Array<{ kind: string; ref: string }> | undefined,
  idempotencyKey: string | undefined,
  expiresInHours: number | undefined,
): Promise<ToolResult> {
  const internalId = await resolveRef(client, ctx.firmId, refKind, targetRef);
  const { row, reused } = await createProposal(client, {
    firmId: ctx.firmId,
    keyId: ctx.keyId,
    kind: PROPOSAL_KIND_BY_TOOL[toolName],
    targetKind,
    targetRef,
    targetInternalId: internalId,
    params,
    ...(rationale !== undefined ? { rationale } : {}),
    ...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    ...(expiresInHours !== undefined ? { expiresInHours } : {}),
  });
  return {
    data: {
      proposal_ref: row.proposal_ref,
      kind: row.kind,
      state: row.state,
      target: { type: targetKind, ref: targetRef },
      created_at: row.created_at.toISOString(),
      expires_at: row.expires_at.toISOString(),
      reused_existing: reused,
      note: 'Nothing changes until a human approves in the Kairos dashboard.',
    },
    summary: reused
      ? `Existing proposal ${row.proposal_ref} returned`
      : `Proposal ${row.proposal_ref} created (pending)`,
    fieldClasses: ['P3'],
    targetRefs: [row.proposal_ref, targetRef],
    proposalRef: row.proposal_ref,
  };
}

tool({
  name: 'propose_account_breach',
  tier: 'P',
  description: 'Propose marking an account as breached. Human approval required (prop.risk).',
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    account_ref: refString('acc'),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(72).optional(),
    ...idempotencySchema,
  }),
  refInputs: { account_ref: 'account' },
  handler: (
    ctx,
    client,
    input: {
      account_ref: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_account_breach',
      'account',
      'account',
      input.account_ref,
      { reason: input.reason },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_account_suspend',
  tier: 'P',
  description: 'Propose suspending an account. Human approval required (prop.risk).',
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    account_ref: refString('acc'),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(72).optional(),
    ...idempotencySchema,
  }),
  refInputs: { account_ref: 'account' },
  handler: (
    ctx,
    client,
    input: {
      account_ref: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_account_suspend',
      'account',
      'account',
      input.account_ref,
      { reason: input.reason },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_account_unlock',
  tier: 'P',
  description: 'Propose removing a lock or suspension. Human approval required (prop.risk).',
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    account_ref: refString('acc'),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(72).optional(),
    ...idempotencySchema,
  }),
  refInputs: { account_ref: 'account' },
  handler: (
    ctx,
    client,
    input: {
      account_ref: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_account_unlock',
      'account',
      'account',
      input.account_ref,
      { reason: input.reason },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_account_cancel',
  tier: 'P',
  description: 'Propose cancelling an account. Human approval required (prop.risk).',
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    account_ref: refString('acc'),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(72).optional(),
    ...idempotencySchema,
  }),
  refInputs: { account_ref: 'account' },
  handler: (
    ctx,
    client,
    input: {
      account_ref: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_account_cancel',
      'account',
      'account',
      input.account_ref,
      { reason: input.reason },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_account_reset',
  tier: 'P',
  description:
    'Propose resetting a simulated prop firm account (new balance, clear lock and counters). Human approval required (prop.risk).',
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    account_ref: refString('acc'),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(72).optional(),
    ...idempotencySchema,
  }),
  refInputs: { account_ref: 'account' },
  handler: (
    ctx,
    client,
    input: {
      account_ref: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_account_reset',
      'account',
      'account',
      input.account_ref,
      { reason: input.reason },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_trader_ban',
  tier: 'P',
  description:
    "Propose banning or suspending a trader across the firm's accounts only. Human approval required (users.suspend, firm-scoped).",
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    trader_ref: refString('trd'),
    scope: z.literal('firm_accounts_only').default('firm_accounts_only'),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(72).optional(),
    ...idempotencySchema,
  }),
  refInputs: { trader_ref: 'trader' },
  handler: (
    ctx,
    client,
    input: {
      trader_ref: string;
      scope: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_trader_ban',
      'trader',
      'trader',
      input.trader_ref,
      { scope: input.scope, reason: input.reason },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_reward_approval',
  tier: 'P',
  description:
    'Propose approving a reward request. Human approval required (prop.<rewards>). Sending and marking as paid stay separate human steps with no tool.',
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    reward_ref: refString('rwd'),
    note: z.string().max(500).optional(),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(168).optional(),
    ...idempotencySchema,
  }),
  refInputs: { reward_ref: 'reward' },
  handler: (
    ctx,
    client,
    input: {
      reward_ref: string;
      note?: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_reward_approval',
      'reward',
      'reward',
      input.reward_ref,
      { reason: input.reason, ...(input.note ? { note: input.note } : {}) },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_reward_rejection',
  tier: 'P',
  description: 'Propose rejecting a reward request. Human approval required (prop.<rewards>).',
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    reward_ref: refString('rwd'),
    rejection_reason: z.string().min(1).max(500),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(168).optional(),
    ...idempotencySchema,
  }),
  refInputs: { reward_ref: 'reward' },
  handler: (
    ctx,
    client,
    input: {
      reward_ref: string;
      rejection_reason: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_reward_rejection',
      'reward',
      'reward',
      input.reward_ref,
      { reason: input.reason, rejection_reason: input.rejection_reason },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_sim_live_decision',
  tier: 'P',
  description:
    "Propose approving or declining an account's move to the next phase. Human approval required (prop.<rewards>).",
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    account_ref: refString('acc'),
    decision: z.enum(['approve', 'decline']),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(168).optional(),
    ...idempotencySchema,
  }),
  refInputs: { account_ref: 'account' },
  handler: (
    ctx,
    client,
    input: {
      account_ref: string;
      decision: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_sim_live_decision',
      'account',
      'account',
      input.account_ref,
      { decision: input.decision, reason: input.reason },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_rule_change',
  tier: 'P',
  description:
    "Propose editing one field on a tier's rules with an effective date. Human approval required (prop.rules, admin or super only).",
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    tier_id: refString('tir'),
    field: z.enum([
      'soft_daily_drawdown_limit_minor',
      'hard_loss_limit_minor',
      'min_seconds_between_trades',
      'hedging_allowed',
      'news_lockout_minutes',
      'purchase_price_minor',
      'reset_price_minor',
    ]),
    new_value: z.union([z.number(), z.boolean()]),
    effective_from: z.string().datetime().optional(),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(336).optional(),
    ...idempotencySchema,
  }),
  refInputs: { tier_id: 'tier' },
  handler: (
    ctx,
    client,
    input: {
      tier_id: string;
      field: string;
      new_value: number | boolean;
      effective_from?: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_rule_change',
      'tier',
      'tier',
      input.tier_id,
      {
        field: input.field,
        new_value: input.new_value,
        effective_from: input.effective_from ?? null,
        reason: input.reason,
      },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

tool({
  name: 'propose_flag_creation',
  tier: 'P',
  description:
    'Propose turning a review finding into a copy trading flag for human follow-up. Human approval required (prop.risk).',
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    trader_refs: z.array(refString('trd')).min(1).max(20),
    pattern: z.string().min(1).max(200),
    evidence_refs: z
      .array(z.object({ kind: z.string().min(1).max(20), ref: z.string().max(40) }).strict())
      .min(1)
      .max(20),
    reason: reasonSchema,
    expires_in_hours: z.number().int().min(1).max(336).optional(),
    ...idempotencySchema,
  }),
  refInputs: { trader_refs: 'trader' },
  handler: async (
    ctx,
    client,
    input: {
      trader_refs: string[];
      pattern: string;
      evidence_refs: Array<{ kind: string; ref: string }>;
      reason: string;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) => {
    const internalIds: number[] = [];
    for (const ref of input.trader_refs) {
      internalIds.push(await resolveRef(client, ctx.firmId, 'trader', ref));
    }
    const { row, reused } = await createProposal(client, {
      firmId: ctx.firmId,
      keyId: ctx.keyId,
      kind: 'flag_creation',
      targetKind: 'trader',
      targetRef: input.trader_refs[0]!,
      targetInternalId: internalIds[0]!,
      params: {
        trader_refs: input.trader_refs,
        member_internal_ids: internalIds,
        pattern: input.pattern,
        reason: input.reason,
      },
      rationale: input.reason,
      evidenceRefs: input.evidence_refs,
      ...(input.idempotency_key !== undefined ? { idempotencyKey: input.idempotency_key } : {}),
      ...(input.expires_in_hours !== undefined ? { expiresInHours: input.expires_in_hours } : {}),
    });
    return {
      data: { proposal_ref: row.proposal_ref, kind: row.kind, state: row.state, reused_existing: reused },
      summary: `Proposal ${row.proposal_ref} created (pending)`,
      fieldClasses: ['P1'],
      targetRefs: [row.proposal_ref, ...input.trader_refs],
      proposalRef: row.proposal_ref,
    };
  },
});

tool({
  name: 'propose_flag_resolution',
  tier: 'P',
  description:
    'Propose clearing or confirming an existing copy trading flag. Human approval required (prop.risk).',
  scopeGroups: GROUPS,
  rateClass: 'proposal',
  schema: z.object({
    flag_ref: refString('flg'),
    resolution: z.enum(['cleared', 'confirmed']),
    notes: z.string().max(500).optional(),
    reason: reasonSchema,
    evidence_refs: evidenceSchema,
    expires_in_hours: z.number().int().min(1).max(336).optional(),
    ...idempotencySchema,
  }),
  refInputs: { flag_ref: 'flag' },
  handler: (
    ctx,
    client,
    input: {
      flag_ref: string;
      resolution: string;
      notes?: string;
      reason: string;
      evidence_refs?: Array<{ kind: string; ref: string }>;
      expires_in_hours?: number;
      idempotency_key?: string;
    },
  ) =>
    propose(
      ctx,
      client,
      'propose_flag_resolution',
      'flag',
      'flag',
      input.flag_ref,
      { resolution: input.resolution, notes: input.notes ?? null, reason: input.reason },
      input.reason,
      input.evidence_refs,
      input.idempotency_key,
      input.expires_in_hours,
    ),
});

// Withdraw is an L-tier action, not a P tool (spec 3.4 table).
tool({
  name: 'withdraw_proposal',
  tier: 'L',
  description: 'Withdraw a pending proposal the assistant made.',
  scopeGroups: ['group:actions', 'group:proposals'],
  rateClass: 'action',
  schema: z.object({
    proposal_ref: refString('prp'),
    note: z.string().max(500).optional(),
    ...idempotencySchema,
  }),
  refInputs: { proposal_ref: 'proposal' },
  handler: async (ctx, client, input: { proposal_ref: string }) => {
    const r = await client.query(
      `UPDATE partner_proposals SET state = 'withdrawn', version = version + 1
        WHERE firm_id = $1 AND proposal_ref = $2 AND key_id = $3 AND state = 'pending'
        RETURNING proposal_ref, state`,
      [ctx.firmId, input.proposal_ref, ctx.keyId],
    );
    if (!r.rows[0]) {
      const { notFound } = await import('../lib/errors.js');
      throw notFound();
    }
    return {
      data: { proposal_ref: input.proposal_ref, state: 'withdrawn' },
      summary: `Proposal ${input.proposal_ref} withdrawn`,
      fieldClasses: ['P3'],
      targetRefs: [input.proposal_ref],
      proposalRef: input.proposal_ref,
      undoable: false,
    };
  },
});
