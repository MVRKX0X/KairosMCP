BEGIN;
CREATE TABLE mcp_source.account_events(firm_id uuid NOT NULL,account_id bigint NOT NULL,at timestamptz NOT NULL,
 kind text NOT NULL,description text, FOREIGN KEY(firm_id,account_id) REFERENCES mcp_source.accounts);
CREATE INDEX ON mcp_source.account_events(firm_id,account_id,at DESC);
ALTER TABLE mcp_source.account_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_source.account_events FORCE ROW LEVEL SECURITY;
CREATE POLICY firm_isolation ON mcp_source.account_events USING(firm_id=nullif(current_setting('app.firm_id',true),'')::uuid);
GRANT SELECT ON mcp_source.account_events TO kairos_mcp_read,kairos_mcp_write,kairos_mcp_staff;
ALTER TABLE mcp_source.accounts ADD COLUMN consistency_status text;
ALTER TABLE mcp_source.prop_reward_requests ADD COLUMN paid_at timestamptz,ADD COLUMN auto_approved boolean,ADD COLUMN ceiling_minor bigint;
COMMIT;
