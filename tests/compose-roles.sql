-- Disposable Compose database only. The application never gets the owner login.
DO $$
BEGIN
  IF current_database() <> 'kairos_mcp_test' OR current_user <> 'app' THEN
    RAISE EXCEPTION 'Local Compose fixture only';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='local_reader') THEN
    CREATE ROLE local_reader LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD 'local-read';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='local_writer') THEN
    CREATE ROLE local_writer LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD 'local-write';
  END IF;
END $$;
GRANT kairos_mcp_read TO local_reader;
GRANT kairos_mcp_write TO local_writer;
