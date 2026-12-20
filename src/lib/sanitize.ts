/**
 * Data protection (spec section 8): P0 pattern detection, free-text
 * sanitising, field masking, and output allowlisting.
 */

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /\+?\d[\d\s().-]{6,}\d/g;
const URL_RE = /https?:\/\/[^\s]+/gi;
const LONG_DIGITS_RE = /\b\d{8,}\b/g;
// Control and markup characters (spec 8.6).
// eslint-disable-next-line no-control-regex -- intentional: spec 8.6 requires stripping control chars
const CONTROL_RE = /[\x00-\x1f\x7f\x9f<>\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff]/g;

/** Mask emails, phones, long digit strings and URLs; strip control/markup. */
export function sanitizeText(input: string, maxChars = 500): string {
  let out = input.replace(CONTROL_RE, '').replace(/kpk_(?:live|test)_\S+/gi, '[key]');
  out = out.replace(EMAIL_RE, '[email]');
  out = out.replace(URL_RE, '[url]');
  out = out.replace(PHONE_RE, '[phone]');
  out = out.replace(LONG_DIGITS_RE, '[number]');
  if (out.length > maxChars) out = `${out.slice(0, Math.max(0, maxChars - 1))}…`;
  return out;
}

/** P0 scanner for post-condition checks (spec 8.5). */
export function containsP0(text: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/.test(text) && Number.isFinite(Date.parse(text)))
    return false;
  if (/^sha256:[a-f0-9]{64}$/.test(text)) return false;
  EMAIL_RE.lastIndex = URL_RE.lastIndex = LONG_DIGITS_RE.lastIndex = PHONE_RE.lastIndex = 0;
  return (
    /kpk_(?:live|test)_/i.test(text) ||
    EMAIL_RE.test(text) ||
    URL_RE.test(text) ||
    LONG_DIGITS_RE.test(text) ||
    PHONE_RE.test(text)
  );
}

/** Deep-scan an output payload for any P0-looking string value. */
export function scanForP0(value: unknown): boolean {
  if (typeof value === 'string') return containsP0(value);
  if (Array.isArray(value)) return value.some(scanForP0);
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(scanForP0);
  }
  return false;
}

/** Drop any field not on the allowlist (spec 8.4). */
export function applyAllowlist<T extends Record<string, unknown>>(
  row: T,
  allowlist: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of allowlist) {
    if (key in row) out[key] = row[key];
  }
  return out;
}

/** Wrap a free-text field as untrusted data (spec 2.1, 8.9.6). */
export function untrustedText(input: string | null | undefined, maxChars = 500): string {
  return sanitizeText(input ?? '', maxChars);
}

/** Mask an account number / provider ID to last 4 chars (spec 8.1 P1). */
export function maskLast4(value: string | null | undefined): string | null {
  if (!value) return null;
  return `…${value.slice(-4)}`;
}

/** Small-group bucketing for aggregates (spec 8.4). */
export function bucketSmallGroup<T>(rows: T[], min = 5): { rows: T[]; bucketed: number } {
  if (rows.length < min) return { rows: [], bucketed: rows.length };
  return { rows, bucketed: 0 };
}
