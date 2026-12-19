import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Opaque, firm-scoped references (spec 2.5 layer 5, 8.2). The assistant never
 * sees internal numeric IDs; it sees trd_/acc_/rwd_... strings that only
 * resolve inside one firm.
 */
export const REF_PREFIX = {
  trader: 'trd',
  account: 'acc',
  reward: 'rwd',
  violation: 'vio',
  flag: 'flg',
  alert: 'alr',
  report: 'rep',
  proposal: 'prp',
  task: 'tsk',
  tier: 'tir',
} as const;

export type RefKind = keyof typeof REF_PREFIX;

const KIND_FROM_PREFIX: Record<string, RefKind> = Object.fromEntries(
  Object.entries(REF_PREFIX).map(([kind, prefix]) => [prefix, kind as RefKind]),
);

const base32 = (buf: Buffer): string => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
};

/** 20 base32 chars (100 bits) — collision-proof per firm. */
export const newRef = (kind: RefKind): string =>
  `${REF_PREFIX[kind]}_${base32(randomBytes(13)).slice(0, 20)}`;

/** Random public key id: 8 lowercase base32 chars (spec 4.2). */
export const newKeyId = (): string => base32(randomBytes(5)).slice(0, 8);

/** 32 random bytes, base64url (43 chars, spec 4.2). */
export const newSecret = (): string =>
  randomBytes(32).toString('base64url');

/** Full key string: kpk_live_<key_id>_<secret>. */
export const formatKey = (keyId: string, secret: string, live = true): string =>
  `${live ? 'kpk_live' : 'kpk_test'}_${keyId}_${secret}`;

export const parseKey = (raw: string): { keyId: string; secret: string } | null => {
  const m = /^kpk_(?:live|test)_([a-z2-7]{8})_([A-Za-z0-9_-]{43})$/.exec(raw);
  if (!m) return null;
  return { keyId: m[1] as string, secret: m[2] as string };
};

export const kindOfRef = (ref: string): RefKind | null => {
  const prefix = ref.split('_')[0];
  return prefix ? (KIND_FROM_PREFIX[prefix] ?? null) : null;
};

/**
 * Extract every firm-scoped ref contained in a serialised payload. Used by
 * the layer-4 post-condition check (spec 2.5, T8): each ref found in a tool
 * result must independently resolve to this firm, regardless of how the row
 * was fetched.
 */
const REF_PATTERN = /\b(?:trd|acc|rwd|vio|flg|alr|rep|prp|tsk|tir)_[a-z2-7]{20}\b/g;
export const collectRefs = (payload: unknown): string[] => {
  const text = JSON.stringify(payload) ?? '';
  return [...new Set(text.match(REF_PATTERN) ?? [])];
};

/** HMAC-SHA-256 of a key secret with the server-side pepper (spec 4.3). */
export const hmacSecret = (secret: string, pepper: string): Buffer =>
  createHmac('sha256', pepper).update(secret).digest();

export const compareHash = (a: Buffer, b: Buffer): boolean =>
  a.length === b.length && timingSafeEqual(a, b);

/** sha256 fingerprint for precondition snapshots (spec 5.2). */
export const fingerprint = (obj: unknown): string =>
  `sha256:${createHash('sha256').update(stableStringify(obj)).digest('hex')}`;

export const stableStringify = (value: unknown, seen?: Set<unknown>): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  seen ??= new Set();
  if (seen.has(value)) return '"[circular]"';
  seen.add(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v, seen)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v, seen)}`);
  return `{${entries.join(',')}}`;
};

export const sha256 = (data: string | Buffer): Buffer =>
  createHash('sha256').update(data).digest();
