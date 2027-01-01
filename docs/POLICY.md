# Writing a mandate

## 1. Start with one action

Send this body to `POST /v1/mandates` with a scoped owner key and a fresh idempotency key. The principal is the person delegating the action. The host must bind the authenticated agent to its assigned mandate ID.

```json
{
  "principalId": "owner",
  "agentId": "reports",
  "purpose": "Read the weekly report",
  "resources": ["report:weekly"],
  "allowedActions": ["report.read"],
  "deniedActions": ["report.delete"],
  "maxUses": 3
}
```

An exact match is case-sensitive. Only `*` is a wildcard. It can cross separators, so prefer exact names. For a GitHub branch, bind the owner, repository, complete ref and commit SHA. Never authorize a repository prefix and let a model choose another target after review.

## 2. Narrow access

Add `validFrom` and `validUntil` as ISO timestamps with explicit offsets. The start is inclusive and the end is exclusive. Each new `ALLOW` consumes one use, even if execution later fails. A replay of that authorization spends no extra use. HTTP request limits protect capacity and have no effect on the mandate's use counter.

Add the following field to restrict the report. All conditions must hold.

```json
{
  "constraints": {
    "equals": {"region": "west", "redacted": true},
    "max": {"rows": 100}
  }
}
```

In the trusted host, compute the actual attributes from the operation and submit them as `context` to `POST /v1/authorize`.

```json
{
  "mandateId": "mnd_replace_me",
  "agentId": "reports",
  "resource": "report:weekly",
  "action": "report.read",
  "context": {"region": "west", "redacted": true, "rows": 25}
}
```

A missing field, a number sent as text or 101 rows fails. The host must validate the business domain, including nonnegative counts, units and ranges. Never trust agent assertions about redaction or destination. Freeze the exact tool inputs and use the same values at execution. Keep secrets and personal data out of context. Store a digest of sensitive inputs when needed.

The operators accept 1–16 named top-level attributes each. Equality supports strings, booleans and safe integers. An inclusive maximum accepts safe integers. There is no expression evaluation or coercion. Unknown operators are rejected on create. Review legacy nonempty constraints before upgrading. Unsupported rules deny access, including new reservations against earlier decisions.

## 3. Require review

Add `"approvalRequiredActions": ["report.read"]` to the mandate before creation. A matching action must also appear in the allow list. On `REQUIRE_APPROVAL`, submit the same context, mandate, agent, action and resource to `POST /v1/approvals` with an assignment, summary and deadline. After approval, resubmit those fields with the approval ID and a new idempotency key. Changing attributes requires a fresh review. See [multi-party review](QUORUM.md) for two-person and unanimous policies.

## Evaluation and withdrawal

Mandate evaluates the supplied mandate ID only. It checks status, agent, time, remaining uses and resource, then explicit denial, allow list, constraints and required approval. A deny within one mandate defeats an overlapping allow there. No other mandate is searched or merged. A second independent mandate can separately permit the action. The host must prevent callers from selecting broader authority.

Revocation blocks new decisions and reservations. It cannot undo a completed side effect or recall an issued reservation. Stop outstanding work at the host, cancel unused reservations, and reconcile uncertain outcomes before retrying. An unused approval alone never grants execution.

## Upgrade and privacy

Migration 018 binds the reviewed context to approval consumption. Existing approvals have empty context. Issue a new request to cover additional attributes. Omitted context means an empty object. Object key order is immaterial, array order matters and numbers must be safe integers. The limit is 8 KiB of canonical JSON and eight nested containers including the root. Approvers and approval readers can inspect these values. Reject or redact sensitive input before submission.

In the Node.js router, the trusted tool factory returns `{ action, resource, context, execute }`. Compute context from immutable inputs in this factory. The router checks the response against the submitted attributes before reserving the decision.
