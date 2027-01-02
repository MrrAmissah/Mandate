# Mandate-API documentation

| Document | Purpose |
|---|---|
| [Mandate Console](./CONSOLE.md) | Try local review, revocation and receipt verification |
| [Reviewer inbox](./REVIEW_SERVICE.md) | Client certificates, operator access, review decisions and revocation |
| [Tenant administration](./ADMINISTRATION.md) | Enrollment, revocation, emergency suspension and recovery |
| [Release image](./RELEASE_IMAGE.md) | Image inventory, provenance, vulnerability scan and promotion limits |
| [Mac verification](./MAC_VERIFICATION.md) | Test the container with a disposable PostgreSQL database |
| [Release checks](./RELEASE_CHECKS.md) | Local proofs, deployment evidence and stop conditions |
| [Policy guide](./POLICY.md) | Matching, constraints, overlapping mandates and revocation |
| [Design decisions](./DESIGN_DECISIONS.md) | Enforcement and trust boundaries |
| [Tool integrations](./INTEGRATIONS.md) | SDK, MCP, GitHub sandbox and framework examples |
| [Audit receipts](./AUDITING.md) | Inspect signatures and correction chains offline |
| [Approval webhooks](./WEBHOOKS.md) | Configure, disable and monitor notifications |
| [Product blueprint](./PRODUCT_BLUEPRINT.md) | Product boundary, actors, objects, state machines, and success criteria |
| [API conventions](./API_CONVENTIONS.md) | Stable HTTP, versioning, idempotency, errors, pagination, approval-inbox semantics, and webhook behavior |
| [Idempotency replay](./IDEMPOTENCY.md) | Canonical bytes, persisted HTTP metadata, retry request IDs, conflicts, and retention |
| [Target architecture](./ARCHITECTURE.md) | Components, persistence, signing, audit, deployment, and failure behavior |
| [Security model](./SECURITY_MODEL.md) | Threats, controls, approval identity/assignment/inbox authority, cryptography, retention, and test gates |
| [Persistence contract](./PERSISTENCE.md) | Tenant ownership, PostgreSQL schema, approval authority snapshots, bounded inbox read model, transactions, idempotency, audit, credentials, and outbox |
| [Transactional outbox](./OUTBOX.md) | Claims, leases, retry, dead-letter, attempt evidence, replay controls, and handler requirements |
| [Signing key operations](./SIGNING_KEYS.md) | Persistent Ed25519 key registration, rotation, revocation, and startup invariants |
| [Receipt verification](./RECEIPT_VERIFICATION.md) | Public key discovery and rotation-safe verification behavior |
| [Multi-party approval](./QUORUM.md) | Configure thresholds, handle partial votes and reauthorize safely |
| [Approval decision evidence](./APPROVAL_EVIDENCE.md) | Immutable decision comments, bounded external evidence references, audit binding, and recovery semantics |
| [Action attempts](./ACTION_ATTEMPTS.md) | Single-use decision reservations, terminal execution evidence, and receipt binding |
| [Action-attempt expiry](./ACTION_ATTEMPT_EXPIRY.md) | Database-time expiry, multi-worker claims, observability, and system audit evidence |
| [Production deployment](./PRODUCTION_DEPLOYMENT.md) | Provider-neutral image, process, database-role, health and reference Compose contract |
| [Production operations](./PRODUCTION_OPERATIONS.md) | Supervision, resource/log bounds, alert baselines, escalation, rollout and rollback |
| [Database recovery](./DATABASE_RECOVERY.md) | Snapshot-consistent backup, disposable restore drills and application-level continuity proof |
| [Delivery roadmap](./ROADMAP.md) | Sequenced implementation phases and exit criteria |

The OpenAPI contract at [`../openapi.yaml`](../openapi.yaml) documents the stable HTTP surface, including the v0.12 approval identity, assignment, inbox, database-time expiry, and immutable decision-evidence boundaries. Worker-only operational boundaries are documented alongside their implementation. These documents distinguish current behavior from future additions and keep provider-specific deployment choices outside the core runtime.
