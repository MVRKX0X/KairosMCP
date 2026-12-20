import type pg from 'pg';

/**
 * Kill switches (spec 7.4): global, actions, proposals, plus per-scope rows
 * ('tool:<name>', 'key:<key_id>', 'firm:<uuid>') in mcp_kill_switch. Env vars
 * are hard stops; database rows are checked on every call without caching.
 */
const envKills = new Map<string, boolean>([
  ['global', process.env.MCP_KILL_GLOBAL === 'true'],
  ['actions', process.env.MCP_KILL_ACTIONS === 'true'],
  ['proposals', process.env.MCP_KILL_PROPOSALS === 'true'],
]);

export async function isKilled(pool: pg.Pool | pg.PoolClient, scopes: string[]): Promise<string | null> {
  const all = ['global', ...scopes];
  const env = all.find((scope) => envKills.get(scope));
  if (env) return env;
  const r = await pool.query('SELECT scope FROM mcp_kill_switch WHERE "on" AND scope=ANY($1) LIMIT 1', [all]);
  return r.rows[0]?.scope ?? null;
}
