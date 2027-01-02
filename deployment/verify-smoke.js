import "./check-runtime.js";
import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

assert.equal(process.getuid(), 10001);
assert.equal(process.getgid(), 10001);
assert.equal(process.version, 'v22.24.0');
const apiKey = (await readFile('/run/secrets/api-key', 'utf8')).trim();
async function call(path, status, body, key = apiKey) {
  const response = await fetch('http://127.0.0.1:8787/' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'idempotency-key': randomUUID() },
    body: body ? JSON.stringify(body) : undefined
  });
  assert.equal(response.status, status, path + ' returned ' + response.status);
  return response.json();
}
assert.equal((await call('health/live', 200)).live, true);
const health = await call('health/ready', 200);
assert.equal(health.ready, true);
assert.equal(health.mode, 'postgres');
await call('v1/mandates', 401, undefined, randomUUID());
const agentId = 'image_check', resource = 'report:sample';
const mandate = await call('v1/mandates', 201, {
  principalId: 'test_owner', agentId, purpose: 'Validate the disposable image',
  resources: [resource], allowedActions: ['read'], deniedActions: ['delete'], maxUses: 1
});
const action = { agentId, resource, mandateId: mandate.id, action: 'read' };
assert.equal((await call('v1/authorize', 200, { ...action, action: 'delete' })).outcome, 'DENY');
const decision = await call('v1/authorize', 200, action);
assert.equal(decision.outcome, 'ALLOW');
const reserve = { decisionId: decision.id };
const attempt = await call('v1/action-attempts', 201, reserve);
assert.equal(attempt.status, 'RESERVED');
await call('v1/action-attempts', 409, reserve);
const digest = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
const completed = await call('v1/action-attempts/' + attempt.id + '/complete', 200, {
  tool: 'read', executionStatus: 'SUCCEEDED', inputHash: digest(action), outputHash: digest([10, 20])
});
assert.equal(completed.status, 'COMPLETED');
const receipt = await call('v1/receipts', 201, { actionAttemptId: attempt.id });
assert.equal((await call('v1/receipts/verify', 200, { receipt })).valid, true);
assert.equal((await call('v1/receipts/verify', 200, {
  receipt: { ...receipt, outputHash: digest([10, 21]) }
})).valid, false);
assert.equal((await call('v1/authorize', 200, action)).reasonCode, 'USE_LIMIT_REACHED');
console.log('Image smoke checks passed for UID 10001, PostgreSQL, authorization, one reservation and signed evidence.');
