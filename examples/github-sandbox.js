import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { createMandateClient, createProtectedRouter, githubBranchTool, githubBranchRequest } from '../packages/sdk/index.js';
// Loopback only. No external accounts, database or permanent keys.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { assertCredentialUsable, createApiCredentialRecord, hashApiKey, verifyApiKey } from '../src/auth/api-credentials.js';
import { createStoredApiKeyAuthenticator } from '../src/auth/authentication.js';
import { createReceiptSigner } from '../src/crypto/receipt-signer.js';
import { createStaticSigningKeyRegistry } from '../src/crypto/signing-key-registry.js';
import { createRuntimeHandler } from '../src/http/runtime-handler.js';
import { MemoryStore } from '../src/store/memory-store.js';

export async function sandbox(callback) {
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
  try {
    const client = apiKey => createMandateClient({ baseUrl: base, apiKey });
    return await callback({ admin: client(admin), agent: client(agent), reviewer: client(reviewer),
      audit: (scope = owner) => store.list('auditEvents', scope) });
  } finally {
    server.close();
    await once(server, 'close');
  }
}

export async function githubDemo() {
  return sandbox(async ({ admin, agent, reviewer }) => {
    const destination = { owner: 'example', repo: 'sandbox' };
    const args = { branch: 'agent/report', sha: '1'.repeat(40) };
    const target = githubBranchRequest(destination, args);
    const agentId = 'agent_example';
    const mandate = await admin.createMandate({
      principalId: 'owner', agentId, purpose: 'Create a reviewed branch',
      resources: [target.resource], allowedActions: [target.action],
      approvalRequiredActions: [target.action], maxUses: 1
    });
    const identity = await admin.createApprover({ displayName: 'Reviewer', credentialId: 'key_reviewer' });
    let calls = 0;
    const createBranch = githubBranchTool({
      ...destination, token: 'simulated',
      fetchImpl: async (url, options) => {
        calls++;
        assert.equal(url, 'https://api.github.com/repos/example/sandbox/git/refs');
        assert.equal(options.redirect, 'error');
        assert.equal(options.method, 'POST');
        const body = JSON.parse(options.body);
        assert.deepEqual(body, { ref: 'refs/heads/agent/report', sha: args.sha });
        return Response.json({ ref: body.ref, object: { sha: body.sha } }, { status: 201 });
      }
    });
    const router = createProtectedRouter({ client: agent, mandateId: mandate.id, agentId, tools: { createBranch } });
    const denied = await router.a2a({ skillId: 'createBranch', input: { ...args, sha: '2'.repeat(40) } },
      { invocationId: randomUUID() });
    assert.equal(denied.decision.outcome, 'DENY');
    const pending = await router.invoke('createBranch', args, { invocationId: randomUUID() });
    assert.equal(pending.decision.outcome, 'REQUIRE_APPROVAL');
    assert.equal(calls, 0);
    const approval = await agent.requestApproval({ ...target, agentId, mandateId: mandate.id,
      summary: 'Create ' + target.resource, assignment: { type: 'APPROVER', id: identity.id },
      expiresAt: new Date(Date.now() + 300000).toISOString() });
    await reviewer.decide(approval.id, { decision: 'APPROVED' });
    const context = { invocationId: randomUUID(), approvalId: approval.id };
    const message = { name: 'createBranch', arguments: args };
    const response = await router.mcp(message, context);
    assert.equal(response.isError, false);
    const { receipt } = JSON.parse(response.content[0].text);
    assert.equal(receipt.approvalId, approval.id);
    await assert.rejects(router.mcp(message, context), error => error.status === 409);
    assert.equal(calls, 1);
    return { denied: denied.decision.outcome, pending: pending.decision.outcome,
      simulatedGitHubCalls: calls, verifiedReceipt: receipt.id };
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(await githubDemo());
}
