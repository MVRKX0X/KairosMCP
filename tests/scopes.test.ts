import { describe, it, expect } from 'vitest';
import { scopeAllows, type FirmContext } from '../src/lib/context.js';

const ctx = (scopes: string[]): FirmContext => ({
  firmId: '00000000-0000-0000-0000-000000000000',
  firmDisplayName: 'T',
  firmTimeZone: 'UTC',
  firmStatus: 'active',
  keyId: 'aaaaaaaa',
  keyRowId: '00000000-0000-0000-0000-000000000001',
  scopes: new Set(scopes),
  shareNames: false,
  firmShareNames: false,
  allowActions: false,
  allowProposals: false,
  rewardsFourEyesThresholdMinor: null,
  noSelfApproval: true,
  keyCreatedBy: null,
  ip: null,
  userAgent: null,
  requestId: 'r',
});

describe('scope resolution (spec 4.5)', () => {
  it('exact tool scope wins', () => {
    expect(scopeAllows(ctx(['list_accounts']), 'list_accounts', ['group:reads'])).toBe(true);
  });

  it('group scope covers member tools', () => {
    expect(scopeAllows(ctx(['group:reads']), 'list_accounts', ['group:reads'])).toBe(true);
  });

  it('missing scope denies', () => {
    expect(scopeAllows(ctx(['group:reads']), 'lock_account', ['group:actions'])).toBe(false);
    expect(scopeAllows(ctx([]), 'list_accounts', ['group:reads'])).toBe(false);
  });

  it('a tool in two groups passes with either group', () => {
    expect(scopeAllows(ctx(['group:insights']), 't', ['group:reads', 'group:insights'])).toBe(true);
    expect(scopeAllows(ctx(['group:reads']), 't', ['group:reads', 'group:insights'])).toBe(true);
  });
});
