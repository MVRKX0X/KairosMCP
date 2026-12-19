import { describe, it, expect } from 'vitest';
import { allTools, getTool, proposalStateChangers } from '../src/tools/registry.js';
import '../src/tools/reads.js';
import '../src/tools/reads2.js';
import '../src/tools/reads3.js';
import '../src/tools/insights.js';
import '../src/tools/actions.js';
import '../src/tools/proposals.js';
import { EXPIRY_HOURS, PROPOSAL_KIND_BY_TOOL } from '../src/db/executor.js';
import { encodeCursor, decodeCursor } from '../src/tools/registry.js';

describe('tool registry', () => {
  it('every registered tool has unique name, valid schema and required metadata', () => {
    const tools = allTools();
    expect(tools.length).toBeGreaterThanOrEqual(60);
    const names = new Set<string>();
    for (const t of tools) {
      expect(names.has(t.name), `duplicate tool ${t.name}`).toBe(false);
      names.add(t.name);
      expect(t.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(['R', 'L', 'P']).toContain(t.tier);
      expect(['read', 'heavy', 'action', 'review', 'proposal']).toContain(t.rateClass);
      expect(t.scopeGroups.length).toBeGreaterThan(0);
      expect(t.description.length).toBeGreaterThan(10);
      expect(typeof t.inputSchema.parse).toBe('function');
      expect(typeof t.handler).toBe('function');
    }
  });

  it('no excluded operations exist as tools (spec 3.5)', () => {
    const names = allTools().map((t) => t.name);
    const banned = [
      'send_reward', 'mark_paid', 'edit_reward', 'refund', 'delete_user',
      'impersonate', 'change_role', 'create_key', 'revoke_key', 'export_data',
      'contact_trader', 'place_order', 'send_payout',
    ];
    for (const b of banned) for (const n of names) expect(n).not.toContain(b);
  });

  it('proposal tools map to executor kinds; only withdraw_proposal changes P state', () => {
    for (const [toolName, kind] of Object.entries(PROPOSAL_KIND_BY_TOOL)) {
      const t = getTool(toolName);
      expect(t, `${toolName} not registered`).toBeDefined();
      expect(t!.tier).toBe('P');
      expect(kind).toMatch(/^[a-z_]+$/);
    }
    // Spec 9.3: the only tool allowed to change proposal state is withdraw.
    const changers = proposalStateChangers().filter(
      (n) => n !== 'withdraw_proposal' && !n.startsWith('propose_'),
    );
    expect(changers).toEqual([]);
  });

  it('expiry bounds match spec 5.4 table', () => {
    expect(EXPIRY_HOURS.account_suspend).toEqual({ def: 24, max: 72 });
    expect(EXPIRY_HOURS.reward_approval).toEqual({ def: 72, max: 168 });
    expect(EXPIRY_HOURS.rule_change).toEqual({ def: 168, max: 336 });
    for (const [k, v] of Object.entries(EXPIRY_HOURS)) {
      expect(v.def, k).toBeLessThanOrEqual(v.max);
      expect(v.def, k).toBeGreaterThan(0);
    }
  });

  it('cursor encode/decode round-trips and junk falls back to 0', () => {
    expect(decodeCursor(encodeCursor(0))).toBe(0);
    expect(decodeCursor(encodeCursor(499))).toBe(499);
    expect(decodeCursor('!!junk!!')).toBe(0);
    expect(decodeCursor(encodeCursor(-5))).toBe(0);
    expect(decodeCursor(undefined)).toBe(0);
  });
});
