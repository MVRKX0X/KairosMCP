# Kairos Partner MCP Connector

A remote [Model Context Protocol](https://modelcontextprotocol.io) server that lets a partner prop firm's own AI assistant read its firm-scoped operations data, run low-risk actions, and propose higher-risk changes for human approval — without Kairos holding partner credentials or exposing other tenants' data.

Implements the **Kairos Partner MCP Connector Technical Spec (3 Dec 2026)**.

## What it is

- **One public endpoint**: `POST /mcp` speaks JSON-RPC 2.0 MCP (`initialize`, `tools/list`, `tools/call`, `prompts/*`, `resources/*`, `ping`).
- **Three tool tiers**:
  - **R (read)** — firm-scoped reads: accounts, breaches, rewards, tiers, flags, insights. 50+ tools.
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
