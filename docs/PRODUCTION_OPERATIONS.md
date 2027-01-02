# Production supervision and operations contract

This document defines Mandate's deployment-neutral supervision baseline for the API, action-attempt expiry worker, approval-expiry worker, outbox worker, one-shot maintenance commands, and PostgreSQL recovery operations. It describes what the repository can enforce or test without choosing a cloud provider.

It is **not** a high-availability claim, an infrastructure sizing study, or a substitute for a provider-specific firewall, load balancer, backup service, paging system, or disaster-recovery plan.

## 1. Supervision boundary

The reference topology in `deployment/compose.production.yaml` separates process authority and process lifetime:

| Process | Lifetime | Restart posture | Failure meaning |
|---|---|---|---|
| API | long-running | `unless-stopped` | stop routing while readiness fails; restart only when the process itself exits or liveness supervision determines it is wedged |
| action-attempt expiry | long-running | `unless-stopped` | reservation materialization is delayed; PostgreSQL time still prevents an overdue reservation from becoming valid |
| approval expiry | long-running | `unless-stopped` | durable approval expiry is delayed; PostgreSQL transition guards still prevent post-deadline decision/cancel/reassign/consume commits |
| outbox | long-running | `unless-stopped` | event delivery is delayed; leased work is recovered after lease expiry |
| migration | one-shot | never auto-restart | operator must inspect and deliberately rerun |
| database-role configuration | one-shot | never auto-restart | runtime roles may intentionally remain quiesced; operator must correct and deliberately rerun |
| idempotency cleanup | one-shot | scheduler/operator controlled | retained rows remain longer; replay safety is not shortened |
| dead-letter inspection/replay | one-shot | operator controlled | no automatic replay is permitted |
| backup/restore drill | one-shot | operator/scheduler controlled | recovery evidence is unavailable until a successful run |

A readiness failure is **not** itself permission to terminate a process. Readiness removes traffic or raises an operational signal. Liveness is the process-level restart signal. This distinction prevents a transient PostgreSQL outage from creating a restart storm while the workers are already designed to retry bounded cycles.

## 2. Shutdown contract

Long-running services receive `SIGTERM` and have a 30-second supervisor grace period in the reference Compose topology.

The action-attempt expiry, approval-expiry and outbox executables:

1. record a safe shutdown request;
2. abort the polling loop;
3. stop advertising readiness;
4. let the active bounded cycle finish;
5. close their health listener;
6. close the PostgreSQL pool.

The API readiness path also fails closed while shutdown is in progress.

If infrastructure force-kills a worker after the grace period, durable work is not reassigned by memory state. PostgreSQL row/lease state remains the authority. Operators must investigate repeated forced shutdowns rather than reducing the grace period until the symptom disappears.

## 3. Resource and log bounds

The reference Compose contract applies the following defaults to every service unless the deployment deliberately overrides them:

| Control | Default | Purpose |
|---|---:|---|
| CPU | `1.0` CPU | stop one process from consuming an unbounded host share |
| memory | `512m` | give the supervisor an explicit memory ceiling |
| PIDs | `256` | bound process/thread fan-out |
| writable temporary storage | `64m` tmpfs | bound the only normal writable filesystem area |
| log file | `10m` | bound one JSON log segment |
| retained log files | `5` | bound local Docker log retention |
| stop grace | `30s` | permit bounded in-flight shutdown |

Overrides are deployment inputs:

```text
MANDATE_SERVICE_CPUS
MANDATE_SERVICE_MEMORY_LIMIT
MANDATE_LOG_MAX_SIZE
MANDATE_LOG_MAX_FILES
```

These values are **starting safety budgets, not measured capacity recommendations**. Load testing must establish whether a production workload needs different limits. Raising limits is not a substitute for investigating memory growth, event-loop stalls, database saturation, or retry amplification.

Mandate application and worker logs are structured JSON. Infrastructure log collectors must not add request authorization headers, secret files, database URLs, private receipt keys, raw replay idempotency keys, or handler payloads to logs. Local log rotation is a disk-safety boundary; durable log retention and SIEM shipping remain deployment responsibilities.

