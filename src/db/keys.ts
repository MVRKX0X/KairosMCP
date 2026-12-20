import { randomUUID } from 'node:crypto';
import { writeAudit } from './audit.js';
import { sanitizeText } from '../lib/sanitize.js';
import type pg from 'pg';
import { adminPool, withFirmWrite } from './pool.js';
import { compareHash, hmacSecret, newKeyId, newSecret, formatKey } from '../lib/refs.js';
import { unauthorized, forbidden } from '../lib/errors.js';
import type { FirmContext } from '../lib/context.js';

/**
 * API key lookup and verification (spec 4.3). Secret is stored as
 * HMAC-SHA-256 with a server-side pepper, compared in constant time. Key rows
 * are read on each request, without a stale permission window.
 */
export interface KeyRow {
  id: string;
  key_id: string;
  secret_hash: Buffer;
  sandbox: boolean;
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
  sandbox: boolean;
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

// Always consult the current binding to make cross-pod revocation immediate.
async function loadKey(keyId: string): Promise<{ row: KeyRow; firm: FirmRow | null } | null> {
  const r = await adminPool.query<KeyRow>(
    `SELECT id,sandbox,key_id,secret_hash, firm_id, name, scopes, status, expires_at,
            ip_allowlist, share_names, created_by, consecutive_auth_failures, breaker_open_until
       FROM partner_api_keys WHERE key_id = $1`,
    [keyId],
  );
  if (r.rowCount === 0) {
    await adminPool.query('SELECT id FROM firms WHERE id=$1', ['00000000-0000-0000-0000-000000000000']);
    return null;
  }
  const row = r.rows[0] as KeyRow;
  const fr = await adminPool.query<FirmRow>(
    `SELECT id, slug, display_name, time_zone, status, share_names,sandbox,
            allow_actions, allow_proposals, rewards_four_eyes_threshold_minor, no_self_approval
       FROM firms WHERE id = $1`,
    [row.firm_id],
  );
  const firm = fr.rows[0] ?? null;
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

  const presented = dummyHash;
  if (!compareHash(presented, row.secret_hash)) throw unauthorized();

  if (row.sandbox !== firm.sandbox || row.sandbox !== rawKey.startsWith('kpk_test_')) throw unauthorized();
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

  // Wait for the usage stamp so the dashboard sees the latest request.
  await adminPool.query(
    `UPDATE partner_api_keys
         SET last_used_at = now(), last_used_ip = $2, consecutive_auth_failures = 0
       WHERE key_id = $1`,
    [row.key_id, ip],
  );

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
      firm.rewards_four_eyes_threshold_minor === null ? null : Number(firm.rewards_four_eyes_threshold_minor),
    noSelfApproval: firm.no_self_approval,
    keyCreatedBy: row.created_by,
    ip,
    userAgent: userAgent ? sanitizeText(userAgent, 200) : null,
    requestId,
  });
}

export async function recordAuthFailure(keyId: string | null, ip: string | null): Promise<void> {
  const requestId = randomUUID();
  await adminPool.query('INSERT INTO mcp_auth_events(ip,request_id,key_id) VALUES($1,$2,$3)', [
    ip,
    requestId,
    keyId,
  ]);
  if (ip) {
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
    const r = await adminPool.query('SELECT firm_id FROM partner_api_keys WHERE key_id=$1', [keyId]);
    const firmId = r.rows[0]?.firm_id;
    if (!firmId) return;
    await withFirmWrite(firmId, async (client) => {
      const n = (
        await client.query(
          "SELECT count(distinct ip) AS n FROM mcp_auth_events WHERE key_id=$1 AND at>now()-interval '15 minutes'",
          [keyId],
        )
      ).rows[0].n;
      const suspend = Number(n) >= 10;
      await client.query(
        `UPDATE partner_api_keys SET consecutive_auth_failures=consecutive_auth_failures+1,
         status=CASE WHEN $2 THEN 'suspended' ELSE status END WHERE key_id=$1 AND status='active'`,
        [keyId, suspend],
      );
      if (suspend) {
        await client.query(
          "UPDATE partner_proposals SET state='withdrawn',version=version+1 WHERE key_id=$1 AND state='pending'",
          [keyId],
        );
        await client.query(
          "INSERT INTO mcp_outbox(firm_id,event,ref,kind) VALUES($1,'suspended',$2,'auth_anomaly') ON CONFLICT DO NOTHING",
          [firmId, keyId],
        );
      }
      await writeAudit(
        client,
        { firmId, keyId, ip, userAgent: null, requestId },
        { kind: 'auth_failure', outcome: 'denied', errorCode: suspend ? 'suspended' : 'unauthorized' },
      );
    });
  }
}

