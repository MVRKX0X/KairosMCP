BEGIN;
-- Platform operations is a separate trust boundary from partner staff.
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='kairos_mcp_ops') THEN
  CREATE ROLE kairos_mcp_ops NOLOGIN NOSUPERUSER NOBYPASSRLS;
 END IF;
END $$;
REVOKE INSERT,UPDATE ON mcp_kill_switch FROM kairos_mcp_staff;
GRANT SELECT,INSERT,UPDATE ON mcp_kill_switch TO kairos_mcp_ops;
GRANT SELECT(id) ON firms TO kairos_mcp_ops;
GRANT SELECT(key_id,firm_id) ON partner_api_keys TO kairos_mcp_ops;
GRANT SELECT,INSERT ON mcp_audit_log TO kairos_mcp_ops;
GRANT SELECT ON mcp_audit_retired TO kairos_mcp_ops;
GRANT USAGE ON SEQUENCE mcp_audit_log_id_seq TO kairos_mcp_ops;
CREATE INDEX mcp_rewards_by_time ON mcp_source.prop_reward_requests(firm_id,requested_at DESC);
CREATE INDEX mcp_risk_latest ON mcp_source.risk_profiles(firm_id,user_id,computed_at DESC);
COMMIT;
