import test from 'node:test';
import assert from 'node:assert/strict';
import { withAdmission } from '../src/http/admission.js';

function response() {
  return {
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(payload) { this.body = payload; }
  };
}
const req = { url: '/v1/authorize', headers: {} };

test('admission bounds concurrency until the handler settles, even on error', async () => {
  const { promise, reject } = Promise.withResolvers();
  const serve = withAdmission(() => promise, { MANDATE_HTTP_MAX_ACTIVE: '1' });
  const a = response(), b = response();
  const first = serve(req, a);
  await serve(req, b);
  assert.equal(b.status, 429);
  reject(new Error('secret'));
  await first;
  assert.equal(a.status, 500);
  assert.doesNotMatch(a.body, /secret/);
  await serve(req, b);
  assert.equal(b.status, 500);
});

test('burst budget refills with elapsed time and ignores forwarded headers', async () => {
  let now = 0;
  const serve = withAdmission((_, res) => res.writeHead(204), { MANDATE_HTTP_REQUESTS_PER_SECOND: 2 }, () => now);
  const res = response();
  await serve(req, res);
  await serve(req, res);
  assert.equal(res.status, 204);
  now = 499;
  await serve({ ...req, headers: { 'x-forwarded-for': '127.0.0.1' } }, res);
  assert.equal(res.status, 429);
  assert.equal(res.headers['retry-after'], '1');
  now = 500;
  await serve(req, res);
  assert.equal(res.status, 204);
  assert.throws(() => withAdmission(() => {}, { MANDATE_HTTP_MAX_ACTIVE: '0' }));
  const guarded = withAdmission(() => assert.fail(), {});
  await guarded({ ...req, url: '//[' }, res);
  assert.equal(res.status, 400);
  await guarded({ ...req, headers: { 'content-length': '256001' } }, res);
  assert.equal(res.status, 413);
});

test('decision telemetry keeps private request attributes out of logs', async () => {
  const { createDecisionMetrics } = await import('../src/application/decision-metrics.js');
  const records = [];
  const metrics = createDecisionMetrics(record => records.push(record));
  for (const outcome of ['DENY', 'ALLOW', 'REQUIRE_APPROVAL', 'ALLOW']) {
    metrics.observe({ outcome, reasonCode: 'POLICY_SATISFIED', requestId: 'private', context: { token: 'private' } });
  }
  assert.deepEqual(metrics.snapshot().counts, { ALLOW: 2, DENY: 1, REQUIRE_APPROVAL: 1 });
  assert.equal(records.length, 4);
  assert.doesNotMatch(JSON.stringify(records), /private/);
});
