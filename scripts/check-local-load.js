// Default to a fresh memory store. PostgreSQL mode is reserved for the
// disposable loopback cluster initialized by scripts/verify-local.sh.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createRuntime } from '../src/runtime.js';
import { createServerHandler } from '../src/http/server-handler.js';
import { withAdmission } from '../src/http/admission.js';
import { createDecisionMetrics } from '../src/application/decision-metrics.js';

const apiKey = randomUUID();
const postgres = process.argv[2] === '--postgres';
const env = { MANDATE_API_KEY: apiKey, MANDATE_STORE: 'memory' };
if (postgres) {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(url.hostname === '127.0.0.1' && url.pathname === '/mandate' && !url.search && url.username === 'mandate');
  Object.assign(env, { MANDATE_STORE: 'postgres', DATABASE_URL: url.href,
    MANDATE_TENANT_ID: 'ten_load_' + randomUUID(), MANDATE_DATABASE_SSL: 'true' });
}
const runtime = await createRuntime({ env });
const metrics = createDecisionMetrics(() => {});
const server = createServer(withAdmission(createServerHandler({ ...runtime, decisionMetrics: metrics }), {
  MANDATE_HTTP_REQUESTS_PER_SECOND: 1000, MANDATE_HTTP_MAX_ACTIVE: 32
}));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
async function post(path, body) {
  const response = await fetch(origin + '/v1/' + path, {
    method: 'POST', signal: AbortSignal.timeout(10000), redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'idempotency-key': randomUUID() },
    body: JSON.stringify(body)
  });
  assert.equal(response.ok, true, 'HTTP ' + response.status);
  return response.json();
}
try {
  const mandate = await post('mandates', {
    agentId: 'agent_report', principalId: 'owner', purpose: 'Check burst behavior',
    resources: ['report'], allowedActions: ['read', 'export'], deniedActions: ['delete'],
    approvalRequiredActions: ['export'], maxUses: 100
  });
  const latencies = [];
  const start = performance.now();
  const outcomes = { read: 'ALLOW', delete: 'DENY', export: 'REQUIRE_APPROVAL' };
  await Promise.all(Array.from({ length: 12 }, async (_, n) => {
    const action = Object.keys(outcomes)[n % 3];
    for (let i = 0; i < 15; i++) {
      const before = performance.now();
      const decision = await post('authorize', { mandateId: mandate.id, agentId: mandate.agentId, resource: 'report', action });
      assert.equal(decision.outcome, outcomes[action]);
      latencies.push(performance.now() - before);
    }
  }));
  latencies.sort((a, b) => a - b);
  const { counts } = metrics.snapshot();
  assert.deepEqual(counts, { ALLOW: 60, DENY: 60, REQUIRE_APPROVAL: 60 });
  console.log(JSON.stringify({ mode: 'loopback-' + runtime.mode, concurrency: 12, counts,
    durationMs: Math.round(performance.now() - start), p95Ms: Math.ceil(latencies[170]) }));
} finally {
  server.close();
  await once(server, 'close');
  await runtime.close();
}
