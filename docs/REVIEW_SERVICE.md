# Certificate-authenticated reviewer inbox

This opt-in service is for a controlled pilot. It connects to PostgreSQL and can record real decisions. Use a test tenant first. The separate `npm run console` sandbox remains synthetic.

## Access model

Each browser presents a client certificate over TLS 1.3 directly to the reviewer process. The process verifies the issuing CA and matches the leaf certificate's SHA-256 fingerprint against a server-side registry. One certificate maps to one credential in one tenant and environment. Forwarded identity headers have no authority.

Provision a dedicated API credential and bind it to an active approver identity through the normal approval administration flow. Give it only `approval_inbox:read` for inspection. Add `approvals:decide` to permit votes. Other scopes, including wildcards, block access. Keep the underlying API secret out of the browser and discard it securely if unused. Possession of the API secret independently permits API access under its scopes.

## Configuration

Use a dedicated server certificate and key, a private reviewer CA and individually issued client certificates. Install each client certificate and private key only on its intended operator's managed device. Scope issuance and protect keys independently of Mandate. Compute the uppercase, colon-free fingerprint from the public certificate.

```sh
openssl x509 -in reviewer.crt -noout -fingerprint -sha256 | cut -d= -f2 | tr -d ':'
```

Mount a private JSON array as the bindings file. Replace all sample values with provisioned values.

```json
[
  {
    "fingerprint": "<64 uppercase hexadecimal characters>",
    "tenantId": "ten_example",
    "environment": "test",
    "credentialId": "key_reviewer"
  }
]
```

Supply `DATABASE_URL` privately using the restricted API database role against a migrated database. The container entrypoint also accepts `DATABASE_URL_FILE`. PostgreSQL TLS is mandatory. For a private database CA, set `NODE_EXTRA_CA_CERTS` before starting Node. No receipt signing key or API bootstrap secret is needed.

```sh
export MANDATE_REVIEW_ORIGIN=https://localhost:8790
export MANDATE_REVIEW_KEY_FILE=/run/secrets/review.key
export MANDATE_REVIEW_CERT_FILE=/run/secrets/review.crt
export MANDATE_REVIEW_CA_FILE=/run/secrets/reviewer-ca.crt
export MANDATE_REVIEW_BINDINGS_FILE=/run/secrets/reviewers.json
npm run review
```

Use the exact canonical origin without a trailing slash. The server certificate must cover its hostname. The default listener is 127.0.0.1 on port 8790. Configure `MANDATE_REVIEW_HOST` and `MANDATE_REVIEW_PORT` explicitly for a private network. In a container use `node src/review/start.js` behind TCP passthrough, preserving end-to-end client authentication. Do not publish the listener publicly.

## Operation and limits

The inbox shows up to 50 actionable assignments. The latest successful refresh issues a five-minute, single-use submission token bound to the certificate and visible assignments. Use one instance per registry for the pilot. Refresh after a restart or a stale-tab error. A client certificate remains a login credential after token expiry. Close the browser on a shared device and remove its certificate.

Votes recheck the stored credential, active tenant, scopes, reviewer binding and assignment inside the decision transaction. The browser supplies a reason. Approval only permits policy reevaluation. After a lost response inspect the approval and audit history before retrying. A request disappearing from the inbox alone does not prove how it was resolved.

Revoke a compromised credential or disable the approver immediately. Remove the fingerprint and restart all instances before replacing a certificate. Changes to mounted files require restart. No online certificate revocation lookup or interactive MFA is provided. Qualify client key custody, device access, restricted database privileges, revocation, audit retention, routing and failover before enabling consequential reviews. Reviewer credentials cannot administer tenants or run tools. Separate [control roles](ADMINISTRATION.md) use the same TLS listener.
