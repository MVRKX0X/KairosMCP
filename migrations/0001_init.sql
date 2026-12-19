-- 0001_init.sql — Kairos Partner MCP Connector, additive-only schema (spec Appendix A).
--
-- Run as a migration user. GRANTs and RLS below assume the owner runs the file.
-- The app/owner role can be different in production; the migration is written
-- so that the DBA can substitute role names (open question 3).

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Firm registry (skip in Variant D, one deployment per firm — spec 2.4).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS firms (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          text NOT NULL UNIQUE,
  display_name  text NOT NULL,
  time_zone     text NOT NULL DEFAULT 'UTC',
  status        text NOT NULL DEFAULT 'active',  -- active | suspended
  share_names   boolean NOT NULL DEFAULT false,  -- firm-level P2 switch (spec 8.3)
  allow_actions boolean NOT NULL DEFAULT false,  -- L-tier switch
  allow_proposals boolean NOT NULL DEFAULT false,-- P-tier switch
  rewards_four_eyes_threshold_minor bigint,      -- spec 5.5, NULL = off
  no_self_approval boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- API keys (spec 4.4).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS partner_api_keys (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id           text NOT NULL UNIQUE,          -- public part
  secret_hash      bytea NOT NULL,                -- HMAC-SHA-256, peppered
  firm_id          uuid NOT NULL REFERENCES firms(id),
  name             text NOT NULL,
  scopes           text[] NOT NULL,               -- tool names or group names
  status           text NOT NULL DEFAULT 'active',-- active | revoked | expired | suspended
  created_by       integer,                       -- profiles(id) in main app; kept loose here
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz,                   -- default now()+365d, max 730d
  last_used_at     timestamptz,
  last_used_ip     inet,
  ip_allowlist     cidr[],                        -- optional, empty = any
  rate_profile     text NOT NULL DEFAULT 'standard',
  revoked_at       timestamptz,
  revoked_by       integer,
  revoke_reason    text,
  rotated_from     uuid REFERENCES partner_api_keys(id),
  share_names      boolean NOT NULL DEFAULT false,
  consecutive_auth_failures integer NOT NULL DEFAULT 0,
  breaker_open_until timestamptz
);
CREATE INDEX IF NOT EXISTS partner_api_keys_firm_status ON partner_api_keys (firm_id, status);

-- ---------------------------------------------------------------------------
-- Pseudonymised, firm-scoped references (spec 8.2).
-- kind: trader | account | reward | violation | flag | alert | report |
--       proposal | task | tier
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS partner_refs (
  firm_id     uuid NOT NULL REFERENCES firms(id),
  kind        text NOT NULL,
  ref         text NOT NULL,
  internal_id bigint NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (firm_id, kind, ref),
  UNIQUE (firm_id, kind, internal_id)
);

-- ---------------------------------------------------------------------------
-- Approval queue (spec 5.2).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS partner_proposals (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_ref      text NOT NULL UNIQUE,
  firm_id           uuid NOT NULL REFERENCES firms(id),
  key_id            text NOT NULL,
  kind              text NOT NULL,            -- account_breach | account_suspend | ... | rule_change
  state             text NOT NULL DEFAULT 'pending',
  target_kind       text NOT NULL,            -- account | trader | reward | tier | flag
  target_ref        text NOT NULL,
  target_internal_id bigint NOT NULL,
  params            jsonb NOT NULL,
  rationale         text,
  evidence_refs     jsonb NOT NULL DEFAULT '[]'::jsonb,
  precondition_snapshot jsonb,
  precondition_fingerprint text,
  idempotency_key   text,
  version           integer NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  decided_by        integer,
  decided_at        timestamptz,
  decision_note     text,
  executed_at       timestamptz,
  execution_result  jsonb,
  failure_reason    text,
  four_eyes_approver integer                  -- second approver for rewards over threshold
);
CREATE INDEX IF NOT EXISTS partner_proposals_firm_state ON partner_proposals (firm_id, state);
CREATE INDEX IF NOT EXISTS partner_proposals_key ON partner_proposals (key_id, idempotency_key);
-- Natural-key guard: at most one pending proposal per (firm, kind, target) (spec 5.9).
CREATE UNIQUE INDEX IF NOT EXISTS partner_proposals_one_pending
  ON partner_proposals (firm_id, kind, target_kind, target_internal_id)
  WHERE state = 'pending';

-- ---------------------------------------------------------------------------
-- Connector audit log (spec 6.2). App role: INSERT/SELECT only.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mcp_audit_log (
  id              bigserial PRIMARY KEY,
  firm_id         uuid NOT NULL,
  key_id          text NOT NULL,
  request_id      uuid NOT NULL,
  at              timestamptz NOT NULL DEFAULT now(),
  kind            text NOT NULL,  -- tool_call | auth_failure | rate_limited | proposal_event | key_event | kill_switch
  tool            text,
  tier            text,           -- R | L | P
  outcome         text NOT NULL,  -- ok | denied | error | rate_limited | stale
  error_code      text,
  params_redacted jsonb,
  params_hash     bytea NOT NULL,
  target_refs     text[],
  row_count       integer,
  response_bytes  integer,
  field_classes   text[],
  pii_masked      integer,
  before_state    jsonb,
  after_state     jsonb,
  proposal_ref    text,
  undo_of         bigint REFERENCES mcp_audit_log(id),
  undoable        boolean NOT NULL DEFAULT false,
  ip              inet,
  user_agent      text,
  duration_ms     integer,
  prev_hash       bytea,
  row_hash        bytea NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_audit_firm_at ON mcp_audit_log (firm_id, at DESC);
CREATE INDEX IF NOT EXISTS mcp_audit_firm_tool ON mcp_audit_log (firm_id, tool, at DESC);
CREATE INDEX IF NOT EXISTS mcp_audit_proposal ON mcp_audit_log (firm_id, proposal_ref);

-- ---------------------------------------------------------------------------
-- Low-risk action tables (spec 3.4, Appendix A). Never on trader/money state.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mcp_account_tags (
  firm_id    uuid NOT NULL REFERENCES firms(id),
  account_internal_id bigint NOT NULL,
  tag        text NOT NULL CHECK (char_length(tag) BETWEEN 1 AND 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (firm_id, account_internal_id, tag)
);

CREATE TABLE IF NOT EXISTS partner_reports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_ref  text NOT NULL UNIQUE,
  firm_id     uuid NOT NULL REFERENCES firms(id),
  type        text NOT NULL,   -- weekly_ops | breach_summary | rewards_liability | conversion | cohort
  title       text,
  "window"      text NOT NULL,   -- 7d | 30d | 90d (quoted: reserved word)
  filters     jsonb,
  body        jsonb NOT NULL,
  row_counts  jsonb,
  created_by  text NOT NULL,   -- key_id
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS partner_reports_firm ON partner_reports (firm_id, created_at DESC);

CREATE TABLE IF NOT EXISTS partner_alerts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_ref   text NOT NULL UNIQUE,
  firm_id     uuid NOT NULL REFERENCES firms(id),
  kind        text NOT NULL,   -- breach | near_limit | flag | aged_reward | expiring_eval | assistant_raised
  severity    text NOT NULL,   -- info | warning | high
  title       text NOT NULL,
  body        text,
  subject_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  status      text NOT NULL DEFAULT 'open', -- open | acknowledged | dismissed
  notify_roles text[],
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS partner_alerts_firm_status ON partner_alerts (firm_id, status);

CREATE TABLE IF NOT EXISTS partner_reviews (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_ref  text NOT NULL UNIQUE,
  firm_id     uuid NOT NULL REFERENCES firms(id),
  kind        text NOT NULL,   -- breach_review | copy_trading_review
  params      jsonb NOT NULL,
  findings    jsonb NOT NULL,
  report_ref  text,
  archived_at timestamptz,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS partner_reviews_firm ON partner_reviews (firm_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Kill switches (spec 7.4): tool-level feature flags plus global state.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mcp_kill_switch (
  scope  text PRIMARY KEY,  -- 'global' | 'actions' | 'proposals' | 'tool:<name>' | 'key:<key_id>' | 'firm:<uuid>'
  "on"   boolean NOT NULL DEFAULT false,
  note   text,
  changed_at timestamptz NOT NULL DEFAULT now(),
  changed_by text
);
INSERT INTO mcp_kill_switch (scope, "on") VALUES
  ('global', false), ('actions', false), ('proposals', false)
ON CONFLICT (scope) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Shared rate-limit store (spec 7.1). Database-backed counter so the limits
-- hold across pods when Redis is unavailable (open question 4).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mcp_rate_counters (
  bucket      text NOT NULL,        -- e.g. 'read:minute:<key_id>:<window_start>'
  count       integer NOT NULL DEFAULT 0,
  window_end  timestamptz NOT NULL,
  PRIMARY KEY (bucket)
);
CREATE INDEX IF NOT EXISTS mcp_rate_counters_window_end ON mcp_rate_counters (window_end);

-- ---------------------------------------------------------------------------
-- Tenancy on the existing prop tables (Variant S, spec 2.4). Idempotent:
-- add firm_id columns only where missing. Backfill is a separate, human step.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  firm_tables text[] := ARRAY[
    'accounts', 'prop_tiers', 'prop_rule_violations', 'prop_account_orders',
    'risk_profiles', 'group_trading_flags', 'crm_notes', 'crm_tasks'
  ];
BEGIN
  FOREACH t IN ARRAY firm_tables LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format(
        'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS firm_id uuid REFERENCES firms(id)',
        t
      );
    END IF;
  END LOOP;
END $$;

-- Row level security on every firm-owned table (spec 2.5 layer 3).
DO $$
DECLARE
  t text;
   rls_tables text[] := ARRAY[
    'partner_refs', 'partner_proposals', 'mcp_audit_log', 'mcp_account_tags',
    'partner_reports', 'partner_alerts', 'partner_reviews', 'accounts',
    'prop_tiers', 'prop_rule_violations', 'prop_account_orders',
    'risk_profiles', 'group_trading_flags', 'crm_notes', 'crm_tasks'
  ];
BEGIN
  FOREACH t IN ARRAY rls_tables LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      CONTINUE;
    END IF;
    -- Connector-internal tables (firms, partner_api_keys, mcp_kill_switch,
    -- mcp_rate_counters) deliberately stay outside RLS so edge auth can
    -- bootstrap. Tenant isolation for them is enforced in code; the test
    -- suite (T1/T11) proves no tool can cross firms.
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS firm_isolation ON public.%I', t);
    EXECUTE format(
      'CREATE POLICY firm_isolation ON public.%I
        USING (firm_id = NULLIF(current_setting(''app.firm_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- DB roles (spec 2.5, 8.9). Create only if absent; grants are idempotent.
-- Passwords must be injected by the deployer before first use.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kairos_mcp_read') THEN
    CREATE ROLE kairos_mcp_read NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kairos_mcp_write') THEN
    CREATE ROLE kairos_mcp_write NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kairos_mcp_maint') THEN
    CREATE ROLE kairos_mcp_maint NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

-- Read role: SELECT only (spec 8.9.1). Table owner grants after migrations run.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('GRANT SELECT ON public.%I TO kairos_mcp_read', t);
  END LOOP;
  EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public FROM kairos_mcp_read';
END $$;

-- Write role: INSERT/UPDATE on connector tables only (spec 8.9.2).
DO $$
DECLARE
  t text;
  writable text[] := ARRAY[
    'partner_api_keys', 'partner_refs', 'partner_proposals', 'mcp_audit_log',
    'mcp_account_tags', 'partner_reports', 'partner_alerts', 'partner_reviews',
    'mcp_kill_switch', 'mcp_rate_counters', 'firms'
  ];
BEGIN
  FOREACH t IN ARRAY writable LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.%I TO kairos_mcp_write', t);
    END IF;
  END LOOP;
  -- Read access to the prop tables so reads and writes share connection logic;
  -- strictly never any write grant on them.
  EXECUTE 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO kairos_mcp_write';
  -- Sequences needed for INSERT defaults (mcp_audit_log.id is bigserial).
  EXECUTE 'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO kairos_mcp_write';
  -- mcp_audit_log immutability (spec 6.4): no UPDATE or DELETE for anyone but maint.
  EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.mcp_audit_log FROM kairos_mcp_write';
  EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON public.mcp_audit_log FROM kairos_mcp_read';
END $$;

-- Statement timeouts on the MCP roles (spec 7.2). Requires CREATEROLE or
-- superuser; skip gracefully when the migrator lacks the privilege so the
-- schema itself can be applied by the owning application role.
DO $$
BEGIN
  EXECUTE 'ALTER ROLE kairos_mcp_read SET statement_timeout = ''3s''';
  EXECUTE 'ALTER ROLE kairos_mcp_write SET statement_timeout = ''10s''';
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'skipping ALTER ROLE statement_timeout: insufficient privilege';
END $$;

COMMIT;
