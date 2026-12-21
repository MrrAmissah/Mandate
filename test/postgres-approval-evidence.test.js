import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createApprovalAssignment,
  createApproverIdentity,
  decideAssignedApproval
} from '../src/application/approval-operations.js';
import { recordSecurityEvent } from '../src/application/security-events.js';
import { createApiCredentialRecord } from '../src/auth/api-credentials.js';
import { createApprovalRequest, decideApproval } from '../src/domain/approvals.js';
import { createMandate } from '../src/domain/mandates.js';
import { createPostgresPool, PostgresStore } from '../src/store/postgres-store.js';

const connectionString = process.env.DATABASE_URL;
const integration = connectionString ? test : test.skip;
const baseNow = new Date();

function unique(prefix) {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`;
}

function later(minutes) {
  return new Date(baseNow.getTime() + minutes * 60 * 1000);
}

integration('PostgreSQL binds approval decision evidence to immutable audit provenance', async () => {
  const tenantId = unique('ten_approval_evidence');
  const ownership = { tenantId, environment: 'test' };
  const credentialId = unique('key_approval_evidence');
  const credential = createApiCredentialRecord({
    id: credentialId,
    ...ownership,
    name: 'Approval evidence reviewer',
    scopes: ['approvals:decide']
  }, `approval-evidence-secret-${randomUUID()}`, baseNow);
  const authentication = { ...ownership, credentialId, scopes: ['approvals:decide'] };
  const pool = await createPostgresPool({ connectionString, max: 4 });
  const store = new PostgresStore(pool);

  try {
    await store.ensureBootstrap({
      tenantId,
      tenantName: 'Approval evidence tenant',
      environment: 'test',
      credential
    });
    const mandate = createMandate({
      principalId: 'principal_owner',
      agentId: 'agent_coder',
      purpose: 'Approve a production change',
      resources: ['github:owner/repo'],
      allowedActions: ['repository.write'],
      approvalRequiredActions: ['repository.write'],
      validUntil: later(180).toISOString()
    }, baseNow);
    await store.save('mandates', ownership, mandate);

    const approver = await store.transaction((transaction) => createApproverIdentity({
      view: transaction,
      ownership,
      authentication,
      input: { displayName: 'Evidence reviewer', credentialId },
      now: baseNow
    }));

    const malformedEvidence = await pool.query(
      `SELECT mandate.validate_approval_decision_evidence($1::jsonb) AS valid_query,
              mandate.validate_approval_decision_evidence($2::jsonb) AS valid_field`,
      [
        JSON.stringify([{ type: 'DOCUMENT', url: 'https://example.com/evidence?token=secret' }]),
        JSON.stringify([{ type: 'DOCUMENT', url: 'https://example.com/evidence', secret: 'nope' }])
      ]
    );
    assert.equal(malformedEvidence.rows[0].valid_query, false);
    assert.equal(malformedEvidence.rows[0].valid_field, false);

    await assert.rejects(
      pool.query(
        `INSERT INTO mandate.approvals
          (tenant_id, environment, id, mandate_id, agent_id, action, resource, summary, status,
           requested_at, expires_at, decided_at, decided_by, decision_reason, decision_evidence,
           decided_by_approver_id, version)
         VALUES ($1,'test',$2,$3,$4,'repository.write','github:owner/repo','Bypass attempt','APPROVED',
                 $5,$6,$7,$8,'direct SQL',$9::jsonb,$8,0)`,
        [
          tenantId,
          unique('apr_direct_terminal'),
          mandate.id,
          mandate.agentId,
          baseNow.toISOString(),
          later(120).toISOString(),
          later(1).toISOString(),
          approver.id,
          JSON.stringify([{ type: 'OTHER', url: 'https://example.com/direct' }])
        ]
      ),
      /approval must be created as clean pending authority/
    );

    async function createAssignedApproval(summary) {
      const approval = createApprovalRequest({
        mandateId: mandate.id,
        agentId: mandate.agentId,
        action: 'repository.write',
        resource: 'github:owner/repo',
        summary,
        expiresAt: later(120).toISOString()
      }, baseNow);
      await store.save('approvals', ownership, approval);
      const assignment = await store.transaction((transaction) => createApprovalAssignment({
        view: transaction,
        ownership,
        approvalId: approval.id,
        assignment: { type: 'APPROVER', id: approver.id },
        authentication,
        now: baseNow
      }));
      return { approval, assignment };
    }

    const primary = await createAssignedApproval('Approve with reviewed evidence');
    const decisionNow = later(1);
    const expectedEvidence = [{
      type: 'CHANGE',
      url: 'https://github.com/owner/repo/pull/42',
      label: 'Reviewed pull request',
      sha256: `sha256:${'c'.repeat(64)}`
    }];

    const decided = await store.transaction(async (transaction) => {
      const current = await transaction.get('approvals', ownership, primary.approval.id);
      const result = await decideAssignedApproval({
        view: transaction,
        ownership,
        approval: current,
        input: {
          decision: 'APPROVED',
          reason: 'Reviewed change, tests, and rollout plan.',
          evidence: expectedEvidence
        },
        authentication,
        decide: decideApproval,
        now: decisionNow
      });
      await recordSecurityEvent({
        transaction,
        ownership,
        authentication,
        actorType: 'APPROVER',
        actorId: result.approver.id,
        requestId: 'req_approval_evidence_success',
        type: 'approval.decided',
        objectType: 'approval',
        objectId: result.approval.id,
        data: {
          decision: result.approval.status,
          approverId: result.approver.id,
          credentialId,
          assignmentId: result.assignment.id,
          decisionReason: result.approval.decisionReason,
          evidence: result.approval.decisionEvidence
        },
        now: decisionNow
      });
      return result.approval;
    });

    assert.equal(decided.status, 'APPROVED');
    assert.equal(decided.decisionReason, 'Reviewed change, tests, and rollout plan.');
    assert.deepEqual(decided.decisionEvidence, expectedEvidence);

    const persisted = await pool.query(
      `SELECT decision_reason, decision_evidence
         FROM mandate.approvals
        WHERE tenant_id=$1 AND environment='test' AND id=$2`,
      [tenantId, primary.approval.id]
    );
    assert.equal(persisted.rows[0].decision_reason, decided.decisionReason);
    assert.deepEqual(persisted.rows[0].decision_evidence, expectedEvidence);

    await assert.rejects(
      pool.query(
        `UPDATE mandate.approvals
            SET decision_reason='rewritten after decision'
          WHERE tenant_id=$1 AND environment='test' AND id=$2`,
        [tenantId, primary.approval.id]
      ),
      /approval decision evidence is immutable/
    );
    await assert.rejects(
      pool.query(
        `UPDATE mandate.approvals
            SET decision_evidence='[]'::jsonb
          WHERE tenant_id=$1 AND environment='test' AND id=$2`,
        [tenantId, primary.approval.id]
      ),
      /approval decision evidence is immutable/
    );

    const mismatch = await createAssignedApproval('Reject mismatched audit evidence');
    await assert.rejects(
      store.transaction(async (transaction) => {
        const current = await transaction.get('approvals', ownership, mismatch.approval.id);
        const result = await decideAssignedApproval({
          view: transaction,
          ownership,
          approval: current,
          input: {
            decision: 'REJECTED',
            reason: 'Evidence did not satisfy policy.',
            evidence: [{ type: 'POLICY', url: 'https://docs.example.com/policy/release' }]
          },
          authentication,
          decide: decideApproval,
          now: later(2)
        });
        await recordSecurityEvent({
          transaction,
          ownership,
          authentication,
          actorType: 'APPROVER',
          actorId: result.approver.id,
          requestId: 'req_approval_evidence_mismatch',
          type: 'approval.decided',
          objectType: 'approval',
          objectId: result.approval.id,
          data: {
            decision: result.approval.status,
            approverId: result.approver.id,
            credentialId,
            assignmentId: result.assignment.id,
            decisionReason: result.approval.decisionReason,
            evidence: []
          },
          now: later(2)
        });
      }),
      /approval decision requires authenticated credential evidence/
    );
    const afterMismatch = await store.get('approvals', ownership, mismatch.approval.id);
    assert.equal(afterMismatch.status, 'PENDING');
    assert.deepEqual(afterMismatch.decisionEvidence, []);
  } finally {
    await store.close();
  }
});
