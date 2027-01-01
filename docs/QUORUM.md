# Multi-party approval

A report export can require two reviewers from a team of three. The principal sets that rule when creating the mandate. The agent cannot choose a smaller electorate or lower the threshold on an approval request.

## Set the policy

Create three identities with active credential bindings and add them to a group. Use the IDs returned by the API in this example for `POST /v1/mandates`.

```json
{
  "principalId": "owner",
  "agentId": "agent_reports",
  "purpose": "Release reviewed weekly totals",
  "resources": ["report:weekly"],
  "allowedActions": ["report.export"],
  "approvalRequiredActions": ["report.export"],
  "approvalPolicy": {
    "groupId": "apg_finance",
    "approverIds": ["apv_alice", "apv_bob", "apv_carol"],
    "requiredApprovals": 2
  }
}
```

The same policy applies to all actions in `approvalRequiredActions`. The roster contains 1–16 distinct approver IDs. Set `requiredApprovals` to 1 for any one member or to the number of IDs for unanimity. Omitting the policy preserves the existing single-decision behavior.

## Request and vote

1. Call `POST /v1/authorize`. For `REQUIRE_APPROVAL`, create a request with `POST /v1/approvals`. Supply the mandate ID, matching agent, action, resource, summary, a future `expiresAt`, and `"assignment": {"type":"GROUP","id":"apg_finance"}`. The active group roster must match the policy exactly. Use real IDs.
2. Each eligible reviewer calls `POST /v1/approvals/{id}/decide` with a separate credential and idempotency key. Send `{"decision":"APPROVED"}` or `{"decision":"REJECTED"}`. A reviewer may include a [reason and evidence](./APPROVAL_EVIDENCE.md).
3. Inspect the response status. HTTP 200 means the vote was recorded or replayed. Only `APPROVED` lets the caller request authorization again. Use `GET /v1/approvals/{id}` to read current state with approval-read authority.
4. Resubmit the same action with `approvalId` and a fresh key before expiry. Wait for `ALLOW` and reserve that decision once before executing the tool.

| Votes in commit order | Status | Next step |
|---|---|---|
| Alice approves | PENDING, 1 of 2 | Bob or Carol can vote |
| Alice retries the same request and key | PENDING, 1 of 2 | Original response, no new vote |
| Bob approves | APPROVED, 2 of 2 | Recheck policy before expiry |
| Bob rejects instead | REJECTED, 1 of 2 | Stop. Carol cannot override the rejection |

## Authority and failure behavior

- A rejection while pending is a veto. Once terminal, the decision cannot be changed by a late vote. Cancellation and the final vote serialize on the same approval. PostgreSQL checks the deadline again at commit.
- An identity with two keys gets one vote. An already used credential cannot vote again after rebinding. A different key for a second vote returns `409 APPROVAL_ALREADY_VOTED`. The default actionable inbox excludes votes already cast. Pending items show `approvalsReceived` and `requiredApprovals`.
- A group change cannot add a voter to a pending request. An identity must be active and bound when voting. Valid committed votes remain historical evidence even if the identity is later disabled. Cancel pending requests or revoke the mandate to withdraw authority. Set a new roster by issuing a new mandate. Reassignment of a fixed electorate returns `409 APPROVAL_POLICY_MISMATCH`.
- Distinct platform identities only represent distinct people when provisioning enforces that relationship. Separate identity administration from reviewer credentials in deployment.
- Each partial approval emits `approval.vote_recorded`. The deciding vote emits `approval.decided`. Both persist with their audit record and outbox message in one transaction. The terminal reason and evidence refer to the deciding vote. The HTTP projection omits the raw ballot history. Restrict database, replay record and audit access accordingly.
- Review scope covers the mandate, agent, action and resource. The approval does not bind arbitrary external tool arguments. Use an immutable resource identifier when content changes require a new review.

## Deployment

Apply migration `018_approval_context` before starting the updated API. Drain older writers before enabling policies. Older clients must understand a successful decision response can still be pending. The down migration refuses to discard a policy. Use a forward correction once a protected mandate exists.

Migration 016 introduced the policy. Migration 018 binds the exact reviewed [context](POLICY.md) to the action. Show reviewers the context as well as the summary. Send identical attributes when requesting authorization again. A different request cannot consume the votes.
