# Qualifying a release

Record the commit, container digest, migration versions, role policy, environment, test outputs, operator and reviewer for each candidate. Store evidence privately. Keep real credentials, approval contents and customer actions out of issue reports.

## Reproduce locally

For a Docker-only [Mac image check](./MAC_VERIFICATION.md), run `bash scripts/verify-containers.sh`. This exercises the packaged API with PostgreSQL. Run the full suite separately.

Run `npm run verify:local` on Node 22.23.1 with PostgreSQL 16 client and server tools, OpenSSL 3, Python 3.10+, Docker and Compose v2. The gate creates a separate checkout copy and disposable cluster. With `-- --no-image` the image checks remain outstanding.

| Check | What it demonstrates |
|---|---|
| Negative and positive database TLS tests | Both the API and readiness pool reject an untrusted server and connect with the fixture CA |
| Role proof | Live-mode configuration with synthetic keys runs approval, consumption, reservation, receipt correction, notification dispatch and cleanup under restricted roles |
| Memory and TLS PostgreSQL workloads | Each sends 180 decisions to a single mandate at concurrency 12, expecting 60 of each outcome |
| Cross-instance race | Two independent pools contest one remaining use and only one authorization succeeds |
| Local webhook receiver | Actual HTTPS requests, certificate checks and signatures with isolated test routing |
| Recovery drill | A disposable restore is compared with the consistent backup manifest |

Run the [framework exercise](INTEGRATIONS.md) separately with its pinned optional dependencies. The sample uses a local MCP server, synthetic tools and no external model.

## Evidence required from the target environment

| Boundary | Acceptance evidence | Stop condition |
|---|---|---|
| Image | Build the tested tree, inspect UID 10001, scan the final image, retain its SBOM, digest and build provenance | Unreviewed image findings or a digest mismatch |
| Network | Exercise trusted TLS, denied direct access, API quotas and worker isolation through the actual ingress | An alternate path can reach a protected service |
| Tool execution | Run a reversible operation against a controlled provider account. Check denial, one approved execution, a repeated request and reconciliation after an ambiguous response | A duplicate effect, missing evidence or provider access outside the host |
| Webhooks | Confirm real DNS, restricted egress, signature verification, deduplication, retries and dead letters | An invalid signature is accepted or a duplicate changes downstream state |
| Operations | Measure sustained load, pool saturation and latency against agreed limits. Trigger paging, exercise signing-key rotation and rehearse failover | Unbounded retries, stale authority, missing alerts or unacceptable downtime |
| Recovery | Restore a scheduled backup and replay logs to a selected time. Compare measured data loss and recovery time against agreed objectives | Recovery misses either objective or loses approval and receipt history |
| Independent review | Obtain review of the deployed boundaries and close or explicitly resolve findings with the accountable owner | Unreviewed consequential permissions or unresolved critical findings |

Start with one restricted action and a short validity window. Keep a human able to stop the host and revoke access. On any stop condition, pause new executions, preserve the audit trail and reconcile outstanding reservations before resuming.

## Verify a signed evidence directory

An independent reviewer can bind the private evidence summaries to one environment, commit and immutable image. Use the offline checker as one release control. It verifies the signature, identity labels, timing, recovery limits and report hashes. The reviewer must inspect the underlying evidence, confirm who controlled each identity and verify the raw artifact digests in the private archive. The checker cannot establish those facts or deploy anything.

Keep the directory outside the checkout. Create one JSON summary for each of `image`, `ingress`, `operators`, `tools`, `webhooks`, `load`, `paging`, `rotation`, `failover`, `recovery` and `review`. Use the check name plus `.json`. Cover all boundaries in the table above. For operators, include tenant isolation, revocation and independent authentication. For paging, include incident drill timings and acknowledgment. For rotation, include verification of historical and newly signed receipts.

Each summary must carry these fields.

| Field | Required value |
|---|---|
| `check` | Exact check name |
| `target`, `commit`, `image` | Environment identifier, 40 lowercase hex digits, immutable `sha256:` followed by 64 lowercase hex digits |
| `checkedAt` | UTC time in JavaScript `toISOString()` format within seven days before review |
| `passed` | Boolean true after all acceptance conditions are met |
| `artifactDigest` | SHA-256 digest of the retained raw evidence in the same format as the image digest |

Before starting the [private monitor](PRODUCTION_OPERATIONS.md#run-the-private-monitor), set `MANDATE_RELEASE_TARGET` and `MANDATE_RELEASE_COMMIT` from the intended deployment. Pin `MANDATE_IMAGE` to the exact platform manifest using `registry/repository@sha256:…`. Recreate the monitor when the configuration changes. Confirm the values against the running workloads independently. These labels describe the configured deployment and cannot prove which binary a remote process runs.

Capture the first sample on the deployment network within five minutes before review. Use a private, fresh directory and stop if the command fails.

```bash
compose=(docker compose -f deployment/compose.production.yaml -f deployment/monitor.compose.yaml)
"${compose[@]}" exec -T monitor node scripts/monitor.js --evidence review > "$PRIVATE_EVIDENCE/monitor.json"
```

The signed review sample must include matching `target`, `commit`, `image`, phase `review`, `ok` true and no alerts. Version 1 records cannot satisfy this check. Collect new evidence and obtain a new signature when moving to version 2.

Create `index.json` with these fields. Do not sign an incomplete or failing record.

- `schema` is `mandate.release.v2`. Use the same `target`, `commit` and `image` as above.
- `operator` and `reviewer` identify different people. Use lowercase identifiers for both people and target, starting with a letter or digit, followed by up to 95 letters, digits, dots, underscores or hyphens.
- `migration` and `rolePolicy` match the deployed schema version and role configuration report. Verify these against the candidate's API health contract and database-role policy.
- `reviewedAt` is UTC in the same format, at most 24 hours old. `verdict` must equal `approved` with numeric `unresolved` equal to zero.
- `lossSeconds` and `restoreSeconds` are measured nonnegative whole seconds rounded up. They must not exceed the pre-agreed `rpoSeconds` and `rtoSeconds`.
- `evidence` maps each of the twelve names, including `monitor`, to the lowercase 64-digit SHA-256 hex hash of the exact report bytes, without a prefix. Use regular files, at most 1 MiB per report and 32 KiB for the index.

Have the reviewer produce `index.sig`, a raw detached Ed25519 signature of the exact index bytes via their approved signing process. Use a dedicated reviewer key. Keep the trusted public key and release expectations independently controlled outside the evidence bundle. Read the public key from an SPKI PEM file.

After the signature is issued, capture a separate sample directly from the trusted deployment. Use a new private path outside the signed bundle. Pass that path as the final argument. The promotion sample is an unsigned live observation. Protect its collection and transport independently. The verifier rejects samples at or before review, in the future, older than 60 seconds, from a different target or image, or with pending or active alerts. Synchronize clocks before collection.

```bash
"${compose[@]}" exec -T monitor node scripts/monitor.js --evidence promotion > "$PROMOTION_SAMPLE" &&
node scripts/qualify.js "$PRIVATE_EVIDENCE" "$TRUSTED_REVIEWER_PUBLIC_KEY" \
  "$EXPECTED_TARGET" "$EXPECTED_COMMIT" "$EXPECTED_IMAGE_DIGEST" "$EXPECTED_REVIEWER" "$PROMOTION_SAMPLE"
```

Exit zero emits `release.evidence_verified`. Any rejection exits nonzero. Block promotion on rejection or on any change to the approved target configuration. Repeat the relevant drills, collect fresh summaries and request a new review. Never reuse receipt or operator keys for release approval.