## 4. Network exposure

The reference topology intentionally minimizes exposed operational HTTP surfaces:

- API port `8787` is host-published to `127.0.0.1` by default.
- Action-attempt expiry port `8788`, outbox port `8789`, and approval-expiry port `8790` are only exposed to the private Compose network; they are not host-published.
- Worker `/metrics` and health routes are unauthenticated operational endpoints and must remain behind deployment network controls.
- A public deployment must place the API behind a TLS-terminating reverse proxy or load balancer with explicit request-size, connection, timeout, and trusted-proxy rules.
- Worker metrics may be scraped only from a trusted monitoring network or sidecar/agent boundary.

Changing a worker health bind to a routable interface does not make the endpoint safe for public exposure.

## 5. Health interpretation

### API

- `/health/live`: Node.js can serve the probe. It does not claim PostgreSQL is usable.
- `/health/ready`: PostgreSQL answered within the bounded readiness timeout and migration `018_approval_context` is present.
- Supervisors/load balancers route only while readiness succeeds.

### Action-attempt expiry worker

- `/health/live`: process and health listener are alive.
- `/health/ready`: at least one recent successful cycle exists, failure threshold has not been crossed, and shutdown has not started.
- `/metrics`: cached process/backlog metrics; no database query is performed per scrape.

### Approval-expiry worker

The same liveness/readiness contract applies. Backlog metrics cover both deadline-bearing `PENDING` and `APPROVED` approvals because an approved-but-unconsumed request remains expirable until consumption.

### Outbox worker

The same liveness/readiness distinction applies. A dead-letter is an operator signal but does not make the worker process itself unready; the worker may continue delivering unrelated events safely.

## 6. Reference alert baseline

The thresholds below are conservative **initial operational defaults**. They are intentionally derived from existing health/metrics semantics, not from an unmeasured throughput promise. Deployments may tighten them after load testing, but must not silently remove the corresponding failure signal.

### Availability and process health

| Signal | Initial condition | Severity | Required response |
|---|---|---|---|
| API `/health/ready` | non-200 continuously for 2 minutes | page | stop new routing if not already removed; inspect PostgreSQL, migration readiness, resource pressure and recent deploy |
| action-attempt expiry `mandate_action_attempt_expiry_ready` | `0` continuously for 2 minutes after startup | page | inspect consecutive failures, last success and database connectivity |
| approval expiry `mandate_approval_expiry_ready` | `0` continuously for 2 minutes after startup | page | inspect deadline backlog, consecutive failures, last success and database connectivity |
| outbox `mandate_outbox_ready` | `0` continuously for 2 minutes after startup | page | inspect cycle failures, last success, handler health and database connectivity |
| any long-running process | repeated supervisor restarts within 10 minutes | page | halt rollout and inspect exit reason/resource exhaustion; do not create a restart loop |

A deployment must suppress expected startup/shutdown transitions so `STARTING` and `SHUTTING_DOWN` do not page during controlled operations.

### Action-attempt expiry

Use the exact exported metrics:

```text
mandate_action_attempt_expiry_failures_total
mandate_action_attempt_expiry_limit_reached_total
mandate_action_attempt_expiry_consecutive_failures
mandate_action_attempt_expiry_backlog_due
mandate_action_attempt_expiry_oldest_overdue_seconds
mandate_action_attempt_expiry_last_success_unixtime_seconds
mandate_action_attempt_expiry_ready
```

Reference conditions:

- page when consecutive failures reach the configured readiness-failure threshold;
- warn when oldest overdue exceeds 60 seconds for 2 consecutive minutes;
- page when oldest overdue exceeds 300 seconds for 2 consecutive minutes;
- warn when the batch-limit counter continues increasing for 5 minutes while due work remains;
- page when the last successful cycle age exceeds the configured readiness stale window and does not recover within 2 minutes.

The 60/300-second overdue thresholds are starting operational objectives, not changes to authorization semantics. Even before the materializer writes `EXPIRED`, an already-expired reservation cannot become valid merely because the worker is behind.

### Approval expiry

