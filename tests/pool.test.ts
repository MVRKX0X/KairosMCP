import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';

it.skipIf(!process.env.TEST_DATABASE_URL)(
  'T13: 100,000 interleaved transactions on a single connection',
  async () => {
    const pool = new pg.Pool({ max: 1, connectionString: process.env.TEST_DATABASE_URL });
    const a = randomUUID(),
      b = randomUUID();
    try {
      await pool.query(
        "INSERT INTO firms(id,slug,display_name) VALUES($1,$1::uuid::text,'Pool A'),($2,$2::uuid::text,'Pool B')",
        [a, b],
      );
      await pool.query('INSERT INTO mcp_source.profiles(firm_id,id) VALUES($1,1),($2,1)', [a, b]);
      const check = async (id: string) => {
        const c = await pool.connect();
        try {
          // UUIDs generated locally. One wire trip per transaction; no client input.
          // eslint-disable-next-line no-restricted-syntax -- generated UUID only, required for multi-statement simple protocol
          const result = (await c.query(`BEGIN; SET LOCAL ROLE kairos_mcp_read;
          SELECT nullif(current_setting('app.firm_id',true),'') AS prior;
          SET LOCAL app.firm_id='${id}';
          SELECT firm_id FROM mcp_source.profiles; COMMIT`)) as unknown as pg.QueryResult[];
          if (
            result[2]!.rows[0].prior !== null ||
            result[4]!.rowCount !== 1 ||
            result[4]!.rows[0].firm_id !== id
          )
            throw Error('pool state mismatch');
        } finally {
          c.release();
        }
      };
      for (let n = 0; n < 1000; n++)
        await Promise.all(Array.from({ length: 100 }, (_, i) => check(i % 2 ? a : b)));
      expect(pool.totalCount).toBe(1);
    } finally {
      await pool.query('DELETE FROM mcp_source.profiles WHERE firm_id IN ($1,$2)', [a, b]);
      await pool.query('DELETE FROM firms WHERE id IN ($1,$2)', [a, b]);
      await pool.end();
    }
  },
  240000,
);
