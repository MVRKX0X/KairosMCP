import { defineConfig } from 'vitest/config';

if (process.env.CI && !process.env.TEST_DATABASE_URL) throw Error('CI requires the Postgres release gate');
const db = process.env.TEST_DATABASE_URL;
if (
  db &&
  (db !== process.env.DATABASE_URL ||
    process.env.WRITE_DATABASE_URL ||
    process.env.READ_DATABASE_URL ||
    !['localhost', '127.0.0.1'].includes(new URL(db).hostname) ||
    !/^\/(mcp_spec_|kairos_mcp_test)/.test(new URL(db).pathname))
)
  throw Error('use matching isolated local test database URLs only');

export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: false, // kill switches are shared across the disposable database
    // Integration tests need a real Postgres with RLS (spec section 9).
    // Set TEST_DATABASE_URL to run them; unit tests always run.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ['tests/**/*.test.ts'],
    env: {
      MCP_KEY_PEPPER: process.env.MCP_KEY_PEPPER ?? 'test-pepper-0123456789abcdef',
    },
  },
});
