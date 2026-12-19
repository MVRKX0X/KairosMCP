import type pg from 'pg';
import { rateLimited } from './errors.js';

/**
 * Rate limits and circuit breakers (spec section 7). Shared Postgres-backed
 * counters so limits hold across pods without Redis (open question 4).
 *
 * Classes and starting values are per spec 7.1. All limits per key and per
 * firm; concurrency caps are per-pod in-memory (worst case 2x across 2 pods,
 * accepted for v1).
 */
export type RateClass =
  | 'read'        // standard reads: 60/min, 2000/hour per key, 120/min per firm
  | 'heavy'       // funnel, pass rates, performance, insights: 6/min, 12/min firm
  | 'action'      // low-risk: 20/min, 200/hour key, 40/min firm
  | 'review'      // run_breach_review etc: 2/10min key, 1 at a time, 3/10min firm
  | 'proposal';   // 30/hour key, 60/hour firm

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

// Per-pod concurrency counters (spec 7.1): 4 per key, 8 per firm; 1 concurrent
// review per key.
const inflight = new Map<string, number>();
const MAX_INFLIGHT_KEY = 4;
const MAX_INFLIGHT_FIRM = 8;
const MAX_INFLIGHT_REVIEW_KEY = 1;

export function acquireInflight(kind: 'key' | 'firm' | 'review', id: string): boolean {
  const max = kind === 'key' ? MAX_INFLIGHT_KEY : kind === 'firm' ? MAX_INFLIGHT_FIRM : MAX_INFLIGHT_REVIEW_KEY;
  const mapKey = `${kind}:${id}`;
  const cur = inflight.get(mapKey) ?? 0;
  if (cur >= max) return false;
  inflight.set(mapKey, cur + 1);
  return true;
}

export function releaseInflight(kind: 'key' | 'firm' | 'review', id: string): void {
  const mapKey = `${kind}:${id}`;
  const cur = inflight.get(mapKey) ?? 0;
  if (cur <= 1) inflight.delete(mapKey);
  else inflight.set(mapKey, cur - 1);
}

const bucketStart = (windowSec: number): number =>
  Math.floor(Date.now() / 1000 / windowSec) * windowSec;

/**
 * Atomically increment a shared counter, returning the new count. Expired
 * buckets reset. Prune happens opportunistically.
 */
async function bump(
  client: pg.PoolClient,
  bucket: string,
  windowEndSec: number,
): Promise<number> {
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
    const count = await bump(client, `r:${cls}:k:${keyId}:${ws}`, we);
    if (count > def.keyLimit) {
      retryAfter = Math.max(retryAfter, we - Math.floor(Date.now() / 1000));
    }
    if (def.firmLimit && def.firmWindowSec) {
      const fws = bucketStart(def.firmWindowSec);
      const fwe = fws + def.firmWindowSec;
      const fcount = await bump(client, `r:${cls}:f:${firmId}:${fws}`, fwe);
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

export async function tripBreaker(
  client: pg.PoolClient,
  keyId: string,
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE partner_api_keys
        SET breaker_open_until = now() + interval '15 minutes'
      WHERE key_id = $1`,
    [keyId],
  );
  // Audit as key event — intentionally not through writeAudit (the caller
  // records the full row with context).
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
