import test from 'node:test';
import assert from 'node:assert/strict';
import { playground } from '../examples/playground/server.js';

test('local playground enforces origin and approval boundaries through receipt verification', async t => {
  const { server, origin } = await playground();
  t.after(() => server.close());
  const request = (command, source = origin) => fetch(origin + '/run/' + command, {
    method: 'POST', headers: { origin: source, 'x-playground': '1' }
  });
  async function run(command, phase) {
    const response = await request(command);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result.code));
    assert.equal(result.phase, phase);
    assert.doesNotMatch(JSON.stringify(result), /x-api-key|secretHash|privateKey/i);
    return result;
  }
  assert.equal((await request('export', 'https://other.invalid')).status, 403);
  assert.equal((await request('execute')).status, 409);
  assert.equal((await run('delete', 'DENY')).trace.at(-1).path, '/v1/authorize');
  await run('reset', 'READY');
  await run('export', 'PENDING');
  await run('approve-0', 'PENDING');
  assert.equal((await request('approve-0')).status, 409);
  await run('reject-1', 'REJECTED');
  assert.equal((await request('execute')).status, 409);
  await run('reset', 'READY');
  await run('export', 'PENDING');
  await run('approve-1', 'PENDING');
  await run('approve-2', 'APPROVED');
  const result = await run('execute', 'VERIFIED');
  assert.equal(result.trace.at(-1).response.valid, true);
  assert.equal((await request('execute')).status, 409);
});
