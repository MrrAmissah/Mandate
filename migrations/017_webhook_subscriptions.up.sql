BEGIN;
CREATE TABLE mandate.webhook_subscriptions (
  tenant_id text NOT NULL REFERENCES mandate.tenants(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  id text NOT NULL CHECK (id ~ '^whs_[a-f0-9-]{36}$'),
  endpoint_id text NOT NULL CHECK (endpoint_id ~ '^whe_[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disabled_at timestamptz,
  PRIMARY KEY (tenant_id,environment,id)
);
CREATE UNIQUE INDEX webhook_one_active
  ON mandate.webhook_subscriptions (tenant_id,environment) WHERE disabled_at IS NULL;
CREATE INDEX webhook_delivery_status
  ON mandate.outbox_messages (tenant_id,environment,aggregate_id,created_at DESC,id DESC)
  WHERE event_type='webhook.delivery_requested';

CREATE FUNCTION mandate.guard_webhook_subscription() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.disabled_at IS NOT NULL OR NEW.disabled_at IS NULL
     OR (to_jsonb(NEW)-'disabled_at') IS DISTINCT FROM (to_jsonb(OLD)-'disabled_at') THEN
    RAISE EXCEPTION 'webhook subscriptions can only be disabled once';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER webhook_subscription_guard BEFORE UPDATE OR DELETE
ON mandate.webhook_subscriptions FOR EACH ROW EXECUTE FUNCTION mandate.guard_webhook_subscription();
INSERT INTO mandate.schema_migrations(version) VALUES ('017_webhook_subscriptions');
CREATE OR REPLACE FUNCTION mandate.assign_idempotency_http_metadata()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.scope IN ('create-mandate', 'create-approval', 'issue-receipt', 'create-approver-identity', 'create-approver-group')
    OR NEW.scope LIKE 'subscribe-webhook:%'
    OR NEW.scope LIKE 'supersede-receipt:%'
    OR NEW.scope LIKE 'bind-approver-credential:%'
    OR NEW.scope LIKE 'add-approver-group-member:%' THEN
    NEW.response_status := 201;
  ELSIF NEW.scope = 'authorize'
    OR NEW.scope = 'reserve-action-attempt'
    OR NEW.scope LIKE 'disable-webhook:%'
    OR NEW.scope LIKE 'revoke-mandate:%'
    OR NEW.scope LIKE 'decide-approval:%'
    OR NEW.scope LIKE 'reassign-approval:%'
    OR NEW.scope LIKE 'cancel-approval:%'
    OR NEW.scope LIKE 'disable-approver:%'
    OR NEW.scope LIKE 'revoke-approver-binding:%'
    OR NEW.scope LIKE 'remove-approver-group-member:%'
    OR NEW.scope LIKE 'complete-action-attempt:%'
    OR NEW.scope LIKE 'cancel-action-attempt:%' THEN
    NEW.response_status := CASE
      WHEN NEW.scope = 'reserve-action-attempt' THEN 201
      ELSE 200
    END;
  ELSE
    RAISE EXCEPTION 'unknown idempotency scope %', NEW.scope
      USING ERRCODE = '22023';
  END IF;

  NEW.response_headers := jsonb_build_object(
    'content-type', 'application/json; charset=utf-8',
    'cache-control', 'no-store',
    'x-content-type-options', 'nosniff'
  );

  RETURN NEW;
END;
$$;
COMMIT;
