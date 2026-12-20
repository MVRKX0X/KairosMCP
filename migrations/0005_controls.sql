BEGIN;
-- The connector may authenticate and pause a key, never mint, rebind,
-- reactivate, or grant new permissions. Provisioning uses the staff role.
REVOKE INSERT,UPDATE ON partner_api_keys FROM kairos_mcp_write;
GRANT UPDATE(last_used_at,last_used_ip,consecutive_auth_failures,breaker_open_until,status) ON partner_api_keys TO kairos_mcp_write;
CREATE FUNCTION mcp_guard_key_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_user='kairos_mcp_write' AND NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status='active' AND NEW.status='suspended') THEN
  RAISE EXCEPTION 'invalid status transition' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_key_status BEFORE UPDATE OF status ON partner_api_keys FOR EACH ROW EXECUTE FUNCTION mcp_guard_key_status();
CREATE INDEX mcp_key_history ON mcp_audit_log(firm_id,key_id,at DESC);
CREATE INDEX mcp_pending_delivery ON mcp_outbox(firm_id,created_at) WHERE delivered_at IS NULL;
CREATE INDEX mcp_account_tier ON mcp_source.accounts(firm_id,tier_id);
CREATE INDEX mcp_account_trades ON mcp_source.trades(firm_id,account_id,opened_at DESC);
CREATE INDEX mcp_orders_account ON mcp_source.prop_account_orders(firm_id,account_id,order_type,status);
CREATE INDEX mcp_rewards_account ON mcp_source.prop_reward_requests(firm_id,account_id);
CREATE INDEX mcp_violation_account ON mcp_source.prop_rule_violations(firm_id,account_id,created_at);
ALTER TABLE mcp_source.trades ADD COLUMN size numeric;
ALTER TABLE partner_alerts ADD COLUMN source_token text;
CREATE UNIQUE INDEX mcp_source_alert ON partner_alerts(firm_id,source_token);
GRANT SELECT,DELETE ON mcp_rate_counters TO kairos_mcp_maint;
GRANT SELECT ON firms TO kairos_mcp_maint;
CREATE TABLE mcp_audit_retired(firm_id uuid NOT NULL,id bigint NOT NULL,prev_hash bytea,row_hash bytea NOT NULL,
 PRIMARY KEY(firm_id,id));
ALTER TABLE mcp_audit_retired ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_audit_retired FORCE ROW LEVEL SECURITY;
CREATE POLICY firm_isolation ON mcp_audit_retired USING(firm_id=nullif(current_setting('app.firm_id',true),'')::uuid);
GRANT SELECT ON mcp_audit_retired TO kairos_mcp_read,kairos_mcp_write,kairos_mcp_staff;
GRANT SELECT,INSERT ON mcp_audit_retired TO kairos_mcp_maint;
COMMIT;