export async function isIpBlocked(ip: string): Promise<boolean> {
  const r = await adminPool.query(
    `SELECT 1 FROM mcp_rate_counters WHERE bucket = $1 AND window_end > now() LIMIT 1`,
    [`authblock:ip:${ip.slice(0, 64)}`],
  );
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Key lifecycle (used only by the signed-in host dashboard).
// ---------------------------------------------------------------------------
export async function createKey(
  input: {
    firmId: string;
    name: string;
    scopes: string[];
    createdBy: number;
    expiresInDays?: number;
    ipAllowlist?: string[];
    shareNames?: boolean;
    rotatedFrom?: string;
    live?: boolean;
  },
  tx: pg.PoolClient,
): Promise<{ key: string; keyId: string; rowId: string }> {
  const keyId = newKeyId();
  const secret = newSecret();
  const expiresDays = Math.min(Math.max(input.expiresInDays ?? 365, 1), 730);
  const r = await tx.query<{ id: string }>(
    `INSERT INTO partner_api_keys
       (key_id, secret_hash, firm_id, name, scopes, status, created_by,
        expires_at, ip_allowlist, share_names, rotated_from,sandbox)
     VALUES ($1, $2, $3, $4, $5, 'active', $6,
             now() + ($7 || ' days')::interval, $8, $9, $10,$11)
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
      input.live === false,
    ],
  );
  await keyEvent(tx, input.firmId, keyId, input.createdBy, input.rotatedFrom ? 'rotated' : 'created', {
    scopes: input.scopes,
  });
  return {
    key: formatKey(keyId, secret, input.live ?? true),
    keyId,
    rowId: r.rows[0]!.id,
  };
}

export async function keyEvent(
  c: pg.PoolClient,
  firmId: string,
  keyId: string,
  actor: number,
  event: string,
  params: Record<string, unknown> = {},
) {
  await writeAudit(
    c,
    { firmId, keyId, ip: null, userAgent: 'dashboard', requestId: randomUUID() },
    { kind: 'key_event', tool: event, outcome: 'ok', params, afterState: { actor, event } },
  );
}
export async function revokeKey(
  id: string,
  actor: number,
  reason: string,
  firm: string,
  tx: pg.PoolClient,
): Promise<void> {
  const r = await tx.query(
    `UPDATE partner_api_keys SET status='revoked',revoked_at=now(),revoked_by=$2,revoke_reason=$3
  WHERE id=$1 AND firm_id=$4 AND status IN ('active','suspended') RETURNING key_id`,
    [id, actor, reason, firm],
  );
  const key = r.rows[0]?.key_id;
  if (!key || !firm) throw forbidden('forbidden', 'key unavailable');
  const withdrawn = await tx.query(
    "UPDATE partner_proposals SET state='withdrawn',version=version+1 WHERE key_id=$1 AND state='pending' RETURNING proposal_ref",
    [key],
  );
  for (const p of withdrawn.rows)
    await writeAudit(
      tx,
      { firmId: firm, keyId: key, ip: null, userAgent: 'dashboard', requestId: randomUUID() },
      {
        kind: 'proposal_event',
        outcome: 'ok',
        proposalRef: p.proposal_ref,
        afterState: { state: 'withdrawn', actor },
      },
    );
  await keyEvent(tx, firm, key, actor, 'revoked', { reason });
}
export async function rotateKey(c: pg.PoolClient, firm: string, id: string, actor: number, exposed = false) {
  const old = (
    await c.query<KeyRow>(
      "SELECT * FROM partner_api_keys WHERE id=$1 AND firm_id=$2 AND status='active' FOR UPDATE",
      [id, firm],
    )
  ).rows[0];
  if (!old) throw forbidden('forbidden', 'key unavailable');
  const next = await createKey(
    {
      firmId: firm,
      name: old.name,
      scopes: old.scopes,
      createdBy: actor,
      shareNames: old.share_names,
      ...(old.ip_allowlist ? { ipAllowlist: old.ip_allowlist } : {}),
      rotatedFrom: id,
      live: !old.sandbox,
    },
    c,
  );
  if (exposed) await revokeKey(id, actor, 'exposed', firm, c);
  else
    await c.query(
      "UPDATE partner_api_keys SET reminder_at=now()+interval '7 days',expires_at=least(expires_at,now()+interval '14 days') WHERE id=$1",
      [id],
    );
  return next;
}
