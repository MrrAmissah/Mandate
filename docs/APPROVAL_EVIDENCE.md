# Approval decision evidence

Approval evidence is part of the canonical approval decision, not a mutable note system.

A decision may carry:

- one optional human decision comment (`decisionReason`), bounded to 2,000 Unicode characters;
- up to eight external evidence references (`decisionEvidence`);
- server-derived approver identity, credential provenance, assignment identity, decision status, and decision time.

All of those facts commit in the same approval transaction and are copied into immutable `approval.decided` audit evidence.

## Evidence-reference contract

Each reference contains:

| Field | Rule |
|---|---|
| `type` | `DOCUMENT`, `TICKET`, `CHANGE`, `POLICY`, or `OTHER` |
| `url` | absolute HTTPS URL, maximum 2,048 characters |
| `label` | optional human-safe label, maximum 200 Unicode characters |
| `sha256` | optional `sha256:<64 lowercase hex>` digest |

The API limits the normalized collection to eight references and 15 KiB of compact metadata. PostgreSQL independently retains a 16 KiB serialized `jsonb` ceiling so canonical database formatting cannot turn a boundary-valid API request into an oversized stored value.

URLs must not contain:

- embedded username/password credentials;
- a query string;
- a fragment.

This deliberately rejects presigned URLs, bearer tokens, session identifiers, and other common secret-bearing link forms.

Mandate **never dereferences an evidence URL**. It stores only the normalized reference metadata supplied with the decision. The optional SHA-256 digest lets a caller bind the decision to externally retained content without storing that content in Mandate.

An evidence reference is not proof that the external resource exists, remains available, or is trustworthy. Those properties belong to the external evidence system and the organization's approval policy.

## Database final arbiter

Migration `015_approval_decision_evidence` adds `approvals.decision_evidence` and makes PostgreSQL the final authority for its shape and lifecycle.

New approval rows must begin as clean `PENDING` authority. A direct SQL caller cannot create an approval already marked `APPROVED`/`REJECTED`, pre-populate decision provenance, or attach evidence before the decision transition.

For a decision to commit, the existing deferred approval transition guard requires one immutable `approval.decided` audit event whose:

- decision status matches the approval row;
- approver ID matches the server-derived deciding identity;
- credential ID resolves through the exact active credential binding;
- assignment ID matches the active assignment under which the approver was eligible;
- decision comment matches `decision_reason`;
- evidence array exactly matches `decision_evidence`.

The API persists status, decision time, comment, evidence, compatibility actor, and authoritative `decided_by_approver_id` through one canonical approval-store write before the audit event is appended in the same transaction.

If any required provenance disagrees, the transaction rolls back.

## Immutability

Once `decided_at` exists, PostgreSQL prevents later changes to:

- decision time;
- compatibility `decided_by`;
- authoritative approver identity;
- decision comment;
- decision evidence.

An approved decision may later become `CONSUMED` or, if its deadline is reached first, `EXPIRED`; those transitions preserve the original decision evidence exactly.

Rejected decisions remain terminal with the same immutable provenance.

## Idempotency

The decision endpoint remains payload-bound idempotent. The request fingerprint includes the decision comment and evidence array.

Therefore:

- retrying the same idempotency key with the same decision input requires the original credential and its active binding to the original approver;
- reusing the same idempotency key with different evidence or a different comment conflicts rather than silently changing history.

## Data minimization

Do not use evidence references to smuggle provider responses, prompts, credentials, signed URLs, arbitrary tool output, or personal files into Mandate.

Prefer stable external identifiers or durable HTTPS resource locations plus an optional content digest. Sensitive content should remain in the system designed to store and authorize that content.

## Recovery

Decision comment and evidence live on the approval row, while the matching audit event remains in the append-only audit stream. Both are part of the existing recovery-critical dataset.

Current backup/restore verification requires migration `018_approval_context` and the real PostgreSQL recovery drill proves a decided approval's comment and evidence survive the same snapshot/restore boundary as approval authority, receipts, signing keys, idempotency and outbox state.

## Fixed approval thresholds

[Quorum policies](./QUORUM.md) require distinct identities and credentials. A partial approval appends one immutable vote and a matching `approval.vote_recorded` event. The response remains `PENDING`. The deciding vote uses `approval.decided`. Replaying an earlier partial vote returns its original response even if the request has since closed.
