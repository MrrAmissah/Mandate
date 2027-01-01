BEGIN;
LOCK TABLE mandate.approvals IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM mandate.approvals WHERE context <> '{}'::jsonb) THEN
    RAISE EXCEPTION 'cannot discard reviewed approval context';
  END IF;
END $$;
DROP TRIGGER approval_context_guard ON mandate.approvals;
DROP FUNCTION mandate.guard_approval_context();
ALTER TABLE mandate.approvals DROP COLUMN context;
DELETE FROM mandate.schema_migrations WHERE version='018_approval_context';
COMMIT;
