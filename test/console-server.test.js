import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import { startConsole } from '../examples/console/server.js';

test('console limits access to local commands and consumes a revision once', async t => {
  const { server, origin } = await startConsole();
  t.after(() => server.close());
  function call(path, headers = {}, body) {
    return new Promise((resolve, reject) => {
      const req = request(origin + path, { method: body ? 'POST' : 'GET', headers }, async res => {
        let text = '';
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode, headers: res.headers, text });
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const initial = await call('/state');
  assert.equal(initial.status, 200);
  assert.equal(initial.headers['cache-control'], 'no-store');
  assert.match(initial.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await call('/state', { host: 'example.org' })).status, 403);
  assert.equal((await call('/session.js')).status, 403);
  const revision = JSON.parse(initial.text).revision;
  const headers = { 'content-type': 'application/json', 'x-console-revision': revision };
  const reset = '{"type":"reset"}';
  assert.equal((await call('/commands', headers, reset)).status, 403);
  assert.equal((await call('/commands', { ...headers, origin: 'https://example.org' }, reset)).status, 403);
  headers.origin = origin;
  assert.equal((await call('/commands', headers, '{"type":"execute"}')).status, 400);
  const send = () => call('/commands', headers, reset);
  const pair = await Promise.all([send(), send()]);
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 409]);
  assert.notEqual(JSON.parse(pair.find(r => r.status === 200).text).revision, revision);
  assert.equal((await send()).status, 409);
});
