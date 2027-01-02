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
