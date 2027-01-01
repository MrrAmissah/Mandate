# Approval notifications

One active subscription per tenant and environment can send signed HTTPS notifications to a deployment-approved destination. API clients cannot select arbitrary URLs or supply signing secrets. Each approval event, audit record and delivery request commit in the same database transaction. A separate worker sends the request. In-memory mode can exercise the subscription API but has no durable dispatcher.

## Configure a destination

1. Stop old API and worker processes, apply migrations through `018_approval_context` and reapply database role grants. Use the [deployment runbook](./PRODUCTION_DEPLOYMENT.md). The API requires migration 018. The approval-expiry and outbox workers require migration 017. Rollback refuses to drop subscription history.
2. Choose an HTTPS receiver under your control. Use a public DNS name, port 443 and a non-secret path. Configure network egress independently. Follow the [transport and receiver contract](./WEBHOOK_TRANSPORT.md) to provision a unique signing secret and implement signature verification and durable deduplication.
3. Set `MANDATE_WEBHOOK_URL` on the outbox worker. Compute its public ID from the repository root and set `MANDATE_WEBHOOK_ENDPOINT_ID` on the API.

```sh
node --input-type=module -e "import { endpointId } from './src/webhooks/worker.js'; console.log(endpointId(process.env.MANDATE_WEBHOOK_URL))"
```

4. Set `MANDATE_WEBHOOK_SECRET_FILE` on the worker to a read-only file with 32–128 bytes of UTF-8 secret material. One trailing line ending is removed. Use a fresh random value for each tenant, environment and destination. Use matching `MANDATE_TENANT_ID` and `MANDATE_ENVIRONMENT` on the API and worker. The worker requires an explicit tenant, an outbox lease of at least 10 seconds and the normal trusted handler module. The built-in handler reserves `webhook.delivery_requested`. Do not register it in the module. With no webhook settings, the worker leaves these deliveries queued.
5. For Compose, combine `-f deployment/compose.production.yaml -f deployment/compose.webhooks.yaml`. Set all three webhook variables for interpolation. The overlay mounts the secret only on the worker. Confirm UID 10001 can read the mounted secret. Validate with `docker compose` and both files followed by `config --quiet`.
6. Start all processes and check readiness before activating the subscription. A destination mismatch produces failed attempts. A green database readiness check alone cannot validate receiver availability.

## Manage subscriptions

All endpoints require an API key. Mutations require `webhooks:write` and a fresh `Idempotency-Key` of 1–255 characters per operation. Reuse the exact key, credential, path and body for retries. Reads require `webhooks:read`. Replaying a prior mutation returns the original response. Fetch the active subscription to learn its current state.

| Method | Path | Result |
| --- | --- | --- |
| POST | `/v1/webhook-subscriptions` | Send only `{"endpointId":"whe_…"}` using the configured ID. Returns 201 and a new `whs_` ID |
| GET | `/v1/webhook-subscriptions` | Returns `active` with the subscription or null |
| GET | `/v1/webhook-subscriptions/{id}/deliveries` | Lists up to 50 recent delivery records, newest first, including status and attempt count |
| POST | `/v1/webhook-subscriptions/{id}/disable` | Send an empty body. Returns the permanently disabled subscription |

The ID format is `whe_` followed by the lowercase SHA-256 hex digest of the normalized HTTPS URL. The API rejects a different destination or tenant with 403 and an additional active subscription with 409.

## Receive and reconcile

The signed JSON body contains only these fields. Example IDs are abbreviated.

```json
{
  "id": "aud_123",
  "type": "approval.requested",
  "approvalId": "apr_123",
  "createdAt": "2027-01-01T12:00:00.000Z",
  "subscriptionId": "whs_123",
  "tenantId": "ten_example",
  "environment": "test"
}
```

Supported events are `approval.requested`, `approval.reassigned`, `approval.vote_recorded`, `approval.decided`, `approval.cancelled` and `approval.expired`. A vote can leave a request pending. Fetch canonical state with an authorized credential. Never execute an action based on a notification. Delivery can be delayed, duplicated or out of order.

Use the audit ID in `X-Mandate-Id` and the body to deduplicate across attempts and operator replays. The outbox message ID identifies a particular delivery record. Failed sends follow the [outbox retry and dead-letter policy](./OUTBOX.md). Disabling blocks future sends at the next subscription check. Requests already past that check may finish. Pending deliveries for a disabled subscription fail closed and eventually dead-letter. Re-enabling creates a distinct subscription and never reroutes earlier messages.

Before changing a URL, drain pending work, disable the old subscription, change the deployment settings, then enable a new subscription. Reconcile missed events during the gap. For key rotation, first have the receiver accept both keys, roll the worker, then retire the old key after in-flight sends and the replay window have elapsed.