Use the exact exported metrics:

```text
mandate_approval_expiry_cycles_total
mandate_approval_expiry_expired_total
mandate_approval_expiry_failures_total
mandate_approval_expiry_limit_reached_total
mandate_approval_expiry_consecutive_failures
mandate_approval_expiry_backlog_expiring
mandate_approval_expiry_backlog_due
mandate_approval_expiry_oldest_overdue_seconds
mandate_approval_expiry_backlog_observed_unixtime_seconds
mandate_approval_expiry_last_success_unixtime_seconds
mandate_approval_expiry_ready
```

Reference conditions:

- page when `mandate_approval_expiry_consecutive_failures` reaches the configured readiness-failure threshold;
- warn when `mandate_approval_expiry_oldest_overdue_seconds > 60` for 2 consecutive minutes;
- page when it exceeds 300 seconds for 2 consecutive minutes;
- warn when `mandate_approval_expiry_limit_reached_total` continues increasing for 5 minutes while `mandate_approval_expiry_backlog_due > 0`;
- page when last-success freshness remains stale for 2 additional minutes;
- investigate sustained growth in `mandate_approval_expiry_backlog_expiring` even when no items are yet due, because it may indicate deadline volume beyond current capacity planning.

An overdue approval is not made valid by worker delay. Database-time transition guards reject decision, cancellation, reassignment/new assignment, and approved-approval consumption after the deadline. The worker's purpose is durable convergence, audit/outbox evidence, and cleanup of active assignment state.

### Outbox

Use the exact exported metrics:

```text
mandate_outbox_failures_total
mandate_outbox_limit_reached_total
mandate_outbox_consecutive_failures
mandate_outbox_due_sample
mandate_outbox_stale_sample
mandate_outbox_dead_letter_sample
mandate_outbox_has_due
mandate_outbox_has_stale
mandate_outbox_has_dead_letter
mandate_outbox_last_success_unixtime_seconds
mandate_outbox_ready
```

Reference conditions:

- page on every increase of `mandate_outbox_dead_lettered_total`; a new dead letter always requires human investigation;
- keep an operator alert active while `mandate_outbox_has_dead_letter == 1`;
- warn when `mandate_outbox_has_stale == 1` persists for 2 minutes; page if it persists for 5 minutes;
- warn when `mandate_outbox_has_due == 1` persists for 5 minutes while readiness remains healthy;
- warn when `mandate_outbox_limit_reached_total` continues increasing for 5 minutes while due work remains;
- page when consecutive failures reach the configured readiness threshold or last-success freshness remains stale for 2 additional minutes.

The bounded outbox samples are evidence that work exists, not exact global queue counts.

## 7. Initial operational objectives

Until production load data exists, use these as engineering objectives rather than customer-facing SLOs:

- healthy outbox due work should normally clear within 5 minutes;
- a new dead letter must be acknowledged by an operator during the active operational window and must never be auto-replayed;
- overdue action-attempt materialization should normally remain below 60 seconds and should be treated as urgent beyond 5 minutes;
- overdue approval materialization should normally remain below 60 seconds and should be treated as urgent beyond 5 minutes;
- a recovery drill must prove artifact integrity and application-level continuity on a production-equivalent PostgreSQL major version before consequential use;
- a production deployment must define its own RPO/RTO, backup cadence, retention and point-in-time-recovery policy before launch.

No repository document should translate these initial objectives into contractual uptime, recovery, or delivery guarantees without measured evidence and an explicit product decision.

## 8. Dead-letter escalation and replay

A dead letter is immutable failure evidence. The worker never automatically resets or replays it.

For a live environment:

1. inspect the bounded safe projection;
2. identify and remediate the downstream or handler cause;
3. confirm the original event is still safe and necessary to deliver;
4. obtain the deployment's required human approval/change or incident reference;
5. record operator identity and a precise replay reason;
6. replay with the expected attempt count and a fresh high-entropy replay idempotency key;
7. observe the replacement until terminal delivery or a new dead letter.

The repository intentionally does **not** invent the organization's live approval policy. Until that policy is defined and enforced operationally, live dead-letter replay should be treated as prohibited.

