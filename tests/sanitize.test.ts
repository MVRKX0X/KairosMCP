import { describe, it, expect } from 'vitest';
import {
  sanitizeText,
  containsP0,
  scanForP0,
  applyAllowlist,
  untrustedText,
  maskLast4,
  bucketSmallGroup,
} from '../src/lib/sanitize.js';

describe('sanitize (spec 7/8)', () => {
  it('strips control characters and angle brackets', () => {
    expect(sanitizeText('hello\x00world\x1f<')).toBe('helloworld');
    expect(sanitizeText('a<div>b')).toBe('adivb');
    expect(sanitizeText('line1\nline2')).toBe('line1line2');
  });

  it('masks P0 patterns: emails, phones, URLs, long digit strings', () => {
    expect(sanitizeText('contact bob@example.com now')).toContain('[email]');
    expect(sanitizeText('contact bob@example.com now')).not.toContain('bob@example.com');
    expect(sanitizeText('see https://x.io/secret')).toContain('[url]');
    expect(sanitizeText('call +353 1 234 5678')).toContain('[phone]');
    // Long digit strings are caught by the phone/number patterns:
    expect(sanitizeText('acct 123456789012')).not.toContain('123456789012');
    expect(sanitizeText('just a normal note')).toBe('just a normal note');
  });

  it('truncates long text with ellipsis', () => {
    const long = 'word '.repeat(300);
    const out = sanitizeText(long, 500);
    expect(out.length).toBeLessThanOrEqual(501);
    expect(out.endsWith('…')).toBe(true);
    expect(sanitizeText('short', 500)).toBe('short');
  });

  it('containsP0 flags emails, URLs, long digits, phones', () => {
    expect(containsP0('bob@example.com')).toBe(true);
    expect(containsP0('https://ex.io')).toBe(true);
    expect(containsP0('number 12345678')).toBe(true);
    expect(containsP0('plain text')).toBe(false);
  });

  it('scanForP0 walks nested structures', () => {
    expect(scanForP0({ a: { b: ['user@x.io'] } })).toBe(true);
    expect(scanForP0({ a: [{ b: 'plain' }] })).toBe(false);
    expect(scanForP0(null)).toBe(false);
    expect(scanForP0(42)).toBe(false);
  });

  it('applyAllowlist keeps only declared fields', () => {
    const row = applyAllowlist(
      { a: 1, b: 'drop', c: 'keep' },
      ['a', 'c'] as const,
    );
    expect(row).toEqual({ a: 1, c: 'keep' });
  });

  it('untrustedText sanitizes content for prompt embedding', () => {
    const out = untrustedText('he\x00llo<div>');
    expect(out).toBe('hellodiv');
    expect(untrustedText(null)).toBe('');
  });

  it('maskLast4 keeps only last four digits', () => {
    expect(maskLast4('12345678')).toBe('…5678');
    expect(maskLast4('12')).toBe('…12');
    expect(maskLast4(null)).toBeNull();
    expect(maskLast4(undefined)).toBeNull();
  });

  it('bucketSmallGroup suppresses groups below the privacy floor', () => {
    const big = Array.from({ length: 6 }, (_, i) => ({ id: i }));
    expect(bucketSmallGroup(big).bucketed).toBe(0);
    expect(bucketSmallGroup(big).rows.length).toBe(6);
    const small = [{ id: 1 }, { id: 2 }];
    const res = bucketSmallGroup(small, 5);
    expect(res.rows).toEqual([]);
    expect(res.bucketed).toBe(2);
    expect(bucketSmallGroup([], 5).bucketed).toBe(0);
  });
});
