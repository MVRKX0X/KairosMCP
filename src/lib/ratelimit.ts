import type pg from 'pg';
import { rateLimited } from './errors.js';

/**
 * Rate limits and circuit breakers (spec section 7). Shared Postgres-backed
 * counters so limits hold across pods without Redis (open question 4).
 *
 * Classes and starting values are per spec 7.1. All limits per key and per
 * firm; concurrency uses shared expiring leases across service instances.
 */
export type RateClass =
  | 'read' // standard reads: 60/min, 2000/hour per key, 120/min per firm
  | 'heavy' // funnel, pass rates, performance, insights: 6/min, 12/min firm
  | 'action' // low-risk: 20/min, 200/hour key, 40/min firm
  | 'review' // run_breach_review etc: 2/10min key, 1 at a time, 3/10min firm
  | 'proposal'; // 30/hour key, 60/hour firm

interface LimitDef {
  keyLimit: number;
  keyWindowSec: number;
  firmLimit?: number;
  firmWindowSec?: number;
}

const LIMITS: Record<RateClass, LimitDef[]> = {
  read: [
    { keyLimit: 60, keyWindowSec: 60, firmLimit: 120, firmWindowSec: 60 },
    { keyLimit: 2000, keyWindowSec: 3600 },
  ],
  heavy: [{ keyLimit: 6, keyWindowSec: 60, firmLimit: 12, firmWindowSec: 60 }],
  action: [
    { keyLimit: 20, keyWindowSec: 60, firmLimit: 40, firmWindowSec: 60 },
    { keyLimit: 200, keyWindowSec: 3600 },
  ],
  review: [{ keyLimit: 2, keyWindowSec: 600, firmLimit: 3, firmWindowSec: 600 }],
  proposal: [{ keyLimit: 30, keyWindowSec: 3600, firmLimit: 60, firmWindowSec: 3600 }],
};

// Leases survive multiple service instances and expire after a failed worker.
export async function acquireLease(
  client: pg.PoolClient,
  firm: string,
  key: string,
  lease: string,
  review: boolean,
) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,31))', [firm]);
  await client.query('DELETE FROM mcp_leases WHERE firm_id=$1 AND expires_at<=now()', [firm]);
  const {
    rows: [n],
  } = await client.query(
    `SELECT count(*) AS firm,count(*) FILTER(WHERE key_id=$2) AS key,
       count(*) FILTER(WHERE key_id=$2 AND review) AS reviews FROM mcp_leases WHERE firm_id=$1`,
    [firm, key],
  );
  if (+n.firm >= 8 || +n.key >= 4 || (review && +n.reviews >= 1)) throw rateLimited(5);
  await client.query(`INSERT INTO mcp_leases VALUES ($1,$2,$3,$4,now()+interval '60 seconds')`, [
    firm,
    key,
    lease,
    review,
  ]);
}

const bucketStart = (windowSec: number): number => Math.floor(Date.now() / 1000 / windowSec) * windowSec;

/**
 * Atomically increment a shared counter, returning the new count. Expired
 * buckets reset. Prune happens opportunistically.
 */
async function bump(client: pg.PoolClient, bucket: string, windowEndSec: number): Promise<number> {
  const r = await client.query<{ count: number }>(
    `INSERT INTO mcp_rate_counters (bucket, count, window_end)
     VALUES ($1, 1, to_timestamp($2))
     ON CONFLICT (bucket) DO UPDATE
       SET count = CASE WHEN mcp_rate_counters.window_end <= now()
                          THEN 1
                        ELSE mcp_rate_counters.count + 1
                   END,
           window_end = CASE WHEN mcp_rate_counters.window_end <= now()
                               THEN to_timestamp($2)
                             ELSE mcp_rate_counters.window_end
                        END
     RETURNING count`,
    [bucket, windowEndSec.toString()],
  );
  return r.rows[0]!.count;
}

export interface RateVerdict {
  allowed: boolean;
  retryAfterSec: number;
}

/**
 * Pending-proposal outstanding caps (spec 7.1): 50 pending per key, 100 per
 * firm. Enforced at the rate-limit step for the proposal class, before any
 * target resolution; db/proposals.ts repeats the check as a backstop.
 */
