import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  assertDecisionReplay,
  bindApproverCredential,
  createApprovalAssignment,
  createApproverIdentity,
  decideAssignedApproval
} from '../src/application/approval-operations.js';
import { recordSecurityEvent } from '../src/application/security-events.js';
import { createApiCredentialRecord } from '../src/auth/api-credentials.js';
import { createApprovalRequest, decideApproval } from '../src/domain/approvals.js';
import { createMandate } from '../src/domain/mandates.js';
import { applyMigrations } from '../src/store/postgres-migrations.js';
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

    const unsafeEvidence = await createAssignedApproval('Reject malformed direct SQL evidence');
    for (const evidence of [
      [{ type: 'DOCUMENT', url: 'https://example.com/evidence?token=secret' }],
      [{ type: 'DOCUMENT', url: 'https://example.com/evidence', secret: 'nope' }],
      [{ type: 'DOCUMENT', url: 'https://example.com/evidence', label: ' padded label ' }],
      [{ url: 'https://example.com/evidence' }],
      [{ type: 'DOCUMENT' }]
    ]) {
      await assert.rejects(
        pool.query(
          `UPDATE mandate.approvals
              SET decision_evidence=$3::jsonb
            WHERE tenant_id=$1 AND environment='test' AND id=$2`,
          [tenantId, unsafeEvidence.approval.id, JSON.stringify(evidence)]
        ),
        /approval decision evidence is invalid/
      );
    }
    assert.deepEqual(
      (await store.get('approvals', ownership, unsafeEvidence.approval.id)).decisionEvidence,
      []
    );

    const oversizedComment = await createAssignedApproval('Reject oversized direct SQL decision comment');
    await assert.rejects(
      pool.query(
        `UPDATE mandate.approvals
            SET status='APPROVED',
                decided_at=$3,
                decided_by=$4,
                decided_by_approver_id=$4,
                decision_reason=$5
          WHERE tenant_id=$1 AND environment='test' AND id=$2`,
        [tenantId, oversizedComment.approval.id, later(1).toISOString(), approver.id, 'x'.repeat(2001)]
      ),
      /approval decision comment is invalid/
    );
    assert.equal((await store.get('approvals', ownership, oversizedComment.approval.id)).status, 'PENDING');

    const paddedComment = await createAssignedApproval('Reject non-canonical direct SQL decision comment');
    await assert.rejects(
      pool.query(
        `UPDATE mandate.approvals
            SET status='APPROVED',
                decided_at=$3,
                decided_by=$4,
                decided_by_approver_id=$4,
                decision_reason=' padded decision '
          WHERE tenant_id=$1 AND environment='test' AND id=$2`,
        [tenantId, paddedComment.approval.id, later(1).toISOString(), approver.id]
      ),
      /approval decision comment is invalid/
    );
    assert.equal((await store.get('approvals', ownership, paddedComment.approval.id)).status, 'PENDING');

    const compatibilityMismatch = await createAssignedApproval('Reject mismatched compatibility actor');
    await assert.rejects(
      pool.query(
        `UPDATE mandate.approvals
            SET status='APPROVED',
                decided_at=$3,
                decided_by='spoofed-compatibility-actor',
                decided_by_approver_id=$4
          WHERE tenant_id=$1 AND environment='test' AND id=$2`,
        [tenantId, compatibilityMismatch.approval.id, later(1).toISOString(), approver.id]
      ),
      /approval decision compatibility actor must match authenticated approver identity/
    );
    assert.equal((await store.get('approvals', ownership, compatibilityMismatch.approval.id)).status, 'PENDING');

    const timestampMismatch = await createAssignedApproval('Reject mismatched decision audit timestamp');
    await assert.rejects(
      store.transaction(async (transaction) => {
        const current = await transaction.get('approvals', ownership, timestampMismatch.approval.id);
        const decisionTime = later(2);
        const result = await decideAssignedApproval({
          view: transaction,
          ownership,
          approval: current,
          input: { decision: 'APPROVED', reason: 'Timestamp must be exact.' },
          authentication,
          decide: decideApproval,
          now: decisionTime
        });
        await recordSecurityEvent({
          transaction,
          ownership,
          authentication,
          actorType: 'APPROVER',
          actorId: result.approver.id,
          requestId: 'req_approval_evidence_timestamp_mismatch',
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
          now: later(3)
        });
      }),
      /approval decision requires authenticated credential evidence/
    );
    assert.equal((await store.get('approvals', ownership, timestampMismatch.approval.id)).status, 'PENDING');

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

    await store.transaction(view => assertDecisionReplay(view, ownership, credentialId, decided));
    const alternate = createApiCredentialRecord({
      ...ownership, id: unique('key_alternate'), name: 'Alternate', scopes: ['approvals:decide']
    }, randomUUID(), baseNow);
    await store.ensureBootstrap({ ...ownership, tenantName: 'Approval evidence tenant', credential: alternate });
    await store.transaction(view => bindApproverCredential({
      view, ownership, approverId: decided.decidedByApproverId, credentialId: alternate.id, now: baseNow
    }));
    await assert.rejects(
      store.transaction(view => assertDecisionReplay(view, ownership, alternate.id, decided)),
      { code: 'APPROVAL_REPLAY_FORBIDDEN' }
    );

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


