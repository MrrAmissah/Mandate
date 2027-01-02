# Tenant administration and emergency suspension

Use the [certificate service](REVIEW_SERVICE.md) against a private PostgreSQL deployment. The sandbox has no administrative access. Start with a disposable tenant. These operations change real state and require an incident or change reference.

## Separate responsibilities

| Actor | Authority |
|---|---|
| Database operator | Create tenants, bootstrap control credentials, revoke compromised identities and resume a suspended tenant through the offline tool |
| Registry custodian | Verify personal certificate ownership, approve the roster and install the private registry |
| Administrator | Enroll or revoke only preapproved readers and reviewers within the certificate's tenant and environment |
| Emergency operator | Suspend the entire tenant through a dedicated live certificate |
| Reader or reviewer | Inspect assigned requests. Only a reviewer can vote |

Use individual database logins for offline operations. Restrict the database credentials and registry to separate custodians. The application cannot establish that two different certificates belong to different humans. Validate that externally, prohibit shared accounts and use managed device keys. Use independent review for registry changes. The underlying API database role is powerful. Restrict access to the service, database and mounted files. A compromised database operator can bypass application policy.

## Provision a tenant

Supply a verified TLS database connection via a secret manager as `DATABASE_URL`. Set `NODE_EXTRA_CA_CERTS` for a private CA. Use opaque, globally fresh console IDs with at least eight characters after `key_console_`. Keep this namespace separate from API bootstrap credentials. Use a new ID when replacing access.

```sh
export MANDATE_CONFIRM_TENANT=ten_example
node scripts/console-control.js create ten_example test ten_example CHG-101 'Example team'
node scripts/console-control.js bootstrap ten_example test key_console_admin001 CHG-102 'Team owner' administrator
```

Skip creation for an existing tenant. Creation affects the tenant record shared by both environments. The second command provisions only the selected environment. Each command writes an audit event and outbox message in the same transaction. The login identity comes from PostgreSQL. No usable bearer secret is returned. Reasons are recorded in history and visible in process arguments, so use non-sensitive ticket references.

Add these entries to the mounted bindings array, replacing the placeholders with distinct, verified fingerprints as described in the reviewer guide.

```json
[
  {"tenantId":"ten_example","environment":"test","credentialId":"key_console_admin001","name":"Team owner","role":"administrator","fingerprint":"<administrator certificate fingerprint>"},
  {"tenantId":"ten_example","environment":"test","credentialId":"key_console_review01","name":"Team reviewer","role":"reviewer","fingerprint":"<reviewer certificate fingerprint>"}
]
```

Restart all instances. Visit `/admin` with the administrator certificate. Check the tenant, environment, name and role before selecting **Enroll operator**. Supply the exact target ID and reason. Enrollment creates the credential and its approver identity together. Use the returned approver ID for future assignments. The `reader` role has no voting scope. Existing reviewer entries without an explicit role use the legacy reviewer inbox only. Never change a person's permissions by editing an existing binding in place.

A two-minute single-use token protects each change. Only the latest refresh on one instance is active. The database validates access again on submission. If a request times out, inspect the recorded change before retrying. Offboarding revokes the credential and disables the associated identity, including access via other bindings to that identity. Use dedicated identities. Remove the certificate from the registry after revocation. Retain historical records.

## Emergency drill

Issue the emergency certificate to a separate custodian. Use a disposable tenant for rehearsal. This role always uses the live environment because suspension affects **both test and live**.

```sh
node scripts/console-control.js bootstrap ten_example live key_console_stop0001 CHG-103 'Incident lead' emergency
```

Register this certificate with role `emergency` and matching identifiers. Restart and open `/admin` using that certificate. Confirm the tenant ID, choose **Suspend tenant**, supply the incident reference and confirm the exact tenant ID. Preserve the returned audit event ID.

Suspension blocks new PostgreSQL-authenticated requests. Stop tool hosts and affected workers separately. Existing attempts, in-flight actions and externally held permissions can survive suspension. Reconcile provider effects, investigate credentials, and preserve evidence. Verify denied access through the real ingress. To revoke a compromised console credential, including an administrator, use the offline path even while suspended.

```sh
node scripts/console-control.js offboard ten_example test key_console_admin001 INC-104
```

Before resuming, obtain independent incident sign-off, remove compromised keys, restart affected processes to invalidate outstanding browser tokens and inspect the latest `console.suspend` event under the live tenant. A separate database operator supplies its ID. Stale IDs and closed tenants are rejected.

```sh
node scripts/console-control.js resume ten_example live aud_REPLACE_WITH_EVENT_ID INC-104
```

Verify that revoked access stays denied and restart only reconciled work. Retain the suspension and recovery evidence with the [release checks](RELEASE_CHECKS.md).
