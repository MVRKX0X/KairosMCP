BEGIN;
-- Only explicitly attributed, minimised business data belongs here. The
-- source owner supplies these rows, never the connector or a tool caller.
CREATE SCHEMA IF NOT EXISTS mcp_source;
CREATE TABLE mcp_source.profiles(firm_id uuid NOT NULL REFERENCES firms, id bigint NOT NULL,
  display_name text, username text, PRIMARY KEY(firm_id,id));
CREATE TABLE mcp_source.prop_tiers(firm_id uuid NOT NULL REFERENCES firms,id bigint NOT NULL,
  label text NOT NULL, starting_balance_minor bigint, currency text NOT NULL, soft_daily_drawdown_minor bigint,
  hard_loss_limit_minor bigint, min_seconds_between_trades int, hedging_allowed boolean, news_lockout_minutes int,
  purchase_price_minor bigint,reset_price_minor bigint,active boolean NOT NULL,profit_target_minor bigint,
  PRIMARY KEY(firm_id,id));
CREATE TABLE mcp_source.accounts(firm_id uuid NOT NULL REFERENCES firms,id bigint NOT NULL,
  user_id bigint NOT NULL,tier_id bigint, evaluation_phase text, status text NOT NULL,
  balance_minor bigint,equity_minor bigint,daily_start_balance_minor bigint,pnl_minor bigint,
  provider text,locked boolean NOT NULL,lock_reason text,created_at timestamptz,updated_at timestamptz,
  last_trade_at timestamptz,evaluation_expires_at timestamptz,passed_at timestamptz, target_reached_at timestamptz,
  PRIMARY KEY(firm_id,id),FOREIGN KEY(firm_id,user_id) REFERENCES mcp_source.profiles,
  FOREIGN KEY(firm_id,tier_id) REFERENCES mcp_source.prop_tiers);
CREATE TABLE mcp_source.prop_reward_requests(firm_id uuid NOT NULL, id bigint NOT NULL,
  account_id bigint NOT NULL,user_id bigint NOT NULL, amount_minor bigint NOT NULL, fee_minor bigint,
  currency text NOT NULL,status text NOT NULL, requested_at timestamptz,reviewed_at timestamptz,
  reviewer_role text, destination_hash text NOT NULL, PRIMARY KEY(firm_id,id),
  FOREIGN KEY(firm_id,account_id) REFERENCES mcp_source.accounts,
  FOREIGN KEY(firm_id,user_id) REFERENCES mcp_source.profiles);
CREATE TABLE mcp_source.prop_rule_violations(firm_id uuid NOT NULL,id bigint NOT NULL,
  account_id bigint NOT NULL,user_id bigint NOT NULL,rule_type text,severity text,detail text,created_at timestamptz,
  PRIMARY KEY(firm_id,id),FOREIGN KEY(firm_id,account_id) REFERENCES mcp_source.accounts,
  FOREIGN KEY(firm_id,user_id) REFERENCES mcp_source.profiles);
CREATE TABLE mcp_source.prop_account_orders(firm_id uuid NOT NULL,id bigint NOT NULL,user_id bigint NOT NULL,
  account_id bigint,order_type text,status text,amount_minor bigint,currency text NOT NULL,created_at timestamptz,
  PRIMARY KEY(firm_id,id),FOREIGN KEY(firm_id,user_id) REFERENCES mcp_source.profiles);
CREATE TABLE mcp_source.risk_profiles(firm_id uuid NOT NULL,user_id bigint NOT NULL,score numeric,band text,
  category text,confidence numeric,reasoning text,factors jsonb,computed_at timestamptz NOT NULL,
  PRIMARY KEY(firm_id,user_id,computed_at),FOREIGN KEY(firm_id,user_id) REFERENCES mcp_source.profiles);
CREATE TABLE mcp_source.group_trading_flags(firm_id uuid NOT NULL REFERENCES firms,id bigint NOT NULL,
  member_user_ids bigint[] NOT NULL,pattern text,status text,created_at timestamptz,reviewed_at timestamptz,
  PRIMARY KEY(firm_id,id));
CREATE TABLE mcp_source.trades(firm_id uuid NOT NULL,account_id bigint NOT NULL, symbol text,side text,
  opened_at timestamptz NOT NULL,pnl_minor bigint,FOREIGN KEY(firm_id,account_id) REFERENCES mcp_source.accounts);
CREATE TABLE mcp_source.crm_notes(firm_id uuid NOT NULL,id bigint NOT NULL,subject_user_id bigint NOT NULL,author_id int,
  body text,created_at timestamptz,PRIMARY KEY(firm_id,id),FOREIGN KEY(firm_id,subject_user_id) REFERENCES mcp_source.profiles);
CREATE TABLE mcp_source.crm_tasks(firm_id uuid NOT NULL,id bigint NOT NULL,subject_user_id bigint NOT NULL,title text,
  assignee_role text,status text,due_at timestamptz,PRIMARY KEY(firm_id,id),
  FOREIGN KEY(firm_id,subject_user_id) REFERENCES mcp_source.profiles);
CREATE TABLE mcp_source.admin_roles(firm_id uuid NOT NULL REFERENCES firms,user_id int NOT NULL,role text NOT NULL,
  PRIMARY KEY(firm_id,user_id));