function databaseUrlFor(databaseName) {
  const url = new URL(connectionString);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

integration('approval evidence migration downgrades and reapplies in a disposable PostgreSQL database', async (t) => {
  const databaseName = `mandate_evidence_migration_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const adminPool = await createPostgresPool({ connectionString: databaseUrlFor('postgres'), max: 1 });
  let pool;
  try {
    const authority = await adminPool.query(
      'SELECT rolsuper OR rolcreatedb AS can_create_database FROM pg_roles WHERE rolname = current_user'
    );
    if (!authority.rows[0]?.can_create_database) {
      t.skip('PostgreSQL migration downgrade proof requires a disposable-database-capable test role.');
      return;
    }
    await adminPool.query(`CREATE DATABASE "${databaseName}" TEMPLATE template0`);
    pool = await createPostgresPool({ connectionString: databaseUrlFor(databaseName), max: 2 });
    await applyMigrations(pool, { logger: { log() {} } });

    const before = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema='mandate' AND table_name='approvals' AND column_name='decision_evidence'`
    );
    assert.equal(before.rowCount, 1);

    await pool.query(await readFile(new URL('../migrations/018_approval_context.down.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../migrations/017_webhook_subscriptions.down.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../migrations/016_approval_quorum.down.sql', import.meta.url), 'utf8'));
    const downSql = await readFile(
      new URL('../migrations/015_approval_decision_evidence.down.sql', import.meta.url),
      'utf8'
    );
    await pool.query(downSql);

    const afterDown = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema='mandate' AND table_name='approvals' AND column_name='decision_evidence'`
    );
    assert.equal(afterDown.rowCount, 0);
    const registryAfterDown = await pool.query(
      `SELECT 1 FROM mandate.schema_migrations WHERE version='015_approval_decision_evidence'`
    );
    assert.equal(registryAfterDown.rowCount, 0);
    const triggerEventsAfterDown = await pool.query(
      `SELECT event_manipulation
         FROM information_schema.triggers
        WHERE event_object_schema='mandate'
          AND event_object_table='approvals'
          AND trigger_name='approvals_evidence_immutability_guard'
        ORDER BY event_manipulation`
    );
    assert.deepEqual(triggerEventsAfterDown.rows.map((row) => row.event_manipulation), ['UPDATE']);

    const reapplied = await applyMigrations(pool, { logger: { log() {} } });
    assert.deepEqual(reapplied.applied, ['015_approval_decision_evidence', '016_approval_quorum', '017_webhook_subscriptions', '018_approval_context']);
    const afterReapply = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema='mandate' AND table_name='approvals' AND column_name='decision_evidence'`
    );
    assert.equal(afterReapply.rowCount, 1);
    const triggerEventsAfterReapply = await pool.query(
      `SELECT event_manipulation
         FROM information_schema.triggers
        WHERE event_object_schema='mandate'
          AND event_object_table='approvals'
          AND trigger_name='approvals_evidence_immutability_guard'
        ORDER BY event_manipulation`
    );
    assert.deepEqual(
      triggerEventsAfterReapply.rows.map((row) => row.event_manipulation),
      ['INSERT', 'UPDATE']
    );
  } finally {
    try {
      await pool?.end();
      // Let PostgreSQL wait for disconnects instead of killing closing clients.
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await adminPool.end();
    }
  }
});
