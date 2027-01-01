import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { assertCredentialUsable, createApiCredentialRecord, hashApiKey, verifyApiKey } from '../../src/auth/api-credentials.js';
import { createStoredApiKeyAuthenticator } from '../../src/auth/authentication.js';
import { createReceiptSigner } from '../../src/crypto/receipt-signer.js';
import { createStaticSigningKeyRegistry } from '../../src/crypto/signing-key-registry.js';
import { createRuntimeHandler } from '../../src/http/runtime-handler.js';
import { MemoryStore } from '../../src/store/memory-store.js';

export async function createSession() {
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
  const reviewers = ['Ada', 'Kofi', 'Lee'];
  const keys = reviewers.map(name => issueKey(name, ['approvals:decide']));
  const signer = createReceiptSigner({ keyId: 'key_demo_signer' });
  const server = createServer(createRuntimeHandler({
    store, signer, signingKeys: createStaticSigningKeyRegistry(signer),
    authenticator: createStoredApiKeyAuthenticator({ store, hashApiKey, verifyApiKey, assertCredentialUsable })
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const state = { phase: 'READY', trace: [], reviewers, votes: [] };
  async function post(key, route, body) {
    const response = await fetch(base + '/v1/' + route, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'idempotency-key': randomUUID() },
      body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error.code);
    state.trace.push({ path: '/v1/' + route, request: body, response: result });
    return result;
  }
  const close = () => server.close();
  const hash = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
  const agentId = 'agent_reports', resource = 'report:weekly';
  let request, approval;
  async function run(command) {
    if (state.phase === 'READY' && ['delete', 'export'].includes(command)) {
      const group = await post(admin, 'approver-groups', { name: 'Report reviewers' });
      const approverIds = [];
      for (const name of reviewers) {
        const actor = await post(admin, 'approver-identities', { displayName: name, credentialId: 'key_' + name });
        await post(admin, 'approver-groups/' + group.id + '/members', { approverId: actor.id });
        approverIds.push(actor.id);
      }
      const mandate = await post(admin, 'mandates', {
        principalId: 'owner', agentId, purpose: 'Export weekly totals',
        resources: [resource], allowedActions: ['report.export'], deniedActions: ['report.delete'],
        approvalRequiredActions: ['report.export'], approvalPolicy: { groupId: group.id, approverIds, requiredApprovals: 2 }
      });
      request = { mandateId: mandate.id, agentId, resource, action: 'report.' + command };
      const decision = await post(agent, 'authorize', request);
      state.phase = decision.outcome;
      if (decision.outcome === 'REQUIRE_APPROVAL') {
        approval = await post(agent, 'approvals', {
          ...request, summary: 'Export weekly totals as CSV', assignment: { type: 'GROUP', id: group.id },
          expiresAt: new Date(Date.now() + 300000).toISOString()
        });
        state.phase = approval.status;
        state.expiresAt = approval.expiresAt;
      }
    } else if (state.phase === 'PENDING' && /^(approve|reject)-[012]$/.test(command)) {
      const i = Number(command.at(-1));
      if (state.votes.includes(i)) return false;
      const vote = await post(keys[i], 'approvals/' + approval.id + '/decide', {
        decision: command.startsWith('approve') ? 'APPROVED' : 'REJECTED'
      });
      state.votes.push(i);
      state.phase = vote.status;
    } else if (state.phase === 'APPROVED' && command === 'execute') {
      const decision = await post(agent, 'authorize', { ...request, approvalId: approval.id });
      state.phase = decision.outcome;
      if (decision.outcome !== 'ALLOW') return true;
      const attempt = await post(agent, 'action-attempts', { decisionId: decision.id });
      if (attempt.status !== 'RESERVED') throw new Error('NOT_RESERVED');
      const rows = [['week', 'total'], ['01', 42]];
      const csv = rows.map(row => row.join(',')).join('\n');
      const completed = await post(agent, 'action-attempts/' + attempt.id + '/complete', {
        tool: 'reports.export_csv', executionStatus: 'SUCCEEDED', inputHash: hash(JSON.stringify(rows)), outputHash: hash(csv)
      });
      if (completed.status !== 'COMPLETED') throw new Error('NOT_COMPLETED');
      const receipt = await post(agent, 'receipts', { actionAttemptId: completed.id });
      const check = await post(agent, 'receipts/verify', { receipt });
      state.phase = check.valid === true ? 'VERIFIED' : 'INVALID';
      state.csv = csv;
    } else return false;
    return true;
  }
  return { state, run, close };
}
