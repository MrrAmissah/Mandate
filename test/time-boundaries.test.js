import test from 'node:test';
import assert from 'node:assert/strict';
import { createMandate } from '../src/domain/mandates.js';
import { evaluateAuthorization } from '../src/domain/authorization.js';
import { createApprovalRequest, decideApproval, consumeApproval } from '../src/domain/approvals.js';
import { assertCredentialUsable, createApiCredentialRecord } from '../src/auth/api-credentials.js';
import { MemoryStore } from '../src/store/memory-store.js';
import { cancelApprovalOperation, reassignApproval } from '../src/application/approval-operations.js';

const start = new Date('2027-01-01T12:00:00.450Z');
const end = new Date(start.getTime() + 1);
const mandate = createMandate({
  principalId: 'owner', agentId: 'worker', purpose: 'Test boundaries',
  resources: ['report'], allowedActions: ['read'], validUntil: end.toISOString()
}, start);
const request = { mandateId: mandate.id, agentId: 'worker', action: 'read', resource: 'report' };

test('a mandate can be used in its first millisecond but not at its deadline', () => {
  const check = now => evaluateAuthorization({ request, mandate, now });
  assert.equal(check(new Date(start.getTime() - 1)).reasonCode, 'MANDATE_NOT_YET_VALID');
  assert.equal(check(start).outcome, 'ALLOW');
  assert.equal(check(end).reasonCode, 'MANDATE_EXPIRED');
});

test('approval checks agree on a fractional second deadline', async () => {
  const input = { ...request, expiresAt: end.toISOString(), summary: 'Review' };
  const approval = createApprovalRequest(input, start);
  const vote = { decision: 'APPROVED', decidedBy: 'reviewer' };
  const approved = decideApproval(approval, vote, start);
  const guarded = { ...mandate, validUntil: null, approvalRequiredActions: ['read'] };
  const check = now => evaluateAuthorization({ request, mandate: guarded, approval: approved, now });
  assert.equal(check(start).outcome, 'ALLOW');
  assert.equal(check(end).outcome, 'REQUIRE_APPROVAL');
  assert.throws(() => createApprovalRequest(input, end), { code: 'INVALID_WINDOW' });
  assert.throws(() => decideApproval(approval, vote, end), { code: 'APPROVAL_EXPIRED' });
  assert.throws(() => consumeApproval(approved, 'dec_test', end), { code: 'APPROVAL_EXPIRED' });
  for (const operation of [reassignApproval, cancelApprovalOperation]) {
    await assert.rejects(operation({ approval, input: {}, now: end }), { code: 'APPROVAL_EXPIRED' });
  }
});

test('credential validation and last-use recording preserve milliseconds', () => {
  const owner = { tenantId: 'ten_boundary', environment: 'test' };
  const input = { ...owner, name: 'boundary', scopes: ['mandates:read'], expiresAt: end.toISOString() };
  const key = 'local-test-credential';
  const credential = createApiCredentialRecord(input, key, start);
  const store = new MemoryStore(owner);
  store.save('apiCredentials', owner, credential);
  assert.equal(store.markCredentialUsed(credential, start), true);
  assert.equal(store.markCredentialUsed(credential, end), false);
  assert.throws(() => assertCredentialUsable(credential, end), { code: 'UNAUTHORIZED' });
  assert.throws(() => createApiCredentialRecord(input, key, end), { code: 'INVALID_WINDOW' });
});
