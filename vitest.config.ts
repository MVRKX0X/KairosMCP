import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Integration tests need a real Postgres with RLS (spec section 9).
    // Set TEST_DATABASE_URL to run them; unit tests always run.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ['tests/**/*.test.ts'],
    env: {
      MCP_KEY_PEPPER: process.env.MCP_KEY_PEPPER ?? 'test-pepper-0123456789abcdef',
      INTERNAL_SERVICE_TOKEN: process.env.INTERNAL_SERVICE_TOKEN ?? 'test-internal-token',
    },
  },
});