## 9. Database incident and recovery escalation

If PostgreSQL is unavailable:

- API readiness fails closed and should stop new routing;
- workers may remain alive but become unready after their bounded failure/freshness thresholds;
- do not run migrations merely to make readiness green;
- do not change runtime services to use the migration owner;
- preserve logs and the last successful backup metadata;
- restore only into an explicitly disposable `mandate_restore_*` target during a drill.

`docs/DATABASE_RECOVERY.md` is the executable recovery procedure. Current repository recovery proof requires migration 018 and covers snapshot-consistent dump/restore, migration continuity, idempotent API replay, approval authority/deadline state, historical receipt verification, and outbox/dead-letter continuity. A production provider must still supply durable storage, backup scheduling, point-in-time recovery where required, geographic policy, and measured RPO/RTO.

## 10. Rollout and rollback

Promote one immutable image digest between environments. Before routing traffic:

1. run migrations with the migration identity;
2. require migration `018_approval_context`;
3. run database-role configuration and require success;
4. start API, action-attempt expiry, approval-expiry and outbox workers under their restricted identities;
5. require readiness on every long-running process;
6. verify metrics collection and paging paths;
7. inspect initial action-attempt, approval-expiry and outbox backlogs.

Application rollback is permitted only when the previous image is compatible with the already-applied schema. Database migrations are not automatically reversed by a container/image rollback. Never use an older image as an implicit schema downgrade. In particular, once migration 015 is applied and decision evidence may be written, do not roll the API back to code that does not understand immutable approval decision evidence. The approval-expiry worker retains its own migration-014 execution contract.

If a migration or role-policy operation fails, stop the rollout. Database-role configuration may deliberately leave runtime identities quiesced after a partial policy failure; correct the cause and rerun the role policy rather than bypassing it.

## 11. Incident evidence

For production incidents retain, outside the repository:

- immutable image digest and deployment/change identifier;
- affected environment and service identity;
- first/last observed timestamps;
- readiness reason and relevant low-cardinality metrics;
- safe structured log event IDs/error codes;
- approval-expiry request/audit IDs when deadline convergence is implicated, never arbitrary payload dumps;
- dead-letter IDs and replay-record IDs where applicable;
- backup artifact digest and restore-drill result for recovery incidents;
- operator identity and approval/change reference for any replay or maintenance action;
- rollback/forward-fix decision and final verification.

## 12. Provider-specific work that remains outside this contract

Before consequential production use, a deployment still has to supply and verify:

- TLS termination, firewall/security-group rules and trusted-proxy configuration;
- an alerting/paging backend wired to this baseline;
- durable centralized logs and retention/SIEM policy;
- production backup scheduling, encrypted durable storage, PITR where required, and measured RPO/RTO;
- HA/failover topology if the product requires it;
- external review and operational ownership for real outbox delivery handlers;
- a live dead-letter replay approval policy;
- image vulnerability scanning, SBOM/provenance and release promotion controls.

Those are deployment decisions. The Mandate core remains provider-neutral.

## HTTP admission and decision telemetry

The API process defaults to 200 requests per second with a one-second burst and 64 concurrent handlers. Configure `MANDATE_HTTP_REQUESTS_PER_SECOND` (1–100000) and `MANDATE_HTTP_MAX_ACTIVE` (1–10000). HTTP 429 has a one-second Retry-After value. Preserve the original idempotency key and body across retries. The limits cover health probes too. Monitor saturation separately so overload does not cause a restart loop.

These are process limits. Apply per-client quotas, connection limits, TLS and trusted proxy policy at ingress. Ignore caller-supplied forwarding headers. The application caps connections at 1024, headers at 16 KiB, header reception at 10 seconds and request reception at 30 seconds. Request timeouts do not cancel a transaction already executing. The memory reference server binds to loopback by default.

