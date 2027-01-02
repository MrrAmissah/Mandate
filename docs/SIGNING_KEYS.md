# Receipt signing-key lifecycle

The API signs receipts with Ed25519. PostgreSQL stores public keys, fingerprints and lifecycle evidence. A tenant and environment can have at most one active key. Historical receipts remain verifiable after ordinary retirement. Revocation removes the compromised key from discovery and normal verification.

PostgreSQL startup registers the first key in an empty registry. Subsequent starts must match the active ID and public material. Changing a deployment secret alone no longer rotates the registry. Upgrade every old replica to this behavior before the first controlled rotation.

## Prepare

1. Generate a fresh Ed25519 pair in the approved secret-management system. Mount the versioned PKCS#8 private PEM and SPKI public PEM read-only for the rotation job. The job checks the pair locally. It requires exportable secret files and has no remote KMS signing adapter.
2. Select a new key ID. Neither key IDs nor key material can be recycled within a tenant and environment.
3. Use a restricted, attributable PostgreSQL login and supply its `DATABASE_URL` privately. Use TLS with server identity verification for remote connections. The job needs schema usage, tenant reads, signing key reads/inserts/updates, audit sequence reads/inserts/updates, audit event inserts, read access to the returned audit sequence column and outbox inserts. Prove the login grants against staging first. Do not use a database owner. The default outbox operator login lacks signing-key privileges.
4. Rehearse the transition with a test tenant. Confirm the external verifier has an independently trusted public-key source and the outbox handler can process `signing_key.rotated`. Schedule a receipt issuance pause and drain signing requests before applying the change.

### Restricted login

Grant database connection access separately. Using an administrator session on the intended migrated database, apply the [tested grant file](../deployment/rotation-grants.sql) to an existing dedicated login. Use individual login names for attribution.

```sh
psql -X -v ON_ERROR_STOP=1 -v rotation_role=rotation_drill -f deployment/rotation-grants.sql
```

The audit writer uses `INSERT ... RETURNING sequence`. Granting only `INSERT` lets preview pass but rolls back application. The column grant leaves event data unreadable to a fresh restricted login. Check existing and inherited privileges separately. These grants span the database, so restrict this login to trusted key custodians.

## Preview and apply

Set an opaque non-secret change ticket. The previous key action defaults to `RETIRE`. For an incident where the previous key must become untrusted, explicitly choose `REVOKE` before preview and follow the compromise procedure below.

```sh
export MANDATE_TENANT_ID=ten_example
export MANDATE_ENVIRONMENT=test
export MANDATE_NEXT_KEY_ID=key_release_002
export MANDATE_NEXT_PUBLIC_KEY_FILE=/run/secrets/next-public.pem
export MANDATE_NEXT_PRIVATE_KEY_FILE=/run/secrets/next-private.pem
export MANDATE_ROTATION_TICKET=CHG-503
export MANDATE_PREVIOUS_KEY_ACTION=RETIRE
node scripts/rotate-signing-key.js
```

The preview makes no changes. Independently compare both SHA-256 SPKI fingerprints, both key IDs, tenant, environment, database login, disposition and ticket with the approved change. Verify the target database separately. The confirmation binds the preview values and cannot establish independent approval. Keep approval evidence outside the job.

```sh
node scripts/rotate-signing-key.js --apply '<reviewed confirmation digest>'
```

The job locks the active key and rechecks the plan inside a serializable transaction. The previous key transition, replacement activation, operator audit event and outbox entry commit together. Receipt issuance holds a shared lock on the signer until commit. Concurrent plans against the same old key cannot both win. If the result is ambiguous, inspect the registry and audit event by ticket before proceeding. A stale confirmation cannot rotate the key again.

## Cutover and recovery

1. Deploy the new secret version as `MANDATE_PRIVATE_KEY_PEM_FILE` and `MANDATE_PUBLIC_KEY_PEM_FILE` via the container entrypoint with the new `MANDATE_KEY_ID`. Stale instances reject new receipts with `SIGNING_KEY_NOT_ACTIVE`. Readiness alone does not prove the signer matches.
2. Verify a fresh signed receipt, check the audit event ID and outbox processing, and independently verify an earlier receipt. Keep retired public keys for at least the maximum receipt retention period. Remove old private keys from replicas before resuming traffic.
3. Roll back software with the current key or rotate forward using fresh material. Missing halves, mismatched keys, retired IDs and revoked IDs fail startup. An existing registry without any active key requires a separately reviewed recovery procedure.
4. On compromise isolate affected hosts and stop issuance. Apply a reviewed replacement with `REVOKE`. Update offline trust bundles and investigate all affected receipts. Previously distributed verifier bundles cannot observe revocation by themselves. Ordinary verification and automatic supersession of revoked signatures must fail.

Keep private keys out of PostgreSQL, logs, tickets, command arguments, audit events and API responses. Qualify actual secret custody, custodian separation and rotation under deployed load before relying on this path.
