// Run with a separate maintenance login, never the connector's DB URL.
// Pipe verification JSON lines to a retention-locked sink. Pruning requires
// an explicit switch and a successful full verification in the same transaction.
import pg from 'pg';
import { verifyChain } from '../dist/db/audit.js';
const url = process.env.MAINTENANCE_DATABASE_URL;
if (!url || !process.env.MCP_KEY_PEPPER) throw Error('maintenance URL and audit pepper required');
const client = new pg.Client({ connectionString: url });
const prune = process.argv.includes('--prune');
await client.connect();
try {
  await client.query('SET ROLE kairos_mcp_maint');
  const firms = (await client.query('SELECT id FROM firms ORDER BY id')).rows;
  for (const { id } of firms) {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.firm_id',$1,true)", [id]);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,41))', [id]);
    const chain = await verifyChain(client, id);
    if (chain.legacy) throw Error('unverified legacy chain; review and anchor before continuing');
    if (prune) {
      await client.query(
        `WITH removed AS (
    DELETE FROM mcp_audit_log a WHERE firm_id=$1 AND
     (at<now()-interval '7 years' OR (at<now()-interval '13 months' AND
        (tier='R' OR kind IN ('auth_failure','rate_limited') OR outcome='denied')))
      AND NOT EXISTS(SELECT 1 FROM mcp_audit_log b WHERE b.undo_of=a.id)
     RETURNING firm_id,id,prev_hash,row_hash)
    INSERT INTO mcp_audit_retired SELECT * FROM removed`,
        [id],
      );
      await client.query('DELETE FROM mcp_replays WHERE firm_id=$1 AND expires_at<=now()', [id]);
    }
    await client.query('COMMIT');
    console.log(JSON.stringify({ firm: id, at: new Date(), ...chain }));
  }
  if (prune) {
    await client.query("DELETE FROM mcp_auth_events WHERE at<now()-interval '13 months'");
    await client.query('DELETE FROM mcp_rate_counters WHERE window_end<=now()');
  }
} finally {
  await client.end();
}
