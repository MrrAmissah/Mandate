import assert from 'node:assert/strict';
import test from 'node:test';
import { createSession } from '../examples/console/session.js';

test('console sessions sign independent examples and never expose authentication secrets', async t => {
  const session = await createSession();
  t.after(session.close);
  const state = await session.snapshot();
  assert.equal(state.mandates.length, 5);
  assert.deepEqual(new Set(state.decisions.map(d => d.outcome)), new Set(['ALLOW', 'DENY', 'REQUIRE_APPROVAL']));
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE KEY|secretHash|privateKey|x-api-key|"secret"|"lastFour"/i);
  assert.equal(state.receipts.length, 2);
  const other = await createSession();
  t.after(other.close);
  for (const { id } of state.receipts) {
    const result = await session.run({ type: 'verify', id });
    assert.equal(result.valid, true);
    assert.equal(result.algorithm, 'Ed25519');
    await assert.rejects(other.run({ type: 'verify', id }), { status: 404 });
  }
  session.close();
  await assert.rejects(session.snapshot(), { code: 'SESSION_CLOSED' });
});

test('console records distinct quorum votes without running a tool and hides stale requests', async t => {
  const session = await createSession();
  t.after(session.close);
  const before = await session.snapshot();
  assert.equal(before.approvals.length, 3);
  const group = before.approvals.find(a => a.requiredApprovals === 2);
  assert.equal(group.approvalsReceived, 1);
  const [single, revoked] = before.approvals.filter(a => a !== group);
  const vote = { type: 'approve', id: group.id, reason: 'Reviewed all fields' };
  assert.equal((await session.run(vote)).status, 'APPROVED');
  await assert.rejects(session.run(vote), { status: 404 });
  assert.equal((await session.run({ type: 'reject', id: single.id })).status, 'REJECTED');
  assert.equal((await session.run({ type: 'revoke', id: revoked.mandateId })).status, 'REVOKED');
  await assert.rejects(session.run({ type: 'approve', id: revoked.id }), { code: 'NOT_ACTIONABLE' });
  const after = await session.snapshot();
  assert.deepEqual(after.approvals, []);
  assert.deepEqual(after.decisions, before.decisions);
  assert.deepEqual(after.receipts, before.receipts);
  const votes = after.events.filter(e => ['approval.vote_recorded', 'approval.decided'].includes(e.type) && e.objectId === group.id);
  assert.equal(votes.length, 2);
  assert.equal(new Set(votes.map(e => e.data.credentialId)).size, 2);
  assert.equal(votes[0].data.decisionReason, vote.reason);
});

test('console commands accept narrow mandates and reject invalid input before any write', async t => {
  const session = await createSession();
  t.after(session.close);
  const command = {
    type: 'create', agentId: 'agent_docs', action: 'docs.read', resource: 'docs:team',
    purpose: 'Read project documents', review: true, maxUses: 4
  };
  const before = await session.snapshot();
  for (const bad of [
    null, { type: 'unknown' }, { ...command, tenantId: 'other' }, { ...command, maxUses: 0 },
    { ...command, review: 'true' }, { ...command, action: '*' }, { ...command, resource: 'docs:*' },
    { type: 'verify', id: 'rcpt_../mandates' }, { type: 'approve', id: 'apr_1', reason: '  ' }
  ]) await assert.rejects(session.run(bad), { code: 'INVALID_REQUEST' });
  assert.deepEqual((await session.snapshot()).events, before.events);
  const created = await session.run(command);
  assert.deepEqual(created.allowedActions, [command.action]);
  assert.deepEqual(created.resources, [command.resource]);
  assert.deepEqual(created.approvalRequiredActions, [command.action]);
  assert.equal(created.maxUses, command.maxUses);
  assert.ok((await session.snapshot()).mandates.some(m => m.id === created.id));
});
