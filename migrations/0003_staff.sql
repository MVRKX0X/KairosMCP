BEGIN;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='kairos_mcp_staff') THEN
  CREATE ROLE kairos_mcp_staff NOLOGIN NOSUPERUSER NOBYPASSRLS;
 END IF;
END $$;
-- Only the signed-in host app can decide. Do not grant this role to MCP logins.
GRANT USAGE ON SCHEMA mcp_source TO kairos_mcp_staff;
GRANT SELECT ON ALL TABLES IN SCHEMA mcp_source TO kairos_mcp_staff;
GRANT SELECT,UPDATE ON partner_proposals,firms,mcp_outbox TO kairos_mcp_staff;
GRANT INSERT ON mcp_outbox TO kairos_mcp_staff;
GRANT SELECT,INSERT,UPDATE ON partner_api_keys,mcp_kill_switch TO kairos_mcp_staff;
GRANT SELECT ON partner_refs,partner_alerts,partner_reports,partner_reviews TO kairos_mcp_staff;
GRANT SELECT,INSERT ON mcp_audit_log TO kairos_mcp_staff;
GRANT USAGE ON SEQUENCE mcp_audit_log_id_seq TO kairos_mcp_staff;
REVOKE UPDATE ON partner_refs FROM kairos_mcp_write;
REVOKE INSERT,UPDATE ON firms,mcp_kill_switch FROM kairos_mcp_write;
REVOKE UPDATE ON partner_proposals FROM kairos_mcp_write;
GRANT UPDATE(state,version) ON partner_proposals TO kairos_mcp_write;
CREATE POLICY connector_pending_only ON partner_proposals AS RESTRICTIVE FOR INSERT TO kairos_mcp_write
 WITH CHECK(state='pending' AND decided_by IS NULL AND four_eyes_approver IS NULL AND approved_digest IS NULL AND version=1);
CREATE POLICY connector_cancel_only ON partner_proposals AS RESTRICTIVE FOR UPDATE TO kairos_mcp_write
 USING(state='pending') WITH CHECK(state IN ('expired','withdrawn'));
ALTER TABLE mcp_auth_events ADD COLUMN key_id text;
GRANT SELECT ON mcp_auth_events TO kairos_mcp_write;
CREATE INDEX ON mcp_auth_events(key_id,at);
ALTER TABLE firms ADD COLUMN sandbox boolean NOT NULL DEFAULT false;
ALTER TABLE partner_api_keys ADD COLUMN reminder_at timestamptz;
ALTER TABLE partner_alerts ADD COLUMN acknowledgement text;
GRANT SELECT ON mcp_replays TO kairos_mcp_maint;
GRANT DELETE ON mcp_replays TO kairos_mcp_maint;
COMMIT;