CREATE TABLE mcp_source.connections(firm_id uuid NOT NULL REFERENCES firms,provider text NOT NULL,status text NOT NULL,
  last_sync_at timestamptz, PRIMARY KEY(firm_id,provider));
CREATE INDEX ON mcp_source.accounts(firm_id,user_id);
CREATE INDEX ON mcp_source.accounts(firm_id,created_at DESC);
CREATE INDEX ON mcp_source.prop_account_orders(firm_id,created_at);
CREATE INDEX ON mcp_source.prop_rule_violations(firm_id,created_at);
CREATE INDEX ON mcp_source.prop_rule_violations(firm_id,user_id);
CREATE INDEX ON mcp_source.prop_reward_requests(firm_id,status,requested_at);
CREATE INDEX ON mcp_source.trades(firm_id,opened_at);
CREATE INDEX ON mcp_source.crm_notes(firm_id,subject_user_id,created_at);
CREATE INDEX ON mcp_source.group_trading_flags(firm_id,status);
CREATE INDEX ON mcp_source.crm_tasks(firm_id,status,due_at);
ALTER TABLE partner_proposals ADD COLUMN stale_diff jsonb, ADD COLUMN decided_role text,
 ADD COLUMN claimed_at timestamptz, ADD COLUMN approved_digest text;
ALTER TABLE firms ADD COLUMN daily_digest boolean NOT NULL DEFAULT false;
ALTER TABLE partner_api_keys ADD COLUMN sandbox boolean NOT NULL DEFAULT false;
ALTER TABLE mcp_audit_log ADD COLUMN chain_version smallint NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX mcp_one_undo ON mcp_audit_log(firm_id,undo_of) WHERE undo_of IS NOT NULL;
CREATE INDEX ON mcp_audit_log(firm_id,id DESC);
CREATE INDEX ON partner_proposals(firm_id,expires_at) WHERE state='pending';
CREATE TABLE mcp_replays(firm_id uuid NOT NULL REFERENCES firms ON DELETE CASCADE,
 key_id text NOT NULL, token text NOT NULL,tool text NOT NULL,response jsonb NOT NULL,
 expires_at timestamptz NOT NULL,PRIMARY KEY(firm_id,key_id,token));
CREATE INDEX ON mcp_replays(expires_at);
CREATE TABLE mcp_outbox(firm_id uuid NOT NULL REFERENCES firms ON DELETE CASCADE,
 event text NOT NULL,ref text NOT NULL,kind text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 delivered_at timestamptz,PRIMARY KEY(firm_id,event,ref));
CREATE TABLE mcp_leases(firm_id uuid NOT NULL REFERENCES firms ON DELETE CASCADE,
 key_id text NOT NULL,lease_id uuid PRIMARY KEY,review boolean NOT NULL,expires_at timestamptz NOT NULL);
CREATE INDEX ON mcp_leases(firm_id,expires_at);
CREATE TABLE mcp_auth_events(id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),ip inet, request_id uuid NOT NULL);
-- Remove the legacy global grants, including tables unrelated to this connector.
REVOKE SELECT ON ALL TABLES IN SCHEMA public FROM kairos_mcp_read,kairos_mcp_write;
REVOKE USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public FROM kairos_mcp_write;
GRANT USAGE ON SCHEMA mcp_source TO kairos_mcp_read,kairos_mcp_write;
DO $$
DECLARE t regclass;
BEGIN
 FOR t IN SELECT oid::regclass FROM pg_class WHERE relnamespace='mcp_source'::regnamespace AND relkind='r'
 UNION ALL SELECT unnest(ARRAY['mcp_replays','mcp_leases','mcp_outbox']::regclass[])
 LOOP
   EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',t);
   EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY',t);
   EXECUTE format('CREATE POLICY firm_isolation ON %s USING (firm_id = NULLIF(current_setting(''app.firm_id'',true),'''')::uuid)',t);
 END LOOP;
END $$;
GRANT SELECT ON ALL TABLES IN SCHEMA mcp_source TO kairos_mcp_read,kairos_mcp_write;
GRANT SELECT ON partner_refs,partner_proposals,mcp_audit_log,mcp_account_tags,partner_reports,partner_alerts,partner_reviews TO kairos_mcp_read;
GRANT SELECT,INSERT,UPDATE ON partner_refs,partner_proposals,mcp_account_tags,partner_reports,partner_alerts,partner_reviews,
 mcp_replays,mcp_leases,mcp_outbox,mcp_rate_counters,partner_api_keys,firms,mcp_kill_switch TO kairos_mcp_write;
GRANT SELECT,INSERT ON mcp_audit_log TO kairos_mcp_write;
REVOKE UPDATE,DELETE,TRUNCATE ON mcp_audit_log FROM kairos_mcp_write;
GRANT INSERT ON mcp_auth_events TO kairos_mcp_write;
GRANT USAGE ON SEQUENCE mcp_audit_log_id_seq,mcp_auth_events_id_seq TO kairos_mcp_write;
GRANT DELETE ON mcp_leases,mcp_account_tags,mcp_replays,mcp_rate_counters TO kairos_mcp_write;
GRANT SELECT,DELETE ON mcp_audit_log,partner_refs,mcp_auth_events TO kairos_mcp_maint;
COMMIT;
