// No execution code is reachable from the partner server.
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
