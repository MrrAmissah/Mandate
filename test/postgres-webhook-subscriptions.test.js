import { OutboxDispatcher } from '../src/outbox/dispatcher.js';
import { PostgresOutboxQueue } from '../src/outbox/postgres-outbox-queue.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRuntime } from '../src/runtime.js';
import { createRuntimeHandler } from '../src/http/runtime-handler.js';
import { recordSecurityEvent } from '../src/application/security-events.js';
import { endpointId, webhookHandler } from '../src/webhooks/worker.js';
import { activeSubscription, DELIVERY } from '../src/webhooks/subscriptions.js';

const url = 'https://hooks.example.com/approvals';
const endpoint = endpointId(url);
const path = '/v1/webhook-subscriptions';

async function exercise(t, postgres) {
  const owner = { tenantId: 'ten_' + randomUUID(), environment: 'test' };
  const secret = randomUUID();
  const runtime = await createRuntime({ env: {
    MANDATE_TENANT_ID: owner.tenantId, MANDATE_API_KEY: secret, MANDATE_WEBHOOK_ENDPOINT_ID: endpoint,
    ...(postgres ? { DATABASE_URL: process.env.DATABASE_URL } : {})
  } });
  t.after(() => runtime.close());
  const server = createServer(createRuntimeHandler(runtime));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const call = async (suffix, body, status, key = randomUUID()) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + path + suffix, {
      method: body ? 'POST' : 'GET', headers: { 'x-api-key': secret, 'idempotency-key': key },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  };
  const input = { endpointId: endpoint };
  await call('', { ...input, url }, 400);
  await call('', { endpointId: 'whe_' + 'a'.repeat(64) }, 403);
  await call('', input, 400, '');
  const key = randomUUID();
  const row = await call('', input, 201, key);
  assert.deepEqual(await call('', input, 201, key), row);
  assert.deepEqual((await call('', undefined, 200)).active, row);
  await call('', input, 409);
  const view = runtime.store;
  assert.equal(await activeSubscription(view, { ...owner, environment: 'live' }), null);
  const write = transaction => recordSecurityEvent({
    transaction, ownership: owner, actorId: 'worker', requestId: 'req_approval_test',
    type: 'approval.requested', objectType: 'approval', objectId: 'apr_test',
    data: { note: 'private evidence' }
  });
  await assert.rejects(view.transaction(async tx => { await write(tx); throw new Error('rollback'); }), /rollback/);
  const event = await view.transaction(write);
  const messages = (await view.list('outboxMessages', owner)).filter(msg => msg.eventType === DELIVERY);
  assert.equal(messages.length, 1);
  const message = { ...owner, ...messages[0] };
  assert.equal(message.auditEventId, event.id);
  const { items } = await call('/' + row.id + '/deliveries', undefined, 200);
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'PENDING');
  assert.equal(items[0].payload, undefined);
  const sent = [];
  const config = { ...owner, view, url, secret: randomUUID(), send: async data => sent.push(data) };
  const handler = webhookHandler(config);
  await handler(message.payload, message);
  await handler(message.payload, { ...message, id: 'out_replay' });
  assert.equal(sent[0].id, event.id);
  assert.deepEqual(sent[0], sent[1]);
  assert.doesNotMatch(sent[0].body, /private evidence|req_approval_test/);
  await assert.rejects(handler(message.payload, { ...message, tenantId: 'ten_other' }), /INVALID_MESSAGE/);
  await assert.rejects(webhookHandler({ ...config, url: url + '/other' })(message.payload, message), /DESTINATION_CHANGED/);
  if (postgres) {
    const queue = new PostgresOutboxQueue(view.pool);
    const observed = [];
    const retryHandler = webhookHandler({
      ...config, send: async input => {
        observed.push(input.id);
        if (observed.length === 1) throw Object.assign(new Error(), { code: 'WEBHOOK_TIMEOUT' });
      }
    });
    const worker = new OutboxDispatcher({
      queue, scope: owner, workerId: 'webhook-test', handlers: { [DELIVERY]: retryHandler },
      baseDelayMs: 1, now: () => queue.databaseNow()
    });
    assert.equal((await worker.pollOnce()).kind, 'RETRY_SCHEDULED');
    await view.pool.query('SELECT pg_sleep(0.01)');
    assert.equal((await worker.pollOnce()).kind, 'PROCESSED');
    assert.deepEqual(observed, [event.id, event.id]);
    const history = await call('/' + row.id + '/deliveries', undefined, 200);
    assert.equal(history.items[0].attemptCount, 2);
    assert.equal(history.items[0].status, 'PROCESSED');
  }
  await call('/' + row.id + '/disable', {}, 200);
  assert.equal((await call('', undefined, 200)).active, null);
  if (postgres) {
    await assert.rejects(view.pool.query('UPDATE mandate.webhook_subscriptions SET disabled_at=null WHERE id=$1', [row.id]), /disabled once/);
  }
  await call('', input, 201);
  await assert.rejects(handler(message.payload, message), /SUBSCRIPTION_DISABLED/);
  assert.equal(sent.length, 2);
}

test('webhook activation, atomic notification and revocation', t => exercise(t, false));
test('PostgreSQL webhook activation, atomic notification and revocation', { skip: !process.env.DATABASE_URL }, t => exercise(t, true));
