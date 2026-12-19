import type pg from 'pg';

/**
 * Kill switches (spec 7.4): global, actions, proposals, plus per-scope rows
 * ('tool:<name>', 'key:<key_id>', 'firm:<uuid>') in mcp_kill_switch. Env vars
 * provide boot-time defaults; DB rows win once read. Effective within seconds
 * because we read on every request with a tiny in-memory cache.
 */
const envKills = new Map<string, boolean>([
  ['global', process.env.MCP_KILL_GLOBAL === 'true'],
  ['actions', process.env.MCP_KILL_ACTIONS === 'true'],
  ['proposals', process.env.MCP_KILL_PROPOSALS === 'true'],
]);

const cache = new Map<string, { on: boolean; at: number }>();
const CACHE_MS = 5_000;

async function readSwitch(pool: pg.Pool, scope: string): Promise<boolean> {
  const cached = cache.get(scope);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.on;
  try {
    const r = await pool.query<{ on: boolean }>(
      'SELECT "on" FROM mcp_kill_switch WHERE scope = $1',
      [scope],
    );
    const on = r.rows[0]?.on ?? envKills.get(scope) ?? false;
    cache.set(scope, { on, at: Date.now() });
    return on;
  } catch {
    // Table not migrated yet or DB issue: fall back to env so a broken DB
    // cannot silently switch features on.
    return envKills.get(scope) ?? false;
  }
}

export async function isKilled(pool: pg.Pool, scopes: string[]): Promise<string | null> {
  for (const scope of ['global', ...scopes]) {
    if (await readSwitch(pool, scope)) return scope;
  }
  return null;
}

export function invalidateSwitchCache(): void {
  cache.clear();
}
