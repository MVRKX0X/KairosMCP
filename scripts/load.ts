// Synthetic fixture only. Explicit opt-in; never use a live database.
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/server.js';
import { createKey } from '../tests/staff.js';
import { closePools } from '../src/db/pool.js';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const url = process.env.TEST_DATABASE_URL;
if (
  !url ||
  url !== process.env.DATABASE_URL ||
  process.env.WRITE_DATABASE_URL ||
  process.env.READ_DATABASE_URL ||
  !['localhost', '127.0.0.1'].includes(new URL(url).hostname) ||
  !/^\/(mcp_spec_|kairos_mcp_test)/.test(new URL(url).pathname)
)
  throw Error('only an isolated local test database is permitted');
const db = new pg.Client({ connectionString: url });
await db.connect();
const firms = Array.from({ length: 50 }, () => randomUUID());
const keys: string[] = [];
const server = createApp().listen(0, '127.0.0.1');
await once(server, 'listening');
const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp';
const soak = process.argv.includes('--soak');
const timings: number[][] = [[], [], []];
let errors = 0,
  total = 0;
const pct = (values: number[]) =>
  Math.round([...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? 0);
try {
  for (const firmId of firms) {
    await db.query(
      "INSERT INTO firms(id,slug,display_name,allow_actions,sandbox) VALUES($1,$1::uuid::text,'Test',true,true)",
      [firmId],
    );
    await db.query('INSERT INTO mcp_source.profiles SELECT $1,i FROM generate_series(1,100) i', [firmId]);
    await db.query(
      "INSERT INTO mcp_source.accounts(firm_id,id,user_id,locked,status,created_at,updated_at) SELECT $1,i,i,false,'active',now(),now() FROM generate_series(1,100) i",
      [firmId],
    );
    for (let j = 0; j < 3; j++)
      keys.push(
        (
          await createKey({
            firmId,
            scopes: ['group:reads', 'group:actions'],
            name: 'Synthetic',
            createdBy: j + 1,
            live: false,
          })
        ).key,
      );
  }
  const start = Date.now();
  const submit = async (n: number) => {
    const bucket = (Math.floor(n / keys.length) + (n % keys.length)) % 20;
    const cls = bucket < 16 ? 0 : bucket < 19 ? 1 : 2;
    const name =
      cls === 0
        ? n % 2
          ? 'list_accounts'
          : 'get_kpi_summary'
        : cls === 1
          ? 'get_pass_rates'
          : 'create_report';
    const args =
      name === 'list_accounts' ? {} : cls === 2 ? { type: 'weekly_ops', window: '7d' } : { window: '7d' };
    const t = performance.now();
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + keys[n % keys.length], 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: n,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const message = await res.json();
    if (!res.ok || !message.result?.structuredContent?.data) errors++;
    timings[cls]!.push(performance.now() - t);
    total++;
  };
  for (let round = 0; round === 0 || (soak && Date.now() - start < 86400000); round++) {
    const began = Date.now();
    for (let n = 0; n < 3000; n += 12) await Promise.all(Array.from({ length: 12 }, (_, j) => submit(n + j)));
    console.log(
      JSON.stringify({
        total,
        errors,
        elapsedMs: Date.now() - start,
        readP95: pct(timings[0]!),
        heavyP95: pct(timings[1]!),
        rss: process.memoryUsage().rss,
      }),
    );
    if (pct(timings[0]!) >= 500 || pct(timings[1]!) >= 3000 || errors / total >= 0.005) process.exitCode = 1;
    for (const t of timings) t.length = 0;
    if (soak) await delay(Math.max(0, 240000 - (Date.now() - began)));
  }
} finally {
  server.close();
  for (const table of [
    'mcp_audit_log',
    'partner_refs',
    'partner_reports',
    'partner_api_keys',
    'mcp_source.accounts',
    'mcp_source.profiles',
  ])
    await db.query('DELETE FROM ' + table + ' WHERE firm_id=ANY($1)', [firms]);
  await db.query('DELETE FROM firms WHERE id=ANY($1)', [firms]);
  await db.end();
  await closePools();
}
