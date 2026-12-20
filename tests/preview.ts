// Local-only preview, never mounted by either production server. Requires a disposable DB.
import express from 'express';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { dashboard } from '../src/dashboard/router.js';
import { createKey, authenticateKey } from './staff.js';
import { withFirmRead } from '../src/db/pool.js';
import { refFor } from '../src/db/refs.js';
import { runToolCall } from '../src/pipeline.js';

const url = process.env.TEST_DATABASE_URL;
if (
  !url ||
  url !== process.env.DATABASE_URL ||
  process.env.WRITE_DATABASE_URL ||
  process.env.READ_DATABASE_URL ||
  !['localhost', '127.0.0.1'].includes(new URL(url).hostname) ||
  !/^\/(mcp_spec_|kairos_mcp_test)/.test(new URL(url).pathname)
)
  throw Error('Local disposable DB only');
const pool = new pg.Pool({ connectionString: url }),
  firmId = randomUUID();
await pool.query(
  "INSERT INTO firms(id,display_name,slug,sandbox,allow_actions,allow_proposals) VALUES($1,'Harbour Capital',$1::uuid::text,true,true,true)",
  [firmId],
);
await pool.query("INSERT INTO mcp_source.admin_roles VALUES($1,1,'admin'),($1,2,'super')", [firmId]);
await pool.query("INSERT INTO mcp_source.profiles VALUES($1,1,'Sample trader',null)", [firmId]);
await pool.query(
  "INSERT INTO mcp_source.accounts(firm_id,id,user_id,status,locked) VALUES($1,1,1,'active',false)",
  [firmId],
);
const key = await createKey({
  firmId,
  name: 'Operations desk',
  createdBy: 1,
  live: false,
  scopes: ['group:reads', 'group:approval_status', 'group:actions', 'group:proposals'],
});
await createKey({ firmId, name: 'Weekly reporting', createdBy: 2, live: false, scopes: ['group:reads'] });
const ctx = await authenticateKey(key.key, '192.0.2.10', 'preview', randomUUID());
const account_ref = await withFirmRead(firmId, (c) => refFor(c, firmId, 'account', 1));
for (const name of [
  'get_firm_profile',
  'list_accounts',
  'get_kpi_summary',
  'propose_account_suspend',
  'propose_account_reset',
]) {
  const out = await runToolCall(
    { ...ctx, requestId: randomUUID() },
    name,
    name.startsWith('propose')
      ? { account_ref, reason: 'Please review the account standing before changing access.' }
      : name.startsWith('get_kpi')
        ? { window: '7d' }
        : {},
  );
  if (!out.ok) throw Error(JSON.stringify(out.body));
}
const app = express();
app.use(
  '/',
  dashboard({
    pool,
    session: async () => ({ firmId, userId: 2, impersonating: false, stepUp: true }),
    csrf: async (req) =>
      req.get('Origin') === 'http://127.0.0.1:4177' && req.get('X-Kairos-Dashboard') === '1',
    target: async () => ({ label: 'Evaluation 0021', path: '/' }),
    endpoint: 'https://sandbox.example.org/mcp',
    host: {
      allowed: async () => false,
      handlers: {} as never,
      recordAuditLog: async () => {
        throw Error('preview');
      },
      reconcile: async () => 'uncertain',
    },
  }),
);
app.listen(4177, '127.0.0.1', () => console.log('preview ready'));
