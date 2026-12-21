import test from 'node:test';
import assert from 'node:assert/strict';
import { createApprovalRequest, decideApproval } from '../src/domain/approvals.js';

const now = new Date('2026-12-21T09:00:00.000Z');

function pendingApproval() {
  return createApprovalRequest({
    mandateId: 'mnd_evidence',
    agentId: 'agent_coder',
    action: 'repository.write',
    resource: 'github:owner/repo',
    summary: 'Review the proposed repository change',
    expiresAt: '2026-12-21T10:00:00.000Z'
  }, now);
}

test('approval decisions normalize bounded immutable evidence references', () => {
  const approval = pendingApproval();
  assert.deepEqual(approval.decisionEvidence, []);

  const decided = decideApproval(approval, {
    decision: 'APPROVED',
    decidedBy: 'apv_reviewer',
    reason: 'Reviewed the change and deployment plan.',
    evidence: [
      {
        type: 'change',
        url: 'https://github.com/owner/repo/pull/42',
        label: 'Reviewed pull request',
        sha256: `sha256:${'a'.repeat(64)}`
      },
      {
        type: 'POLICY',
        url: 'https://docs.example.com/policies/production-change'
      }
    ]
  }, new Date('2026-12-21T09:10:00.000Z'));

  assert.equal(decided.decisionReason, 'Reviewed the change and deployment plan.');
  assert.deepEqual(decided.decisionEvidence, [
    {
      type: 'CHANGE',
      url: 'https://github.com/owner/repo/pull/42',
      label: 'Reviewed pull request',
      sha256: `sha256:${'a'.repeat(64)}`
    },
    {
      type: 'POLICY',
      url: 'https://docs.example.com/policies/production-change',
      label: null,
      sha256: null
    }
  ]);
  assert.equal(Object.isFrozen(decided.decisionEvidence), true);
  assert.equal(Object.isFrozen(decided.decisionEvidence[0]), true);
});

test('approval evidence rejects secret-bearing or mutable URL forms', () => {
  const invalidUrls = [
    'http://example.com/evidence',
    'https://user:secret@example.com/evidence',
    'https://example.com/evidence?token=secret',
    'https://example.com/evidence#fragment',
    'not-a-url'
  ];
  for (const url of invalidUrls) {
    assert.throws(
      () => decideApproval(pendingApproval(), {
        decision: 'APPROVED',
        decidedBy: 'apv_reviewer',
        evidence: [{ type: 'DOCUMENT', url }]
      }, new Date('2026-12-21T09:10:00.000Z')),
      (error) => error?.code === 'INVALID_REQUEST'
    );
  }
});

test('approval evidence rejects invalid types, hashes, duplicates and excessive collections', () => {
  const cases = [
    [{ type: 'SECRET', url: 'https://example.com/a' }],
    [{ url: 'https://example.com/a' }],
    [{ type: 'DOCUMENT' }],
    [{ type: 'DOCUMENT', url: 'https://example.com/a', sha256: 'sha256:not-a-digest' }],
    [{ type: 'DOCUMENT', url: 'https://example.com/a', token: 'must-not-be-accepted' }],
    [
      { type: 'DOCUMENT', url: 'https://example.com/a' },
      { type: 'TICKET', url: 'https://example.com/a' }
    ],
    Array.from({ length: 9 }, (_, index) => ({
      type: 'OTHER',
      url: `https://example.com/evidence/${index}`
    }))
  ];
  for (const evidence of cases) {
    assert.throws(
      () => decideApproval(pendingApproval(), {
        decision: 'APPROVED',
        decidedBy: 'apv_reviewer',
        evidence
      }, new Date('2026-12-21T09:10:00.000Z')),
      (error) => error?.code === 'INVALID_REQUEST'
    );
  }
});

test('approval evidence rejects aggregate metadata above the database size cap', () => {
  const evidence = Array.from({ length: 8 }, (_, index) => ({
    type: 'DOCUMENT',
    url: `https://example.com/${index}/${'a'.repeat(1900)}`,
    label: 'x'.repeat(200),
    sha256: `sha256:${String(index).padStart(64, '0')}`
  }));
  assert.throws(
    () => decideApproval(pendingApproval(), {
      decision: 'APPROVED',
      decidedBy: 'apv_reviewer',
      evidence
    }, new Date('2026-12-21T09:10:00.000Z')),
    (error) => error?.code === 'INVALID_REQUEST' && /15 KiB/.test(error.message)
  );
});

test('approval decision comments and evidence labels are Unicode character bounded', () => {
  assert.doesNotThrow(() => decideApproval(pendingApproval(), {
    decision: 'REJECTED',
    decidedBy: 'apv_reviewer',
    reason: '🙂'.repeat(2000),
    evidence: [{ type: 'OTHER', url: 'https://example.com/evidence', label: 'é'.repeat(200) }]
  }, new Date('2026-12-21T09:10:00.000Z')));

  assert.throws(
    () => decideApproval(pendingApproval(), {
      decision: 'REJECTED',
      decidedBy: 'apv_reviewer',
      reason: '🙂'.repeat(2001)
    }, new Date('2026-12-21T09:10:00.000Z')),
    (error) => error?.code === 'INVALID_REQUEST'
  );
  assert.throws(
    () => decideApproval(pendingApproval(), {
      decision: 'REJECTED',
      decidedBy: 'apv_reviewer',
      evidence: [{ type: 'OTHER', url: 'https://example.com/evidence', label: 'é'.repeat(201) }]
    }, new Date('2026-12-21T09:10:00.000Z')),
    (error) => error?.code === 'INVALID_REQUEST'
  );
});