Forward JSON stdout events to a restricted log sink. Filter for `authorization.response` and aggregate by outcome and reason. Each `authorization.responses_total` snapshot contains process-local counters for ALLOW, DENY and REQUIRE_APPROVAL. Take reset-aware differences per instance over consecutive minutes before summing. Counts include idempotent responses. Use the audit log for distinct decisions. Do not index input context, keys or receipt bodies.

Before a rollout, exercise a denied action, a review and an allowed action. Compare their counters with the audit trail. Correlate rising denials with key changes and policy releases. Investigate growing pending backlogs against the expiry-worker metrics. Verify the alert path with a synthetic incident and record acknowledgement and restore times.

### Repeatable pre-release checks

Run `node scripts/check-local-load.js` for 180 synthetic decisions at concurrency 12 against an isolated loopback runtime. It asserts all three outcomes and reports p95 response time. This catches local regressions. Measure sustained capacity, pool contention and tail latency separately on a realistic PostgreSQL staging deployment.

The local gate also checks that npm can generate a CycloneDX inventory. To retain a release copy, run `npm sbom --sbom-format=cyclonedx --omit=dev --package-lock-only > runtime-sbom.json` outside the source tree or redirect to an artifact directory. The lockfile inventory excludes operating system packages. Scan the final container separately and retain findings, image digest and signed build provenance with the release.

## Run the private monitor

With the production Compose environment loaded and the four services running, start the overlay on the private backend network. The monitor has no ports, secrets or database credentials.

```bash
compose=(docker compose -f deployment/compose.production.yaml -f deployment/monitor.compose.yaml)
"${compose[@]}" up -d --no-deps monitor
"${compose[@]}" logs --tail 10 monitor
"${compose[@]}" exec -T monitor node scripts/monitor.js --once
```

For a [release review](RELEASE_CHECKS.md), also configure the target, full revision and digest-pinned image before starting the monitor. The `--evidence review` and `--evidence promotion` modes include those identifiers and a phase. An ordinary `--once` sample is suitable for diagnostics only.

The watcher emits one JSON `mandate.monitor` event after each sample, with a 15-second pause between samples. It checks API PostgreSQL readiness and the expected migration. It checks all three workers' readiness, successful-cycle age and bounded metrics. Each internal HTTP request has a four-second deadline and a 32 KiB response limit. The sampler rejects redirects, malformed samples and readiness timestamp skew of 30 seconds or more. It logs only fixed signal names, severity, duration, time and overall status.

Route `alerts[].severity=page` to on-call, `warn` to the operational queue and `pending` to dashboards. Deduplicate per deployment and code. Alert independently on a missing heartbeat after 60 seconds, repeated monitor restarts, or log collector failure. The watcher holds escalation timers in memory. A restart resets them. The one-shot invocation exits nonzero even for pending signals and can capture a conservative rollout snapshot. A continuously busy outbox can keep a due signal active. Investigate it before promotion.

The watcher implements the readiness, expiry age, dead-letter, stale lease and due-work signals above. A worker success older than 120 seconds also counts as unready. The service readiness checks still enforce their own thresholds. Collect raw worker counters separately for batch saturation and historical trends. An outbox dead letter can persist as historical evidence after recovery. Keep that alert visible and investigate the record. Never erase it to pass a release check.

### Incident drill

1. In isolated staging, stop the approval-expiry worker. Verify that its readiness and metrics alarms progress from pending to page after two minutes. Confirm receipt and acknowledgment through the actual on-call route. A local log alone cannot demonstrate paging.
2. Stop new tool invocations at the host. Preserve the last healthy digest, deployment identifier and timestamps. Keep database-time deadlines in force. Avoid reissuing reservations with unknown external results.
3. Restart only the affected service after correcting the fault. Verify that queued expirations converge, snapshots recover and the on-call incident clears. Compare provider operation IDs against the audit trail before releasing the execution hold.
4. Record time to detection, acknowledgment, recovery and reconciliation. Repeat for loss of monitoring itself. Escalate any missed signal, duplicate action or unexplained gap to the incident owner and keep promotion blocked.

This overlay observes only the reference API and worker network. Monitor actual ingress, each replica, identity services, administrative endpoints and the reviewer certificate flow independently. Test operation from both allowed and denied networks.
