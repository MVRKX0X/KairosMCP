import pg from 'pg';
import { logger } from '../lib/logger.js';

const { Pool } = pg;

/**
 * Two pools per spec 2.3 and 8.9: a read role (SELECT only) and a connector
 * write role (INSERT/UPDATE on partner_* and mcp_* only). Both fall back to
 * DATABASE_URL so a single-role local setup still runs.
 */
export const readPool: pg.Pool = new Pool({
  connectionString: process.env.READ_DATABASE_URL ?? process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

export const writePool: pg.Pool = new Pool({
  connectionString: process.env.WRITE_DATABASE_URL ?? process.env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

// Admin pool for auth lookups and audits: also the write role.
export const adminPool = writePool;

readPool.on('error', (err) => logger.error({ err }, 'read pool error'));
writePool.on('error', (err) => logger.error({ err }, 'write pool error'));

/**
 * Run a callback inside a transaction with SET LOCAL app.firm_id so RLS
 * policies scope every query (spec 2.5 layer 3, T13). The setting is
 * transaction-local, safe with transaction-mode poolers.
 */
export async function withFirm<T>(
  pool: pg.Pool,
  firmId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (pool === readPool) {
      await client.query("SET LOCAL ROLE kairos_mcp_read; SET LOCAL statement_timeout='3s'");
    } else {
      await client.query("SET LOCAL ROLE kairos_mcp_write; SET LOCAL statement_timeout='10s'");
    }
    await client.query('SET LOCAL search_path = pg_catalog, mcp_source, public');
    await client.query('SELECT set_config($1, $2, true)', ['app.firm_id', firmId]);
    const result = await fn(client);
    if ((await client.query('SELECT 1')).rowCount !== 1) throw Error('transaction aborted');
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Read-only variant: still uses a transaction for SET LOCAL isolation. */
export async function withFirmRead<T>(firmId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return withFirm(readPool, firmId, fn);
}

export async function withFirmWrite<T>(
  firmId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return withFirm(writePool, firmId, fn);
}

export async function closePools(): Promise<void> {
  await Promise.all([readPool.end(), writePool.end()]);
}
