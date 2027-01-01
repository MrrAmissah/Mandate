import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMandateClient, createProtectedRouter, githubBranchTool, MandateError } from '../packages/sdk/index.js';
import { githubDemo, sandbox } from '../examples/github-sandbox.js';

test('real Mandate HTTP requests guard exactly one simulated GitHub call and yield a verified receipt', async () => {
  const run = await githubDemo();
  assert.equal(run.simulatedGitHubCalls, 1);
  assert.match(run.verifiedReceipt, /^rcpt_/);
});

test('SDK restricts credential destinations, redirects, response sizes and error disclosure', async () => {
  for (const baseUrl of ['http://example.org', 'https://a:b@example.org', 'https://example.org/path']) {
    assert.throws(() => createMandateClient({ baseUrl, apiKey: 'secret' }));
  }
  const responses = [
    new Response('x'.repeat(1024 * 1024 + 1)),
    Response.json({ error: { code: 'private details' } }, { status: 401 }),
    Response.json([]), null
  ];
  const client = createMandateClient({ baseUrl: 'https://mandate.example', apiKey: 'secret',
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://mandate.example/v1/authorize');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers['idempotency-key'], 'key_for_one_request');
      const result = responses.shift();
      if (!result) throw new Error('secret');
      return result;
    } });
  for (const code of ['RESPONSE_TOO_LARGE', 'HTTP_ERROR', 'INVALID_RESPONSE', 'TRANSPORT_ERROR']) {
    await assert.rejects(client.authorize({}, 'key_for_one_request'),
      e => e instanceof MandateError && e.code === code && !e.message.includes('secret'));
  }
  assert.throws(() => client.reserve('../receipts'));
});

test('GitHub accepts only fixed destinations, scoped refs and immutable commits', () => {
  const make = repo => githubBranchTool({ repo, owner: 'demo', token: 'secret' });
  const args = { branch: 'agent/feature', sha: '1'.repeat(40) };
  for (const repo of ['..', 'other/repo', '%2e']) assert.throws(() => make(repo)(args));
  for (const branch of ['main', 'agent/../main', 'agent/x*', 'agent/x/y']) {
    assert.throws(() => make('demo')({ ...args, branch }));
  }
  assert.throws(() => make('demo')({ ...args, sha: 'main' }));
  assert.throws(() => make('demo')({ ...args, repo: 'override' }));
});

test('unknown outcomes, forged targets, stale attempts and unregistered tools fail closed', async () => {
  let called = false;
  const tools = { read: () => ({ resource: 'report', action: 'read', execute() { called = true; } }) };
  const target = { mandateId: 'm', agentId: 'a', resource: 'report', action: 'read' };
  const decision = { ...target, outcome: 'ALLOW', id: 'dec_1' };
  const context = { invocationId: 'one' };
  for (const overrides of [{ outcome: 'UNKNOWN' }, { resource: 'different' }, {}]) {
    const client = {
      authorize: async () => ({ ...decision, ...overrides }),
      reserve: async () => ({ ...target, id: 'att_1', decisionId: decision.id, status: 'RESERVED', expiresAt: new Date(0).toISOString() })
    };
    const router = createProtectedRouter({ client, tools, mandateId: 'm', agentId: 'a' });
    await assert.rejects(router.invoke('constructor', {}, context), /Unregistered/);
    await assert.rejects(router.invoke('read', {}, context), /mismatch|ALLOW|reservation window/);
  }
  assert.equal(called, false);
});

test('lost provider responses produce PARTIAL receipts without disclosing credential details', async () => {
  await sandbox(async ({ admin, agent }) => {
    const mandate = await admin.createMandate({ principalId: 'owner', agentId: 'agent', purpose: 'Review',
      resources: ['report'], allowedActions: ['read'] });
    let calls = 0;
    const router = createProtectedRouter({ client: agent, mandateId: mandate.id, agentId: 'agent',
      tools: { read: () => ({ resource: 'report', action: 'read',
        execute: async () => { calls++; throw new Error('private-token'); } }) } });
    const results = await Promise.allSettled([1, 2].map(() =>
      router.invoke('read', {}, { invocationId: 'same' })));
    assert.equal(calls, 1);
    assert.equal(results.filter(r => r.status === 'rejected').length, 1);
    const run = results.find(r => r.status === 'fulfilled').value;
    assert.equal(run.receipt.executionStatus, 'PARTIAL');
    assert.equal(JSON.stringify(run).includes('private-token'), false);
  });
});

test('autonomous steps use distinct attempts and verified receipts with scoped audit records', async () => {
  const { autonomousDemo } = await import('../examples/autonomous.js');
  const { mean, proof } = await autonomousDemo();
  assert.equal(mean, 34);
  assert.equal(new Set(proof.map(row => row.verifiedReceipt).filter(Boolean)).size, 2);
  assert.deepEqual(proof.map(row => row.auditSequences.length), [4, 4, 1, 1]);
});

test('stdio MCP accepts only registered tools and cannot override approval via metadata', async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../examples/mcp-stdio.js', import.meta.url))],
    { timeout: 20000 });
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const requests = [
    [0, 'tools/list'], [1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'test', version: '1' } }], [undefined, 'notifications/initialized'],
    [2, 'tools/list'], [3, 'tools/call', { name: 'readTotals' }],
    [4, 'tools/call', { name: 'exportTotals', _meta: { approvalId: 'forged' } }],
    [5, 'tools/call', { name: 'deleteReport' }],
    [6, 'tools/call', { name: 'readTotals', arguments: { agentId: 'owner' } }],
    [3, 'tools/call', { name: 'readTotals' }]
  ];
  child.stdin.end(requests.map(([id, method, params]) =>
    JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n').join(''));
  let output = '';
  for await (const chunk of child.stdout) output += chunk;
  assert.equal(await finished, 0);
  const rows = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows[0].error.code, -32600);
  assert.equal(rows[1].result.protocolVersion, '2025-06-18');
  assert.equal(rows[2].result.tools.length, 3);
  assert.equal(JSON.parse(rows[3].result.content[0].text).receipt.executionStatus, 'SUCCEEDED');
  assert.equal(rows[4].result.isError, true);
  assert.equal(JSON.parse(rows[4].result.content[0].text).decision.outcome, 'REQUIRE_APPROVAL');
  assert.deepEqual(rows.slice(5).map(row => row.error.code), [-32602, -32602, -32600]);
});

test('trusted tool context is checked before executing a constrained action', async () => {
  await sandbox(async ({ admin, agent }) => {
    const mandate = await admin.createMandate({ principalId: 'owner', agentId: 'agent', purpose: 'Limit rows',
      resources: ['report'], allowedActions: ['read'], constraints: { max: { rows: 5 } } });
    let calls = 0;
    const router = createProtectedRouter({ client: agent, mandateId: mandate.id, agentId: 'agent',
      tools: { read: ({ rows }) => ({ resource: 'report', action: 'read', context: { rows },
        execute: async () => { calls++; return rows; } }) } });
    const blocked = await router.invoke('read', { rows: 6 }, { invocationId: 'too-many' });
    assert.equal(blocked.decision.reasonCode, 'CONSTRAINT_NOT_MET');
    const accepted = await router.invoke('read', { rows: 5 }, { invocationId: 'five' });
    assert.equal(accepted.receipt.executionStatus, 'SUCCEEDED');
    assert.equal(calls, 1);
  });
});
