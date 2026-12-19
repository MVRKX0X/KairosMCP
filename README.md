# Kairos Partner MCP Connector

A remote [Model Context Protocol](https://modelcontextprotocol.io) server that lets a partner prop firm's own AI assistant read its firm-scoped operations data, run low-risk actions, and propose higher-risk changes for human approval — without Kairos holding partner credentials or exposing other tenants' data.

Implements the **Kairos Partner MCP Connector Technical Spec (3 Dec 2026)**.

## What it is

- **One public endpoint**: `POST /mcp` speaks JSON-RPC 2.0 MCP (`initialize`, `tools/list`, `tools/call`, `prompts/*`, `resources/*`, `ping`).
- **Three tool tiers** — exactly the spec's 63 decided tools (3.2–3.6), no more, no fewer:
  - **R (read)** — firm-scoped reads: accounts, breaches, rewards, tiers, flags, insights.
  - **L (low-risk actions)** — tags, notes, tasks, reports. Never touches trader or money state.
  - **P (proposals)** — every consequential change is a *proposal* a human approves in the Kairos dashboard. The connector never executes them.
- **An internal service API** (`/internal/*`, token-guarded) the Kairos B2B dashboard calls for key management, firm settings, proposal decisions, and the executor handoff.

## Security model (the important part)

1. **Firm context from the key only** — never from input, headers, or body. Cross-firm references return the same `not_found` as missing rows.
2. **Postgres RLS** with `ENABLE + FORCE ROW LEVEL SECURITY` on every firm-owned table; each request runs in a transaction with `SET LOCAL app.firm_id`. Fail-closed when unset.
3. **Least-privilege roles** — a `SELECT`-only read role and a write role limited to connector tables; audit log is INSERT/SELECT only (no UPDATE/DELETE for anyone but maintenance).
4. **Keys are HMAC-hashed** with a server-side pepper (`MCP_KEY_PEPPER`); only a 15-second in-memory cache ever sees the plaintext lookup. Shown once at creation.
5. **Every call is audited** into `mcp_audit_log` with an HMAC hash chain per firm; free-text params are stored as SHA-256 + length, never raw. Audit failure fails the call.
6. **Prompt-injection hygiene** — trader-supplied free text is sanitized (control chars, emails, phones, URLs, long digit strings masked) and wrapped as untrusted data before it reaches a prompt.
7. **Rate limits + circuit breaker** — DB-backed counters per key and per firm, in-flight caps, and a 15-minute breaker after a `not_found` storm or P0 detection.

## Layout

```
src/
  index.ts        entrypoint (Express, graceful shutdown)
  server.ts       POST /mcp + /internal service API
  jsonrpc.ts      MCP JSON-RPC dispatcher
  pipeline.ts     10-step request pipeline (auth → scope → rate → validate → run → sanitize → audit)
  tools/          tool registry + reads/actions/proposals/insights modules
  db/             pools, keys, refs, audit, executor, proposals
  lib/            refs (opaque IDs), sanitize, kill switch, rate limit, context, errors, logger
  prompts/        5 guided workflows (daily ops briefing, breach triage, ...)
  resources/      4 read-only reference documents
migrations/0001_init.sql   schema, RLS, roles, grants
tests/            unit tests always run; integration tests need TEST_DATABASE_URL
scripts/migrate.mjs        migration runner
```

## Running

Requires Node 20+ and Postgres 14+.

```bash
cp .env.example .env   # set DATABASE_URL, MCP_KEY_PEPPER, INTERNAL_SERVICE_TOKEN
npm ci
npm run migrate        # applies migrations/0001_init.sql
npm run dev            # or: npm run build && npm start
```

`GET /healthz` for liveness. Docker: `docker build -t kairos-mcp . && docker run -p 8080:8080 --env-file .env kairos-mcp`.

### Database roles

The migration creates three `NOLOGIN` roles (`kairos_mcp_read`, `kairos_mcp_write`, `kairos_mcp_maint`) and grants per spec §8.9. Grant them login users and wire `READ_DATABASE_URL` / `WRITE_DATABASE_URL` in production; both fall back to `DATABASE_URL` in development. The migrator must own the tables (RLS `FORCE` requires it); statement-timeouts on roles are skipped gracefully if the migrator lacks `CREATEROLE`.

## Testing

```bash
npm test                          # unit tests (no DB needed)
TEST_DATABASE_URL=postgres://... npm test   # + integration: RLS isolation, key auth,
                                            # audit chain, proposal lifecycle, role grants
```

CI (`.github/workflows/checks.yml`) runs lint, typecheck, the full suite against a Postgres service, and a build.

## What this repo deliberately does not do (spec §3.5)

Send/mark-paid/edit rewards, refunds, delete users, impersonate, change roles, manage keys from MCP, export personal data, contact traders, or place orders. Those stay in the main Kairos app. Proposals are the only path to consequential state, and a human decides them.

Dashboard UI pages ("Assistant connection", "Assistant approvals") live in the main Kairos app and call this service's `/internal/*` API; they are not part of this repo.

## Conformance vs the spec

This repo implements the standalone connector service the spec assigns to this surface. Verified against a real Postgres with RLS (integration suite + live smoke test):

- All 63 decided tools; scopes (`tool name` or the five spec groups `group:reads|insights|actions|proposals|approval_status`); envelope shape `{data, meta{as_of, firm, row_count, truncated, schema_version: "1.0", request_id}, summary}`; 256 KB response cap; pagination (default 25 / max 100, cursor).
- Key model (§4): `kpk_live_` format, peppered HMAC-SHA-256 storage, 15 s cache, constant-time compare, 365/730-day expiry bounds, `rate_profile`, `rotated_from`, `ip_allowlist`, `share_names`.
- Rate limits (§7.1): per-key and per-firm classes exactly as specified, pending-proposal outstanding caps 50/key + 100/firm, concurrency caps 4/8/1, failed auth 10/min per IP → 15-minute block, circuit breaker (>30 `not_found`/5 min), per-IP and per-key anomaly pauses, `Retry-After` as an HTTP header on every 429 (tool bodies also carry `retry_after`).
- Isolation (§2.5): firm context from the key only; RLS `ENABLE + FORCE` with fail-closed blank-setting policy; read `SELECT`-only role vs write role limited to connector tables; DAL import restriction enforced by ESLint in CI; **layer-4 post-condition check** independently resolves every ref found in a payload against this firm and fails closed + trips the breaker on a mismatch; P0 scanner likewise fails closed.
- Audit (§6): fail-closed write, hash chain per firm, free-text params hashed, INSERT/SELECT-only grants tested, proposal expiry sweep writes one audit row per expired proposal.
- Proposals (§5): object shape, expiry bounds table, one-pending-per-target partial index, (key_id, idempotency_key) 24 h replay, compare-and-set decision, executor handoff via `POST /internal/execute` taking only a proposal ref.

**Still outside this repo (the spec assigns them to the main app / ops):** the dashboard pages (§4.7, §5.6) and approver capability enforcement, notifications (§5.7), the executor service that runs approved proposals through existing app functions (§5.8/§5.10) plus its recovery job, nightly hash-chain verification and chain-head export (§6.4), retention jobs (§6.5), precomputed daily snapshots for heavy reads (§7.2), production load sign-off, and the pre-partner external security review (§9.9). The expiry sweeper here runs in-process every 5 minutes (`SWEEP_INTERVAL_MS` overridable).

**Test coverage is deliberately a subset of §9's release gate.** Implemented: RLS backstop (T7), role privilege tests (T14), grant checks, audit completeness incl. tamper- and deny-write cases, undo round trips, scope matrix, registry greps, P0 sanitisation, pending caps, per-IP block, HTTP 429/Retry-After, expiry sweep with audit rows. Not yet: the three-firm fixture with count/aggregate equality (T1–T3), injected foreign-row post-condition trip (T8 unit form), cross-firm proposal flows via a dashboard harness (T9), timing analysis (T10), dashboard-side isolation (T11), pool/cache leakage soak (T13), load/soak (9.8), and the full hostile-string corpus (9.7).

**Assumptions to confirm before production:** Variant S tenancy (firm-scoped rows added to existing prop tables) and the guessed main-app table/column names (`profiles`, `accounts`, `prop_*`, `crm_*`) — map to the real schema in `migrations/0001_init.sql` before connecting live data.
