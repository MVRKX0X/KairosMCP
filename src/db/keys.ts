import type pg from 'pg';
import { adminPool, withFirmWrite } from './pool.js';
import { compareHash, hmacSecret, newKeyId, newSecret, formatKey } from '../lib/refs.js';
import { unauthorized, forbidden } from '../lib/errors.js';
import type { FirmContext } from '../lib/context.js';

/**
 * API key lookup, verification and caching (spec 4.3). Secret is stored as
 * HMAC-SHA-256 with a server-side pepper, compared in constant time. Key rows
 * are cached for at most 15 seconds.
 */
export interface KeyRow {
  id: string;
  key_id: string;
  secret_hash: Buffer;
  firm_id: string;
  name: string;
  scopes: string[];
  status: string;
  expires_at: Date | null;
  ip_allowlist: string[] | null;
  share_names: boolean;
  created_by: number | null;
  consecutive_auth_failures: number;
  breaker_open_until: Date | null;
}

export interface FirmRow {
  id: string;
  slug: string;
  display_name: string;
  time_zone: string;
  status: 'active' | 'suspended';
  share_names: boolean;
  allow_actions: boolean;
  allow_proposals: boolean;
  rewards_four_eyes_threshold_minor: number | null;
  no_self_approval: boolean;
}

const pepper = (): string => {
  const p = process.env.MCP_KEY_PEPPER;
  if (!p || p.length < 16) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('MCP_KEY_PEPPER must be set to at least 16 random chars');
    }
    return 'dev-only-pepper';
  }
  return p;
};

// 15-second cache (spec 4.3).
const cache = new Map<string, { row: KeyRow; firm: FirmRow | null; at: number }>();
const CACHE_MS = 15_000;

export function invalidateKeyCache(keyId?: string): void {
  if (keyId) cache.delete(keyId);
  else cache.clear();
}

async function loadKey(keyId: string): Promise<{ row: KeyRow; firm: FirmRow | null } | null> {
  const cached = cache.get(keyId);
  if (cached && Date.now() - cached.at < CACHE_MS && cached.row) {
    return { row: cached.row, firm: cached.firm };
  }
  const r = await adminPool.query<KeyRow>(
    `SELECT id, key_id, secret_hash, firm_id, name, scopes, status, expires_at,
            ip_allowlist, share_names, created_by, consecutive_auth_failures, breaker_open_until
       FROM partner_api_keys WHERE key_id = $1`,
    [keyId],
  );
  if (r.rowCount === 0) {
    cache.set(keyId, { row: null as unknown as KeyRow, firm: null, at: Date.now() });
    return null;
  }
  const row = r.rows[0] as KeyRow;
  const fr = await adminPool.query<FirmRow>(
    `SELECT id, slug, display_name, time_zone, status, share_names,
            allow_actions, allow_proposals, rewards_four_eyes_threshold_minor, no_self_approval
       FROM firms WHERE id = $1`,
    [row.firm_id],
  );
  const firm = fr.rows[0] ?? null;
  cache.set(keyId, { row, firm, at: Date.now() });
  return { row, firm };
}

const ipInCidrs = async (client: pg.PoolClient | pg.Pool, ip: string, cidrs: string[]): Promise<boolean> => {
  // Ask Postgres: inet << cidr works for v4 and v6.
  const r = await client.query<{ ok: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM unnest($1::cidr[]) c WHERE $2::inet <<= c) AS ok',
    [cidrs, ip],
  );
  return r.rows[0]?.ok ?? false;
};

/**
 * Resolve a bearer key to a frozen FirmContext (spec 2.5 layer 1, 2.7 step 2).
 * Unknown key_id and wrong secret both end in the same 401 after the same
 * amount of hashing work.
 */
