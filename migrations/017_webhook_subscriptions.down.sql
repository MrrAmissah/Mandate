BEGIN;
LOCK TABLE mandate.webhook_subscriptions IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM mandate.webhook_subscriptions) THEN
    RAISE EXCEPTION 'cannot discard webhook history';
  END IF;
END $$;
DROP INDEX mandate.webhook_delivery_status;
DROP TABLE mandate.webhook_subscriptions;
DROP FUNCTION mandate.guard_webhook_subscription();
DELETE FROM mandate.schema_migrations WHERE version='017_webhook_subscriptions';
CREATE OR REPLACE FUNCTION mandate.assign_idempotency_http_metadata()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.scope IN ('create-mandate', 'create-approval', 'issue-receipt', 'create-approver-identity', 'create-approver-group')
    OR NEW.scope LIKE 'supersede-receipt:%'
    OR NEW.scope LIKE 'bind-approver-credential:%'
    OR NEW.scope LIKE 'add-approver-group-member:%' THEN
    NEW.response_status := 201;
  ELSIF NEW.scope = 'authorize'
    OR NEW.scope = 'reserve-action-attempt'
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
