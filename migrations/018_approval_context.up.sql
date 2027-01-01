BEGIN;

-- Legacy approvals covered the empty context only. Never infer approval from
-- another decision, an untrusted summary, or a previously logged request.
ALTER TABLE mandate.approvals
  ADD COLUMN context jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(context)='object' AND octet_length(context::text) <= 16384);

CREATE FUNCTION mandate.guard_approval_context() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.context IS DISTINCT FROM OLD.context OR
     ROW(NEW.tenant_id,NEW.environment,NEW.id,NEW.mandate_id,NEW.agent_id,NEW.action,NEW.resource,NEW.summary)
     IS DISTINCT FROM
     ROW(OLD.tenant_id,OLD.environment,OLD.id,OLD.mandate_id,OLD.agent_id,OLD.action,OLD.resource,OLD.summary) THEN
    RAISE EXCEPTION 'approval context and reviewed action are immutable';
  END IF;
  IF NEW.status='CONSUMED' AND OLD.status IS DISTINCT FROM NEW.status THEN
    IF OLD.status <> 'APPROVED' OR NOT EXISTS (
      SELECT FROM mandate.authorization_decisions d
      WHERE d.tenant_id=NEW.tenant_id AND d.environment=NEW.environment
        AND d.id=NEW.consumed_by_decision_id AND d.approval_id=NEW.id
        AND d.outcome='ALLOW' AND d.mandate_id=NEW.mandate_id
        AND d.agent_id=NEW.agent_id AND d.action=NEW.action AND d.resource=NEW.resource
        AND d.context=NEW.context
    ) THEN
      RAISE EXCEPTION 'approval consumption requires a matching decision and context';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_context_guard BEFORE UPDATE ON mandate.approvals
FOR EACH ROW EXECUTE FUNCTION mandate.guard_approval_context();

INSERT INTO mandate.schema_migrations(version) VALUES ('018_approval_context');
COMMIT;
