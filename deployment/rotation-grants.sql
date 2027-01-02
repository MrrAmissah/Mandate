-- Run with psql -v ON_ERROR_STOP=1 -v rotation_role=... as the grant administrator.
-- Use a dedicated, unprivileged login with database CONNECT and no inherited roles.
BEGIN;
GRANT USAGE ON SCHEMA mandate TO :"rotation_role";
GRANT SELECT ON mandate.tenants TO :"rotation_role";
GRANT SELECT, INSERT, UPDATE ON mandate.signing_keys, mandate.audit_sequences TO :"rotation_role";
GRANT INSERT ON mandate.audit_events, mandate.outbox_messages TO :"rotation_role";
-- PostgreSQL requires read access on the column named by INSERT ... RETURNING.
GRANT SELECT (sequence) ON mandate.audit_events TO :"rotation_role";
COMMIT;
