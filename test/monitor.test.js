import test from 'node:test';
import assert from 'node:assert/strict';
import { createMonitor } from '../scripts/monitor.js';
import { renderActionAttemptExpiryMetrics } from '../src/application/action-attempt-expiry-health.js';
import { renderApprovalExpiryMetrics } from '../src/application/approval-expiry-health.js';
import { renderOutboxWorkerMetrics } from '../src/application/outbox-worker-health.js';
import { createApiHealth } from '../src/application/api-health.js';

function fixture() {
  let now = Date.now();
  const state = {};
  const workers = {
    'attempt-expiry': ['mandate-action-attempt-expiry', renderActionAttemptExpiryMetrics],
    'approval-expiry': ['mandate-approval-expiry', renderApprovalExpiryMetrics],
    outbox: ['mandate-outbox-worker', renderOutboxWorkerMetrics]
  };
  const sample = createMonitor({
    clock: () => now,
    read: async (host, port, path) => {
      if (state.down === host) throw Error('private failure details');
      const checkedAt = new Date(now).toISOString();
      if (host === 'api') {
        const api = createApiHealth({ mode: state.memory ? 'memory' : 'postgres', clock: () => new Date(now),
          pool: { query: async () => ({ rows: [{ observed_at:checkedAt, migration_ready:true }] }) } });
        return JSON.stringify(await api.readiness());
      }
      const [service, render] = workers[host];
      if (path === '/health/ready') return JSON.stringify({ checkedAt, status:'ready', service });
      const text = render({ snapshot: () => ({ lastSuccessAt: checkedAt, ...state }), readiness: () => ({ ready:true }) });
      return host === 'outbox' ? text + (state.inject ?? '') : text;
    }
  });
  return { sample, state, advance: ms => { now += ms; } };
}

test('monitor reads real metric formats, escalates sustained failures and clears recovered signals', async () => {
  const { sample, state, advance } = fixture();
  assert.equal((await sample()).ok, true);
  Object.assign(state, { hasStale:true, oldestOverdueSeconds:320, down:'api' });
  const first = await sample();
  assert.equal(first.ok, false);
  assert.ok(first.alerts.every(a => a.severity === 'pending'));
  assert.ok(!JSON.stringify(first).includes('private failure'));
  advance(120000);
  const { alerts } = await sample();
  assert.equal(alerts.filter(a => a.severity === 'page').length, 3);
  assert.equal(alerts.find(a => a.code === 'outbox.stale').severity, 'warn');
  advance(180000);
  assert.ok((await sample()).alerts.some(a => a.code === 'outbox.stale-critical' && a.severity === 'page'));
  Object.assign(state, { hasStale:false, oldestOverdueSeconds:0, down:null });
  assert.equal((await sample()).ok, true);
});

test('monitor rejects memory, stale and duplicate metrics, and pages immediately on a dead letter', async () => {
  const { sample, state } = fixture();
  Object.assign(state, { memory:true, lastSuccessAt:'2020-01-01', inject:'mandate_outbox_ready 1' });
  assert.deepEqual((await sample()).alerts.map(a => a.code), [
    'api.unready', 'approval-expiry.unready', 'attempt-expiry.unready', 'outbox.metrics-invalid'
  ]);
  delete state.lastSuccessAt;
  Object.assign(state, { memory:false, inject:'' });
  assert.equal((await sample()).ok, true);
  Object.assign(state, { deadLetteredTotal:1, hasDeadLetter:true });
  assert.deepEqual((await sample()).alerts.map(a => a.severity), ['page','page']);
  assert.equal((await sample()).alerts[0].code, 'outbox.dead-letter');
});
