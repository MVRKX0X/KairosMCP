import { sanitizeText } from './sanitize.js';
const human = new Set([
  'title',
  'body',
  'description',
  'detail',
  'reason',
  'reasoning_summary',
  'rationale',
  'note',
  'notes',
  'failure_reason',
  'rejection_reason',
  'pattern',
  'factors',
  'display_name',
  'label',
  'tiers',
  'lock_reason',
  'key_name',
  'created_by_key',
  'untrusted_text',
]);
export class Blocked extends Error {}

// Check nested structures, including JSON from report bodies and approval records.
export function project(value: unknown, firm: string, field = '', depth = 0): unknown {
  if (depth > 32) throw new Blocked('depth');
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((x) => project(x, firm, field, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      if (k === 'firm_id') {
        if (v !== firm) throw new Blocked('postcondition_firm_mismatch');
        continue;
      }
      if (
        /^(?:id|.*internal_ids?|user_id|account_id|member_user_ids|email|phone|full_name|password|secret_hash|destination.*|ip|session.*|.*login_id|provider_account_id|api_key)$/i.test(
          k,
        )
      )
        throw new Blocked('p0_detected');
      out[k] = project(v, firm, k, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') {
    if (field === 'untrusted_text') return sanitizeText(value);
    if (field === 'tier' && !/^tir_[a-z2-7]{20}$/.test(value)) return { untrusted_text: sanitizeText(value) };
    if (human.has(field)) return { untrusted_text: sanitizeText(value) };
    if (/_minor$/.test(field) && /^-?\d+$/.test(value)) {
      const n = Number(value);
      if (!Number.isSafeInteger(n)) throw new Blocked('invalid_amount');
      return n;
    }
  }
  return value;
}
