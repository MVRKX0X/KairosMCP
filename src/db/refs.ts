import type pg from 'pg';
import { withFirmRead, withFirmWrite } from './pool.js';
import { newRef, type RefKind, kindOfRef } from '../lib/refs.js';
import { notFound } from '../lib/errors.js';

/**
 * Pseudonymised, firm-scoped references (spec 2.5 layer 5, 8.2). The same
 * trader has a different ref for each firm, so refs cannot be matched across
 * firms (T12). Lookups always include firm_id; a foreign ref resolves to
 * nothing and returns the same not_found as one that never existed (T1).
 */
export async function refFor(
  client: pg.PoolClient,
  firmId: string,
  kind: RefKind,
  internalId: number,
): Promise<string> {
  const existing = await client.query<{ ref: string }>(
    'SELECT ref FROM partner_refs WHERE firm_id = $1 AND kind = $2 AND internal_id = $3',
    [firmId, kind, internalId],
  );
  if (existing.rows[0]) return existing.rows[0].ref;
  const ref = newRef(kind);
  await client.query(
    'INSERT INTO partner_refs (firm_id, kind, ref, internal_id) VALUES ($1, $2, $3, $4) ON CONFLICT (firm_id, kind, internal_id) DO NOTHING',
    [firmId, kind, internalId, ref],
  );
  const again = await client.query<{ ref: string }>(
    'SELECT ref FROM partner_refs WHERE firm_id = $1 AND kind = $2 AND internal_id = $3',
    [firmId, kind, internalId],
  );
  return again.rows[0]!.ref;
}

/** Batch ref generation for many ids of one kind (single round trip). */
export async function refsFor(
  client: pg.PoolClient,
  firmId: string,
  kind: RefKind,
  internalIds: number[],
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (internalIds.length === 0) return out;
  const uniq = [...new Set(internalIds)];
  const existing = await client.query<{ internal_id: string; ref: string }>(
    'SELECT internal_id, ref FROM partner_refs WHERE firm_id = $1 AND kind = $2 AND internal_id = ANY($3)',
    [firmId, kind, uniq],
  );
  for (const row of existing.rows) out.set(Number(row.internal_id), row.ref);
  for (const id of uniq) {
    if (!out.has(id)) out.set(id, await refFor(client, firmId, kind, id));
  }
  return out;
}

/**
 * Resolve an opaque ref to its internal id inside one firm. A foreign or
 * nonexistent ref returns not_found with an identical message (spec 8.2).
 */
export async function resolveRef(
  client: pg.PoolClient,
  firmId: string,
  kind: RefKind,
  ref: string,
): Promise<number> {
  if (kindOfRef(ref) !== kind) throw notFound();
  const r = await client.query<{ internal_id: string }>(
    'SELECT internal_id FROM partner_refs WHERE firm_id = $1 AND kind = $2 AND ref = $3',
    [firmId, kind, ref],
  );
  if (!r.rows[0]) throw notFound();
  return Number(r.rows[0].internal_id);
}

export async function withRefsRead<T>(
  firmId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return withFirmRead(firmId, fn);
}

export async function withRefsWrite<T>(
  firmId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return withFirmWrite(firmId, fn);
}

/** On erasure of a trader, delete the mapping row (spec 8.2, rights requests). */
export async function eraseRefMapping(firmId: string, kind: RefKind, internalId: number): Promise<void> {
  await withFirmWrite(firmId, async (client) => {
    await client.query(
      'DELETE FROM partner_refs WHERE firm_id = $1 AND kind = $2 AND internal_id = $3',
      [firmId, kind, internalId],
    );
  });
}
