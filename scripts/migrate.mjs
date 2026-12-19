#!/usr/bin/env node
// Additive-only migration runner. Runs every migrations/*.sql in order inside
// a single transaction each. Never drops. Mirrors scripts/safe-db-push.mjs in
// the main app's spirit: forward-only, table-ownership safe.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Client } = pg;
const dir = path.dirname(fileURLToPath(import.meta.url));

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const client = new Client({ connectionString: url });
await client.connect();
try {
  await client.query(`CREATE TABLE IF NOT EXISTS _mcp_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const files = (await readdir(path.join(dir, '..', 'migrations')))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const seen = await client.query('SELECT 1 FROM _mcp_migrations WHERE name = $1', [file]);
    if (seen.rowCount) {
      console.log(`skip ${file}`);
      continue;
    }
    const sql = await readFile(path.join(dir, '..', 'migrations', file), 'utf8');
    console.log(`apply ${file}`);
    await client.query(sql);
    await client.query('INSERT INTO _mcp_migrations (name) VALUES ($1)', [file]);
  }
  console.log('migrations complete');
} finally {
  await client.end();
}
