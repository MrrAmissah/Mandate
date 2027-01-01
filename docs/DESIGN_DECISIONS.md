# ADR 001 · Where Mandate enforces a decision

Accepted for the HTTP API and reference adapters.

A model can suggest a tool call. A trusted host owns provider credentials, binds identity to a mandate, normalizes the exact request and controls access to the tool. Operators must remove any alternate path around that host. A prompt can influence the model and an IAM role can restrict provider access. Neither records a single approved invocation by itself.

| Decision | Benefit | Cost or failure mode |
|---|---|---|
| Keep policy evaluation outside the model | Multiple runtimes can use the same rules | If Mandate is unavailable, protected work stops |
| Reserve each allowed decision once | Concurrent callers cannot both reserve it | A crash after an external write needs reconciliation |
| Store state and audit events together | Failed transactions leave no partial success record | Database permissions, time and recovery are security boundaries |
| Deliver notifications asynchronously | A receiver outage does not block approval | Receivers must deduplicate and check current API state |
| Sign the caller's evidence | Auditors can verify a record offline | A signature cannot prove the caller reported the truth |

## Review before changing the boundary

- An untrusted agent must never choose the principal, switch credentials or introduce new tool endpoints.
- A compromised reviewer key may vote once for its assigned identity. Revoke the binding and cancel outstanding requests during incident response. Treat prior votes as durable evidence.
- Reconcile the exact provider target after a timeout. A new invocation ID is a new request and can produce a second side effect.
- A stolen signing key or stale trust list invalidates assumptions about authenticity. Follow [key operations](SIGNING_KEYS.md) and independently distribute updated trust roots.
- Rehearse rollback, alerting and restore under the actual deployment identity. See the [security model](SECURITY_MODEL.md) and [operations](PRODUCTION_OPERATIONS.md).
