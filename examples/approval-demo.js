// Loopback only. No external accounts, database or permanent keys.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { assertCredentialUsable, createApiCredentialRecord, hashApiKey, verifyApiKey } from '../src/auth/api-credentials.js';
import { createStoredApiKeyAuthenticator } from '../src/auth/authentication.js';
import { createReceiptSigner } from '../src/crypto/receipt-signer.js';
import { createStaticSigningKeyRegistry } from '../src/crypto/signing-key-registry.js';
import { createRuntimeHandler } from '../src/http/runtime-handler.js';
import { MemoryStore } from '../src/store/memory-store.js';

const owner = { tenantId: 'ten_example', environment: 'test' };
const store = new MemoryStore(owner);
function issueKey(name, scopes) {
  const secret = randomUUID();
  store.save('apiCredentials', owner, createApiCredentialRecord({
    ...owner, name, id: 'key_' + name, scopes
  }, secret));
  return secret;
}
const admin = issueKey('owner', ['mandates:write', 'approvers:write']);
const agent = issueKey('agent', [
  'authorizations:write', 'approvals:write', 'action_attempts:write', 'receipts:write', 'receipts:read'
]);
const reviewer = issueKey('reviewer', ['approvals:decide']);
const signer = createReceiptSigner({ keyId: 'key_demo_signer' });
const server = createServer(createRuntimeHandler({
  store, signer, signingKeys: createStaticSigningKeyRegistry(signer),
  authenticator: createStoredApiKeyAuthenticator({ store, hashApiKey, verifyApiKey, assertCredentialUsable })
}));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
async function post(key, route, body) {
  const response = await fetch(base + '/v1/' + route, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'idempotency-key': randomUUID() },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(route + ' failed: ' + result.error.code);
  return result;
}
function report(label, actual, expected) {
  assert.equal(actual, expected, label);
  console.log(label.padEnd(30), actual);
}
const hash = value => 'sha256:' + createHash('sha256').update(value).digest('hex');

try {
  const resource = 'report:weekly';
  const agentId = 'agent_reports';
  const mandate = await post(admin, 'mandates', {
    principalId: 'owner', agentId, purpose: 'Export a reviewed weekly report',
    validFrom: new Date(Date.now() - 1000).toISOString(),
    resources: [resource], allowedActions: ['report.export'],
    deniedActions: ['report.delete'], approvalRequiredActions: ['report.export']
  });
  const identity = await post(admin, 'approver-identities', {
    displayName: 'Report reviewer', credentialId: 'key_reviewer'
  });
  const request = { mandateId: mandate.id, agentId, resource, action: 'report.export' };
  const denied = await post(agent, 'authorize', { ...request, action: 'report.delete' });
  report('Delete report', denied.outcome, 'DENY');
  const initial = await post(agent, 'authorize', request);
  report('Export report', initial.outcome, 'REQUIRE_APPROVAL');
  const approval = await post(agent, 'approvals', {
    ...request, summary: 'Export weekly totals as CSV',
    assignment: { type: 'APPROVER', id: identity.id },
    expiresAt: new Date(Date.now() + 300000).toISOString()
  });
  const decision = await post(reviewer, 'approvals/' + approval.id + '/decide', {
    decision: 'APPROVED', reason: 'Reviewed aggregate totals'
  });
  report('Reviewer decision', decision.status, 'APPROVED');
  const allowed = await post(agent, 'authorize', { ...request, approvalId: approval.id });
  report('Export after review', allowed.outcome, 'ALLOW');
  const attempt = await post(agent, 'action-attempts', { decisionId: allowed.id });
  report('Reserve execution', attempt.status, 'RESERVED');

  // The caller runs the tool. Only hashes and tool metadata go to Mandate.
  const rows = [['week', 'total'], ['01', 42]];
  const csv = rows.map(row => row.join(',')).join('\n');
  const completed = await post(agent, 'action-attempts/' + attempt.id + '/complete', {
    tool: 'reports.export_csv', executionStatus: 'SUCCEEDED',
    inputHash: hash(JSON.stringify(rows)), outputHash: hash(csv)
  });
  report('Local CSV export', completed.status, 'COMPLETED');
  const receipt = await post(agent, 'receipts', { actionAttemptId: completed.id });
  const verified = await post(agent, 'receipts/verify', { receipt });
  report('Receipt signature valid', verified.valid, true);
  const changed = await post(agent, 'receipts/verify', {
    receipt: { ...receipt, outputHash: hash(csv + 'changed') }
  });
  report('Changed receipt valid', changed.valid, false);
} finally {
  server.close();
  await once(server, 'close');
}