export async function checkPendingProposalCaps(
  client: pg.PoolClient,
  keyId: string,
  firmId: string,
): Promise<void> {
  const r = await client.query<{ key_pending: string; firm_pending: string }>(
    `SELECT count(*) FILTER (WHERE key_id = $1) AS key_pending, count(*) AS firm_pending
       FROM partner_proposals WHERE firm_id = $2 AND state = 'pending'`,
    [keyId, firmId],
  );
  if (Number(r.rows[0]?.key_pending ?? 0) >= 50 || Number(r.rows[0]?.firm_pending ?? 0) >= 100) {
    throw rateLimited(300);
  }
}

/**
 * Check and consume rate budget for one call (spec 2.7 step 4). Returns
 * Retry-After in seconds when denied.
 */
export async function checkRate(
  client: pg.PoolClient,
  cls: RateClass,
  keyId: string,
  firmId: string,
): Promise<RateVerdict> {
  let retryAfter = 0;
  for (const def of LIMITS[cls]) {
    const ws = bucketStart(def.keyWindowSec);
    const we = ws + def.keyWindowSec;
    const count = await bump(client, `r:${cls}:k:${keyId}:${def.keyWindowSec}:${ws}`, we);
    if (count > def.keyLimit) {
      retryAfter = Math.max(retryAfter, we - Math.floor(Date.now() / 1000));
    }
    if (def.firmLimit && def.firmWindowSec) {
      const fws = bucketStart(def.firmWindowSec);
      const fwe = fws + def.firmWindowSec;
      const fcount = await bump(client, `r:${cls}:f:${firmId}:${def.firmWindowSec}:${fws}`, fwe);
      if (fcount > def.firmLimit) {
        retryAfter = Math.max(retryAfter, fwe - Math.floor(Date.now() / 1000));
      }
    }
  }
  return { allowed: retryAfter === 0, retryAfterSec: retryAfter };
}

// ---------------------------------------------------------------------------
// Circuit breaker (spec 7.3): pauses a key for 15 minutes after repeated
// post-condition failures or >30 not_found results inside 5 minutes. Kept in
// Postgres so it holds across pods.
// ---------------------------------------------------------------------------
const NOT_FOUND_WINDOW_SEC = 300;
const NOT_FOUND_THRESHOLD = 30;

export async function recordNotFound(client: pg.PoolClient, keyId: string): Promise<boolean> {
  const ws = bucketStart(NOT_FOUND_WINDOW_SEC);
  const count = await bump(client, `nf:k:${keyId}:${ws}`, ws + NOT_FOUND_WINDOW_SEC);
  if (count > NOT_FOUND_THRESHOLD) {
    await tripBreaker(client, keyId, 'not_found_storm');
    return true;
  }
  return false;
}

export async function tripBreaker(client: pg.PoolClient, keyId: string, reason: string): Promise<void> {
  await client.query(
    `UPDATE partner_api_keys
        SET breaker_open_until = now() + interval '15 minutes'
      WHERE key_id = $1`,
    [keyId],
  );
  await client.query(
    `INSERT INTO mcp_outbox(firm_id,event,ref,kind)
    SELECT firm_id,'breaker',key_id||':'||date_trunc('minute',now())::text,$2 FROM partner_api_keys WHERE key_id=$1
    ON CONFLICT DO NOTHING`,
    [keyId, reason],
  );
  if (reason !== 'not_found_storm') {
    const ws = bucketStart(86400);
    const hits = await bump(client, 'postcondition:' + keyId + ':' + ws, ws + 86400);
    if (hits >= 2) {
      await client.query(
        "UPDATE partner_api_keys SET status='suspended' WHERE key_id=$1 AND status='active'",
        [keyId],
      );
      await client.query(
        "UPDATE partner_proposals SET state='withdrawn',version=version+1 WHERE key_id=$1 AND state='pending'",
        [keyId],
      );
    }
  }
  console.warn(JSON.stringify({ event: 'circuit_breaker_tripped', key_id: keyId, reason }));
}

export async function breakerOpen(client: pg.PoolClient, keyId: string): Promise<boolean> {
  const r = await client.query<{ open: boolean }>(
    `SELECT (breaker_open_until IS NOT NULL AND breaker_open_until > now()) AS open
       FROM partner_api_keys WHERE key_id = $1`,
    [keyId],
  );
  return r.rows[0]?.open ?? false;
}
