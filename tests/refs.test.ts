import { describe, it, expect } from 'vitest';
import {
  REF_PREFIX,
  newRef,
  newKeyId,
  newSecret,
  formatKey,
  parseKey,
  kindOfRef,
  hmacSecret,
  compareHash,
  stableStringify,
  fingerprint,
} from '../src/lib/refs.js';

describe('refs', () => {
  it('generates a ref with the right prefix and 20-char base32 body', () => {
    for (const [kind, prefix] of Object.entries(REF_PREFIX)) {
      const ref = newRef(kind as keyof typeof REF_PREFIX);
      const re = new RegExp(`^${prefix}_[a-z2-7]{20}$`);
      expect(ref).toMatch(re);
      expect(kindOfRef(ref)).toBe(kind);
    }
  });

  it('kindOfRef maps prefixes and rejects unknown ones', () => {
    expect(kindOfRef('zzz_abcdefghijklmnopqrst')).toBeNull();
    expect(kindOfRef('not-a-ref')).toBeNull();
  });

  it('key format matches spec: kpk_<env>_<id8>_<secret43>', () => {
    const keyId = newKeyId();
    const secret = newSecret();
    expect(keyId).toMatch(/^[a-z2-7]{8}$/);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const key = formatKey(keyId, secret, true);
    expect(key).toMatch(/^kpk_live_[a-z2-7]{8}_[A-Za-z0-9_-]{43}$/);
    expect(formatKey(keyId, secret, false)).toMatch(/^kpk_test_/);
  });

  it('parseKey round-trips and rejects tampering', () => {
    const keyId = newKeyId();
    const secret = newSecret();
    const key = formatKey(keyId, secret);
    expect(parseKey(key)).toEqual({ keyId, secret });
    expect(parseKey('kpk_live_' + keyId + '_' + secret.slice(0, 42))).toBeNull(); // short secret
    expect(parseKey('not-a-key')).toBeNull();
    expect(parseKey('')).toBeNull();
    expect(parseKey(formatKey(keyId.toUpperCase(), secret))).toBeNull(); // bad charset
  });

  it('hmac + compareHash: constant-time, different secrets differ', () => {
    const pepper = 'p'.repeat(32);
    const a = hmacSecret('secret-a', pepper);
    const b = hmacSecret('secret-b', pepper);
    expect(a.length).toBe(32);
    expect(compareHash(a, a)).toBe(true);
    expect(compareHash(a, b)).toBe(false);
    // Length mismatch must not throw.
    expect(compareHash(a, Buffer.alloc(8))).toBe(false);
  });

  it('stableStringify is key-order independent; fingerprint is stable', () => {
    const x = { b: 2, a: { d: [1, 2], c: null } };
    const y = { a: { c: null, d: [1, 2] }, b: 2 };
    expect(stableStringify(x)).toBe(stableStringify(y));
    expect(fingerprint(x)).toBe(fingerprint(y));
    expect(fingerprint(x)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fingerprint(x)).not.toBe(fingerprint({ ...x, b: 3 }));
  });

  it('stableStringify handles depth/cycles without throwing', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => stableStringify(cyclic)).not.toThrow();
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 50; i++) {
      cur.n = {};
      cur = cur.n as Record<string, unknown>;
    }
    expect(() => stableStringify(deep)).not.toThrow();
  });
});

import { collectRefs, newRef } from '../src/lib/refs.js';

describe('collectRefs (layer-4 post-condition, T8)', () => {
  it('finds every ref shape, deduplicated, inside nested payloads', () => {
    const refs = [newRef('trader'), newRef('account'), newRef('reward'), newRef('proposal'), newRef('tier')];
    const payload = {
      rows: [
        { trader_ref: refs[0], nested: [{ account_ref: refs[1] }], note: `see ${refs[2]}` },
        { proposal_ref: refs[3], tier_ref: refs[4], dup: refs[0] },
      ],
    };
    const found = collectRefs(payload);
    expect(new Set(found)).toEqual(new Set(refs));
    expect(found.length).toBe(refs.length);
  });

  it('ignores ref-shaped strings with invalid base32 or wrong length', () => {
    const payload = {
      bad1: 'trd_ABCDEFGHIJKLMNOPQRST', // uppercase, not base32 lowercase
      bad2: 'acc_tooshort',
      bad3: 'zzz_' + 'a'.repeat(20), // unknown prefix
    };
    expect(collectRefs(payload)).toEqual([]);
  });
});
