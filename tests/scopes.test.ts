import { describe, it, expect } from 'vitest';
import { scopeAllows, type FirmContext } from '../src/lib/context.js';
import { acquireInflight, releaseInflight } from '../src/lib/ratelimit.js';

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

describe('in-flight concurrency caps (spec 7.1)', () => {
  it('per-key cap of 4, per-firm of 8, review of 1', () => {
    const id = `k${Math.random()}`;
    for (let i = 0; i < 4; i++) expect(acquireInflight('key', id)).toBe(true);
    expect(acquireInflight('key', id)).toBe(false);
    releaseInflight('key', id);
    expect(acquireInflight('key', id)).toBe(true);

    const fid = `f${Math.random()}`;
    for (let i = 0; i < 8; i++) expect(acquireInflight('firm', fid)).toBe(true);
    expect(acquireInflight('firm', fid)).toBe(false);
    for (let i = 0; i < 8; i++) releaseInflight('firm', fid);

    const rid = `r${Math.random()}`;
    expect(acquireInflight('review', rid)).toBe(true);
    expect(acquireInflight('review', rid)).toBe(false);
    releaseInflight('review', rid);
    expect(acquireInflight('review', rid)).toBe(true);
  });

  it('release below zero is a no-op', () => {
    const id = `z${Math.random()}`;
    releaseInflight('key', id);
    expect(acquireInflight('key', id)).toBe(true);
  });
});
