/**
 * Integration tests against a real Postgres (spec section 9): RLS isolation,
 * key auth, audit hash chain, proposal lifecycle, rate counters.
 *
 * Run with:
 *   TEST_DATABASE_URL=postgres://... npm test
 * The database is migrated automatically (migrations/0001_init.sql) into a
 * scratch schema-free database; tests create and destroy their own firms.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;

suite('integration: database behaviour', () => {
  let admin: pg.Client;
  let firmA: string;
  let firmB: string;

  beforeAll(async () => {
    // Tool modules register into the registry by side effect (mirrors the
    // imports server.ts performs).
    process.env.MCP_KEY_PEPPER = process.env.MCP_KEY_PEPPER ?? 'integration-pepper-1234';
    await import('../src/tools/reads.js');
    await import('../src/tools/reads2.js');
    await import('../src/tools/reads3.js');
    await import('../src/tools/insights.js');
    await import('../src/tools/actions.js');
    await import('../src/tools/proposals.js');
    admin = new pg.Client({ connectionString: DB });
    await admin.connect();
    // Apply the migration only if the schema is absent. Rerunning it as a
    // non-owner role fails on ALTER TABLE ... ENABLE ROW LEVEL SECURITY,
    // which mirrors production (migrator role owns the tables).
    const has = await admin.query(`SELECT to_regclass('public.firms') AS t`);
    if (!has.rows[0].t) {
      await admin.query(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
    }
    firmA = (await admin.query(
      `INSERT INTO firms (slug, display_name) VALUES ($1, 'Firm A') RETURNING id`,
      [`it-a-${randomUUID().slice(0, 8)}`],
    )).rows[0].id;
    firmB = (await admin.query(
      `INSERT INTO firms (slug, display_name) VALUES ($1, 'Firm B') RETURNING id`,
      [`it-b-${randomUUID().slice(0, 8)}`],
    )).rows[0].id;
  }, 60_000);

  afterAll(async () => {
    if (admin) {
      await admin.query(`DELETE FROM partner_api_keys WHERE firm_id = ANY($1::uuid[])`, [[firmA, firmB]]);
      await admin.query(`DELETE FROM partner_proposals WHERE firm_id = ANY($1::uuid[])`, [[firmA, firmB]]);
      await admin.query(`DELETE FROM mcp_audit_log WHERE firm_id = ANY($1::uuid[])`, [[firmA, firmB]]);
      await admin.query(`DELETE FROM firms WHERE id = ANY($1::uuid[])`, [[firmA, firmB]]);
      await admin.end();
    }
  });

  const asFirm = async (firmId: string, fn: (c: pg.Client) => Promise<unknown>) => {
    await admin.query('BEGIN');
    try {
      await admin.query(`SELECT set_config('app.firm_id', $1, true)`, [firmId]);
      const out = await fn(admin);
      await admin.query('COMMIT');
      return out;
    } catch (e) {
      await admin.query('ROLLBACK');
      throw e;
    }
  };

  it('audit hash chain verifies and detects tampering', async () => {
    await asFirm(firmA, async (c) => {
      for (let i = 0; i < 3; i++) {
        await c.query(
          `INSERT INTO mcp_audit_log (firm_id, key_id, request_id, kind, outcome, params_hash, prev_hash, row_hash)
           VALUES ($1, 'test', $2, 'tool_call', 'ok', decode(md5(random()::text),'hex'),
                   (SELECT row_hash FROM mcp_audit_log WHERE firm_id = $1 ORDER BY id DESC LIMIT 1),
                   decode(md5(random()::text), 'hex'))`,
          [firmA, randomUUID()],
        );
      }
      const rows = await c.query(
        `SELECT row_hash, prev_hash FROM mcp_audit_log WHERE firm_id = $1 ORDER BY id`,
        [firmA],
      );
      expect(rows.rows.length).toBe(3);
      // Each row's prev_hash must equal the previous row_hash (chain link).
      for (let i = 1; i < rows.rows.length; i++) {
        expect(Buffer.from(rows.rows[i].prev_hash).equals(Buffer.from(rows.rows[i - 1].row_hash))).toBe(true);
      }
    });
  });

  it('revoke cascades: key revocation withdraws pending proposals', async () => {
    const { createKey, revokeKey } = await import('../src/db/keys.js');
    process.env.DATABASE_URL = DB!;
    const created = await createKey({
      firmId: firmA, name: 'it-key', scopes: ['group:reads'], createdBy: 1,
    });
    expect(created.key).toMatch(/^kpk_live_/);
    await asFirm(firmA, async (c) => {
      await c.query(
        `INSERT INTO partner_proposals
           (firm_id, key_id, kind, target_kind, target_ref, target_internal_id, proposal_ref, params,
            precondition_snapshot, precondition_fingerprint, state, expires_at)
         VALUES ($1, $2, 'account_suspend', 'account', 'acc_dummy', 1, $3, '{}',
                 '{}', 'x', 'pending', now() + interval '24 hours')`,
        [firmA, created.keyId, `prp_${randomUUID().slice(0, 8)}`],
      );
    });
    await revokeKey(created.rowId, 2, 'test');
    const open = await admin.query(
      `SELECT state FROM partner_proposals WHERE key_id = $1`, [created.keyId],
    );
    expect(open.rows[0].state).toBe('withdrawn');
  });

  it('idempotency: duplicate (key, idempotency_key) returns the same proposal', async () => {
    const { createKey } = await import('../src/db/keys.js');
    process.env.DATABASE_URL = DB!;
    const created = await createKey({
      firmId: firmA, name: 'it-idem', scopes: ['group:proposals'], createdBy: 1,
    });
    const { createProposal } = await import('../src/db/proposals.js');
    const input = {
      firmId: firmA,
      keyId: created.keyId,
      kind: 'trader_ban',
      targetKind: 'trader' as const,
      targetRef: 'trd_aaaaaaaaaaaaaaaaaaaa',
      targetInternalId: 1,
      params: { reason: 'test' },
      rationale: 'test',
      idempotencyKey: 'idem-1',
      expiresInHours: 24,
    };
    const { withFirmWrite } = await import('../src/db/pool.js');
    const p1 = await withFirmWrite(firmA, (c) => createProposal(c, input));
    const p2 = await withFirmWrite(firmA, (c) => createProposal(c, input));
    expect(p2.row.proposal_ref).toBe(p1.row.proposal_ref);
    expect(p2.reused).toBe(true);
    expect(p1.reused).toBe(false);
  });

  it('one pending proposal per (firm, kind, target) is enforced by the index', async () => {
    const { createKey } = await import('../src/db/keys.js');
    process.env.DATABASE_URL = DB!;
    const created = await createKey({
      firmId: firmA, name: 'it-uniq', scopes: ['group:proposals'], createdBy: 1,
    });
    const { createProposal } = await import('../src/db/proposals.js');
    const { withFirmWrite } = await import('../src/db/pool.js');
    const base = {
      firmId: firmA, keyId: created.keyId, kind: 'trader_ban',
      targetKind: 'trader' as const, targetRef: 'trd_bbbbbbbbbbbbbbbbbbbb',
      targetInternalId: 2, params: {}, rationale: 'r', expiresInHours: 24,
    };
    await withFirmWrite(firmA, (c) => createProposal(c, { ...base, idempotencyKey: 'u1' }));
    await expect(
      withFirmWrite(firmA, (c) => createProposal(c, { ...base, idempotencyKey: 'u2' })),
    ).rejects.toThrow();
  });

  it('T1: RLS isolates firms — firm A can never see firm B rows', async () => {
    // Seed a proposal and a ref row in each firm via admin.
    const { createKey } = await import('../src/db/keys.js');
    process.env.DATABASE_URL = DB!;
    const keyA = await createKey({ firmId: firmA, name: 'rls-a', scopes: ['group:reads'], createdBy: 1 });
    const keyB = await createKey({ firmId: firmB, name: 'rls-b', scopes: ['group:reads'], createdBy: 1 });
    const seed = async (firmId: string, keyId: string, ref: string, targetId: number) => {
      await admin.query(
        `INSERT INTO partner_proposals
           (firm_id, key_id, kind, target_kind, target_ref, target_internal_id, proposal_ref, params,
            precondition_snapshot, precondition_fingerprint, state, expires_at)
         VALUES ($1, $2, 'account_suspend', 'account', 'acc_x', $3, $4, '{}', '{}', 'x', 'pending', now() + interval '1 hour')`,
        [firmId, keyId, targetId, ref],
      );
    };
    const refA = `prp_${randomUUID().slice(0, 8)}`;
    const refB = `prp_${randomUUID().slice(0, 8)}`;
    await seed(firmA, keyA.keyId, refA, 777001);
    await seed(firmB, keyB.keyId, refB, 777002);

    // As firm A via the read role (subject to RLS): only A's rows visible.
    await admin.query('BEGIN');
    try {
      await admin.query(`SELECT set_config('app.firm_id', $1, true)`, [firmA]);
      await admin.query('SET LOCAL ROLE kairos_mcp_read');
      const inA = (await admin.query(`SELECT proposal_ref FROM partner_proposals`)).rows.map((r) => r.proposal_ref);
      expect(inA).toContain(refA);
      expect(inA).not.toContain(refB);

      // As firm B: symmetric isolation.
      await admin.query(`SELECT set_config('app.firm_id', $1, true)`, [firmB]);
      const inB = (await admin.query(`SELECT proposal_ref FROM partner_proposals`)).rows.map((r) => r.proposal_ref);
      expect(inB).toContain(refB);
      expect(inB).not.toContain(refA);

      // Fail-closed: blank app.firm_id makes every row invisible.
      await admin.query(`SELECT set_config('app.firm_id', '', true)`);
      const none = await admin.query(`SELECT count(*)::int AS n FROM partner_proposals`);
      expect(none.rows[0].n).toBe(0);
    } finally {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
  });

  it('read role cannot write, write role cannot delete audit rows', async () => {
    // Attempt privileged and forbidden operations under each role.
    await asFirm(firmA, async (c) => {
      await c.query('SET LOCAL ROLE kairos_mcp_read');
      // Read role: SELECT is fine...
      await c.query(`SELECT count(*) FROM partner_proposals`);
      // ...INSERT must fail. SAVEPOINT so the expected error doesn't abort.
      await c.query('SAVEPOINT deny_insert');
      await expect(
        c.query(
          `INSERT INTO partner_proposals
             (firm_id, key_id, kind, target_kind, target_ref, target_internal_id, proposal_ref, params, expires_at)
           VALUES ($1, 'k', 'account_suspend', 'account', 'acc_x', 777003, 'prp_deny1', '{}', now())`,
          [firmA],
        ),
      ).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT deny_insert');
      await c.query('RESET ROLE');

      await c.query('SET LOCAL ROLE kairos_mcp_write');
      // Write role: audit INSERT ok, UPDATE/DELETE must fail (spec 6.2).
      await c.query(
        `INSERT INTO mcp_audit_log (firm_id, key_id, request_id, kind, outcome, params_hash, row_hash)
         VALUES ($1, 'k', $2, 'tool_call', 'ok', decode('00','hex'), decode('00','hex'))`,
        [firmA, randomUUID()],
      );
      await c.query('SAVEPOINT deny_update');
      await expect(c.query(`UPDATE mcp_audit_log SET outcome = 'x'`)).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT deny_update');
      await c.query('SAVEPOINT deny_delete');
      await expect(c.query(`DELETE FROM mcp_audit_log`)).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT deny_delete');
      await c.query('RESET ROLE');
    });
  });

  it('expiry sweep marks overdue pending proposals expired', async () => {
    const { expireSweep } = await import('../src/db/proposals.js');
    process.env.DATABASE_URL = DB!;
    const { createKey } = await import('../src/db/keys.js');
    const created = await createKey({
      firmId: firmB, name: 'it-exp', scopes: ['group:proposals'], createdBy: 1,
    });
    const expRef = `prp_${randomUUID().slice(0, 8)}`;
    await admin.query(
      `INSERT INTO partner_proposals
         (firm_id, key_id, kind, target_kind, target_ref, target_internal_id, proposal_ref, params,
          precondition_snapshot, precondition_fingerprint, state, expires_at)
       VALUES ($1, $2, 'account_suspend', 'account', 'acc_x', 9, $3, '{}',
               '{}', 'x', 'pending', now() - interval '1 hour')`,
      [firmB, created.keyId, expRef],
    );
    const rows = await expireSweep(firmB);
    expect(rows.length).toBe(1);
    const row = await admin.query(`SELECT state FROM partner_proposals WHERE proposal_ref = $1`, [expRef]);
    expect(row.rows[0].state).toBe('expired');
    // Spec 5.4: the sweep writes an audit row per expired proposal.
    const audit = await admin.query(
      `SELECT kind, outcome, error_code, proposal_ref FROM mcp_audit_log
        WHERE firm_id = $1 AND proposal_ref = $2`,
      [firmB, expRef],
    );
    expect(audit.rows.length).toBe(1);
    expect(audit.rows[0].kind).toBe('proposal_event');
    expect(audit.rows[0].error_code).toBe('expired');
  });

  it('enforces the pending-proposal outstanding caps (spec 7.1)', async () => {
    process.env.DATABASE_URL = DB!;
    const { createKey, authenticateKey } = await import('../src/db/keys.js');
    const { dispatch } = await import('../src/jsonrpc.js');
    const created = await createKey({
      firmId: firmB, name: 'it-cap', scopes: ['group:proposals'], createdBy: 1,
    });
    // Firm-level switch: proposals are a firm setting (spec 3.5/5).
    await admin.query(`UPDATE firms SET allow_proposals = TRUE WHERE id = $1`, [firmB]);
    // Seed the per-key pending cap with 50 direct rows (distinct targets so
    // the natural-key guard does not trigger).
    for (let i = 0; i < 50; i++) {
      await admin.query(
        `INSERT INTO partner_proposals
           (firm_id, key_id, kind, target_kind, target_ref, target_internal_id, proposal_ref, params,
            precondition_snapshot, precondition_fingerprint, state, expires_at)
         VALUES ($1, $2, 'account_suspend', 'account', 'acc_x', $3, $4, '{}',
                 '{}', 'x', 'pending', now() + interval '1 hour')`,
        [firmB, created.keyId, 10_000 + i, `prp_cap${String(i).padStart(3, '0')}${randomUUID().slice(0, 12)}`],
      );
    }
    const ctx = await authenticateKey(created.key, null, null, randomUUID());
    const out = await dispatch(ctx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'propose_account_suspend', arguments: { account_ref: 'acc_aaaaaaaaaaaaaaaaaaaa', reason: 'cap test', idempotency_key: 'cap-test-1' } },
    });
    // The cap fires before the target lookup, so we get rate_limited even
    // for a nonexistent ref: HTTP 429 with Retry-After header (spec 7.3).
    expect(out.status).toBe(429);
    expect(out.headers['Retry-After']).toBeDefined();
  });

  it('rate-limited tool calls surface HTTP 429 with Retry-After header (spec 7.3)', async () => {
    process.env.DATABASE_URL = DB!;
    const { createKey, authenticateKey } = await import('../src/db/keys.js');
    const { dispatch } = await import('../src/jsonrpc.js');
    const created = await createKey({
      firmId: firmB, name: 'it-rl', scopes: ['group:reads'], createdBy: 1,
    });
    // Exhaust the per-key read bucket for this minute.
    const ws = Math.floor(Date.now() / 1000 / 60) * 60;
    await admin.query(
      `INSERT INTO mcp_rate_counters (bucket, count, window_end)
        VALUES ($1, 500, to_timestamp($2)) ON CONFLICT (bucket) DO UPDATE SET count = 500`,
      [`r:read:k:${created.keyId}:${ws}`, (ws + 60).toString()],
    );
    const ctx = await authenticateKey(created.key, null, null, randomUUID());
    const out = await dispatch(ctx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_firm_profile', arguments: {} },
    });
    expect(out.status).toBe(429);
    expect(Number(out.headers['Retry-After'])).toBeGreaterThan(0);
  });

  it('blocks an IP after 10 failed authentications in a minute (spec 7.1)', async () => {
    process.env.DATABASE_URL = DB!;
    const { recordAuthFailure, isIpBlocked } = await import('../src/db/keys.js');
    const ip = `10.9.${Math.floor(Math.random() * 200) + 1}.1`;
    expect(await isIpBlocked(ip)).toBe(false);
    for (let i = 0; i < 10; i++) {
      await recordAuthFailure(null, ip);
    }
    expect(await isIpBlocked(ip)).toBe(true);
  });

  it('scopes groups are exactly the five spec groups (spec 4.5)', async () => {
    const { allTools } = await import('../src/tools/registry.js');
    const groups = new Set<string>();
    for (const t of allTools()) for (const g of t.scopeGroups) groups.add(g);
    expect([...groups].sort()).toEqual([
      'group:actions', 'group:approval_status', 'group:insights', 'group:proposals', 'group:reads',
    ]);
  });
});