export async function authenticateKey(
  rawKey: string,
  ip: string | null,
  userAgent: string | null,
  requestId: string,
): Promise<FirmContext> {
  const m = /^kpk_(?:live|test)_(?<keyId>[a-z2-7]{8})_(?<secret>[A-Za-z0-9_-]{43})$/.exec(rawKey);
  // Compute a hash either way so timing does not reveal whether key_id existed.
  const dummyHash = hmacSecret(m?.groups?.secret ?? 'x'.repeat(43), pepper());
  if (!m?.groups) throw unauthorized();
  const parsed = { keyId: m.groups.keyId as string, secret: m.groups.secret as string };

  const loaded = await loadKey(parsed.keyId);
  if (!loaded || !loaded.firm) {
    // Compare against dummy to even out timing.
    compareHash(dummyHash, dummyHash);
    throw unauthorized();
  }
  const { row, firm } = loaded;

  const presented = hmacSecret(parsed.secret, pepper());
  if (!compareHash(presented, row.secret_hash)) throw unauthorized();

  if (row.status !== 'active') throw unauthorized();
  if (row.expires_at && row.expires_at.getTime() < Date.now()) throw unauthorized();
  if (row.breaker_open_until && row.breaker_open_until.getTime() > Date.now()) {
    throw unauthorized();
  }
  if (firm.status === 'suspended') throw forbidden('forbidden', 'firm suspended');

  if (row.ip_allowlist && row.ip_allowlist.length > 0) {
    if (!ip || !(await ipInCidrs(adminPool, ip, row.ip_allowlist))) {
      throw forbidden('forbidden', 'ip not allowed');
    }
  }

  // Best-effort usage stamp; failures must not block the call.
  adminPool
    .query(
      `UPDATE partner_api_keys
         SET last_used_at = now(), last_used_ip = $2, consecutive_auth_failures = 0
       WHERE key_id = $1`,
      [row.key_id, ip],
    )
    .catch(() => undefined);

  return Object.freeze({
    firmId: firm.id,
    firmDisplayName: firm.display_name,
    firmTimeZone: firm.time_zone,
    firmStatus: firm.status,
    keyId: row.key_id,
    keyRowId: row.id,
    scopes: new Set(row.scopes),
    shareNames: row.share_names,
    firmShareNames: firm.share_names,
    allowActions: firm.allow_actions,
    allowProposals: firm.allow_proposals,
    rewardsFourEyesThresholdMinor:
      firm.rewards_four_eyes_threshold_minor === null
        ? null
        : Number(firm.rewards_four_eyes_threshold_minor),
    noSelfApproval: firm.no_self_approval,
    keyCreatedBy: row.created_by,
    ip,
    userAgent,
    requestId,
  });
}

export async function recordAuthFailure(keyId: string | null, ip: string | null): Promise<void> {
  try {
    if (ip) {
      // Security-log the failed attempt with its source (spec 6.3).
      console.warn(JSON.stringify({ event: 'mcp_auth_failure', key_id: keyId ?? 'unknown', ip }));
      // Spec 7.1: 10 failed authentications per minute per IP, then a
      // 15 minute block for that IP.
      const ipStr = ip.slice(0, 64);
      const minute = Math.floor(Date.now() / 60_000);
      const c = await adminPool.query<{ count: number }>(
        `INSERT INTO mcp_rate_counters (bucket, count, window_end)
           VALUES ($1, 1, now() + interval '2 minutes')
         ON CONFLICT (bucket) DO UPDATE SET count = mcp_rate_counters.count + 1
         RETURNING count`,
        [`authfail:ip:${ipStr}:${minute}`],
      );
      if ((c.rows[0]?.count ?? 0) >= 10) {
        await adminPool.query(
          `INSERT INTO mcp_rate_counters (bucket, count, window_end)
             VALUES ($1, 1, now() + interval '15 minutes')
           ON CONFLICT (bucket) DO UPDATE
             SET window_end = GREATEST(mcp_rate_counters.window_end, now() + interval '15 minutes')`,
          [`authblock:ip:${ipStr}`],
        );
      }
    }
    if (keyId) {
      const r = await adminPool.query<{ n: number }>(
        `UPDATE partner_api_keys
           SET consecutive_auth_failures = consecutive_auth_failures + 1
         WHERE key_id = $1 RETURNING consecutive_auth_failures AS n`,
        [keyId],
      );
      const n = r.rows[0]?.n ?? 0;
      if (n >= 10) {
        // Anomaly handling: pause the key for 15 minutes (spec 4.6, 7.3).
        await adminPool.query(
          `UPDATE partner_api_keys
             SET breaker_open_until = now() + interval '15 minutes'
           WHERE key_id = $1`,
          [keyId],
        );
      }
    }
  } catch {
    // never block on failure accounting
  }
}

