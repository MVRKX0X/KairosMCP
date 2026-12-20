import { describe, it, expect } from 'vitest';
import { redactParams } from '../src/db/audit.js';

describe('audit redaction (spec 6.2)', () => {
  it('replaces free-text fields with sha256 + length', () => {
    const out = redactParams({ reason: 'trader was rude', account_ref: 'acc_aaaaaaaaaaaaaaaaaaaa' });
    const r = out.reason as { sha256: string; length: number };
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.length).toBe('trader was rude'.length);
    expect(out.account_ref).toBe('acc_aaaaaaaaaaaaaaaaaaaa');
  });

  it('redacts all designated free-text keys', () => {
    const out = redactParams({
      reason: 'a',
      title: 'b',
      body: 'c',
      note: 'd',
      text: 'e',
      rationale: 'f',
      idempotency_key: 'keep',
    });
    for (const k of ['reason', 'title', 'body', 'note', 'text', 'rationale']) {
      expect(typeof (out[k] as { sha256: string }).sha256).toBe('string');
    }
    expect(out.idempotency_key).toMatchObject({ length: 4 });
  });

  it('recurses into nested objects including free text in arrays', () => {
    const out = redactParams({ nested: { reason: 'deep secret' } });
    expect((out.nested as { reason: { sha256: string } }).reason.sha256).toMatch(/^[0-9a-f]{64}$/);
    const arr = redactParams({ notes: ['a', 'b'] });
    expect(arr.notes).toMatchObject([{ length: 1 }, { length: 1 }]);
  });

  it('never stores the raw text anywhere in output', () => {
    const secret = 'the very private rationale';
    const out = redactParams({ reason: secret, ok: 'reason' });
    expect(JSON.stringify(out)).not.toContain(secret);
  });
});
