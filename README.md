# Kairos Partner MCP Connector

This repository contains the partner MCP listener, the firm-scoped database contract, and modules to mount in a separate staff application. It does **not** contain the production trading application. A green connector build is not authorization to enable live data, approve proposals, or move funds.

## Runtime boundaries

- **Partner listener:** `POST /mcp` with bearer authentication and JSON-RPC over stateless HTTP. `GET /healthz` checks process liveness. No key-management, approval, operations or execution endpoint is exposed here. Existing callers of the old internal API must migrate before rollout.
- **Tool registry:** 63 reads, insights, internal actions, proposal and status tools in total. Business records are read through a firm-scoped projection. Local actions write connector data; proposals create pending requests. No payment, paid-status, order entry, or assistant approval path.
- **Staff dashboard:** the host mounts `dashboard(options)` from `src/dashboard/router.ts` under its authenticated staff route. Keep the adjacent `dashboard/` assets with the build. Supply an authenticated server-side session (firm, staff ID, impersonation state and recent step-up), actual CSRF verification, a firm-scoped target-link resolver, MCP endpoint and host service bindings. Never accept the staff identity from the partner request.
- **Operations:** mount `operations(options)` from `src/dashboard/operations.ts` only inside platform operations. It uses a distinct database role and platform session. Support and admin can request audited activity for selected firms. A stepped-up platform admin can pause/resume a tool, key, firm, actions, proposals or all traffic. Environment stops remain authoritative.
- **Approval workflow:** `src/dashboard/workflow.ts` validates membership, permissions, current target, policy, expiry, stored proposal and version. The host supplies transactional handlers, eligibility checks, reconciliation and human audit logging. The executor takes a stored proposal reference. Handler implementations must recheck ownership against authoritative locked rows and deduplicate using that reference. Reward approval must only change approval status. Never bind a transfer service.
- **Jobs:** the listener schedules expiry and monitoring. The host separately schedules `runJobs(pool, firm, host, notify)` for each firm, including approved-work recovery and notification outbox delivery. The host resolves recipients; deduplicate on the supplied event key. Do not mount test fixtures or service doubles in deployed environments.

## Database and setup

Use Node 20 or later and PostgreSQL 16 or later. Run `npm ci`. Run `DATABASE_URL=<migration-url> npm run migrate` as a dedicated schema owner able to provision roles. Migrations are ordered, serialized and tracked in `_mcp_migrations`. Do not pass the migrator URL to application processes.

The shared-database variant uses `mcp_source` as an explicit **input contract**, not as an automatic copy or production backfill. The host must supply verified firm ownership and current membership, account, event, tier, trade, risk, CRM, order and reward projections. Never infer partner ownership from an issuer label or fall back to global business tables. Use separate databases, credentials and projection publishers for sandbox and live.

Provision separate nonsuperuser, non-owner logins without BYPASSRLS, each inheriting **only** its intended role:

| Process | Role | Configuration |
| --- | --- | --- |
| Connector read pool | `kairos_mcp_read` | `READ_DATABASE_URL` |
| Connector infrastructure/write pool | `kairos_mcp_write` | `WRITE_DATABASE_URL` |
| Authenticated dashboard and worker | `kairos_mcp_staff` | host-supplied pool |
| Platform operations | `kairos_mcp_ops` | separate host-supplied pool |
| Isolated chain verifier | `kairos_mcp_maint` | `MAINTENANCE_DATABASE_URL` |

Use the role-specific URLs for shared connector modules in the host as well. Configure the same high-entropy `MCP_KEY_PEPPER` via the deployment secret manager for key issuance, authentication and verification. Never commit real values. Set `NODE_ENV=production`, configure TLS and proxy boundaries, then `npm run build` and `npm start`. Check `.env.example` for optional origins and proxies. The host must enforce secure session and transport settings independently.

After building, run `node scripts/audit.mjs` with the maintenance URL and pepper. Compare daily heads with independently protected prior records and send output to retention-locked storage. Legacy chains require separate review. The optional `--prune` mode deletes eligible data and is not part of startup. Do not schedule it until archival, retention and recovery procedures have been approved.

## Local container smoke test

Run `docker compose up --build -d` for an empty loopback-only fixture (PostgreSQL on 55432, MCP on 8080). The migration and login setup services finish before the listener starts. The listener uses two unprivileged logins, not the migration owner. Verify `GET /healthz` and an unauthenticated `POST /mcp` (401). This image is only the connector process; install the dashboard module and its assets separately in the host. Stop the stack with `docker compose down`.

## Reproducible checks

- `npm run lint && npm run typecheck && npm run build` checks service code. `npm test` without database settings is **unit only**.
- For the full suite, follow the disposable PostgreSQL setup in `.github/workflows/checks.yml`. The local seed role has exceptional fixture privileges; never use it for a service. Set identical `TEST_DATABASE_URL` and `DATABASE_URL` on localhost with a database named `kairos_mcp_test` or prefixed `mcp_spec_`, unset both role URLs, and supply a test-only pepper. CI fails without the database.
- `npm test` exercises the real database roles, three overlapping firms, registered tools, HTTP SDK client, dashboard permissions, audit outcomes, recovery, undo, and 100,000 interleaved pooled transactions. The acceptance suite records handler query counts and runs JSON EXPLAIN for captured paths against enlarged source tables. This covers fixture paths, not every optional filter or live query distribution. Injected rollback and foreign-row cases intentionally emit error logs.
- `npm run test:load` uses 50 synthetic firms with three keys each, 3,000 HTTP calls, and an 80/15/5 standard-read/heavy-read/action mix. `npm run test:soak` runs a separate 24-hour workload. Neither measures production dashboard latency.
- `npx tsx tests/preview.ts` binds a local-only fixture to loopback on port 4177. Its dummy session and non-executing handlers are for preview only. Discard the fixture database after use.

## Release gates still outside this build

Connect the authoritative host data and service functions, wire the staff and operations routes and workers, verify notifications and recovery, and validate every enabled proposal with a human in an isolated pilot. Confirm the production-copy query inventory, baseline dashboard impact, full soak, independent security and privacy review, and protected audit-head storage before release. Start with read-only access. A mock handler call does not demonstrate an actual account or reward change.