/** True while an IP is inside its 15 minute failed-auth block (spec 7.1). */
export async function isIpBlocked(ip: string): Promise<boolean> {
  try {
    const r = await adminPool.query(
      `SELECT 1 FROM mcp_rate_counters WHERE bucket = $1 AND window_end > now() LIMIT 1`,
      [`authblock:ip:${ip.slice(0, 64)}`],
    );
    return (r.rowCount ?? 0) > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Key lifecycle (used by the internal service API the dashboard calls).
// ---------------------------------------------------------------------------
export async function createKey(input: {
  firmId: string;
  name: string;
  scopes: string[];
  createdBy: number;
  expiresInDays?: number;
  ipAllowlist?: string[];
  shareNames?: boolean;
  rotatedFrom?: string;
  live?: boolean;
}): Promise<{ key: string; keyId: string; rowId: string }> {
  const keyId = newKeyId();
  const secret = newSecret();
  const expiresDays = Math.min(Math.max(input.expiresInDays ?? 365, 1), 730);
  const r = await adminPool.query<{ id: string }>(
    `INSERT INTO partner_api_keys
       (key_id, secret_hash, firm_id, name, scopes, status, created_by,
        expires_at, ip_allowlist, share_names, rotated_from)
     VALUES ($1, $2, $3, $4, $5, 'active', $6,
             now() + ($7 || ' days')::interval, $8, $9, $10)
     RETURNING id`,
    [
      keyId,
      hmacSecret(secret, pepper()),
      input.firmId,
      input.name,
      input.scopes,
      input.createdBy,
      String(expiresDays),
      input.ipAllowlist ?? null,
      input.shareNames ?? false,
      input.rotatedFrom ?? null,
    ],
  );
  invalidateKeyCache(keyId);
  return {
    key: formatKey(keyId, secret, input.live ?? true),
    keyId,
    rowId: r.rows[0]!.id,
  };
}

export async function revokeKey(keyRowId: string, revokedBy: number, reason: string): Promise<void> {
  const r = await adminPool.query<{ key_id: string; firm_id: string }>(
    `UPDATE partner_api_keys
       SET status = 'revoked', revoked_at = now(), revoked_by = $2, revoke_reason = $3
     WHERE id = $1 AND status = 'active'
     RETURNING key_id, firm_id`,
    [keyRowId, revokedBy, reason],
  );
  if (r.rows[0]) {
    invalidateKeyCache(r.rows[0].key_id);
    // Revoking withdraws that key's pending proposals (spec 4.6, 5.3).
    // partner_proposals is RLS-guarded, so run in the key's firm context.
    await withFirmWrite(r.rows[0].firm_id, async (client) => {
      await client.query(
        `UPDATE partner_proposals
            SET state = 'withdrawn', version = version + 1
          WHERE key_id = $1 AND state = 'pending'`,
        [r.rows[0]!.key_id],
      );
    });
  }
}

export async function listKeys(firmId: string) {
  const r = await adminPool.query(
    `SELECT id, key_id, name, scopes, status, created_by, created_at, expires_at,
            last_used_at, last_used_ip, ip_allowlist, rate_profile, share_names
       FROM partner_api_keys WHERE firm_id = $1 ORDER BY created_at DESC`,
    [firmId],
  );
  return r.rows;
}

export async function rotateKey(oldRowId: string, by: number): Promise<{ key: string; keyId: string; rowId: string }> {
  // partner_api_keys is outside RLS by design (edge bootstrap); read the old
  // row first, then enter the firm context for any firm-scoped writes.
  const cur = await adminPool.query<KeyRow>(
    `SELECT * FROM partner_api_keys WHERE id = $1 AND status = 'active'`,
    [oldRowId],
  );
  if (cur.rowCount === 0) throw new Error('key not found or not active');
  const old = cur.rows[0]!;
  const created = await createKey({
      firmId: old.firm_id,
      name: `${old.name} (rotated)`,
      scopes: old.scopes,
      createdBy: by,
      ...(old.ip_allowlist ? { ipAllowlist: old.ip_allowlist } : {}),
      shareNames: old.share_names,
      rotatedFrom: old.id,
    });
    // Old key auto-expires 14 days after rotation (spec 4.6).
    await adminPool.query(
      `UPDATE partner_api_keys SET expires_at = LEAST(COALESCE(expires_at, now() + interval '14 days'), now() + interval '14 days') WHERE id = $1`,
      [old.id],
    );
    invalidateKeyCache(old.key_id);
    return created;
}

