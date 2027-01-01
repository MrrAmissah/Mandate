import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Resolver } from 'node:dns/promises';
import https from 'node:https';
import { createHmac } from 'node:crypto';
import { deliverWebhook, signWebhook, validateWebhookUrl, verifyWebhook } from '../src/webhooks/transport.js';

const options = {
  url: 'https://Hooks.example.com:443/mandate/inbox',
  secret: 'abcdefgh'.repeat(4), id: 'evt_1234', body: '{"event":"approved","name":"Ü"}'
};

test('webhook signatures authenticate the exact wire bytes, delivery ID, version and time', t => {
  const epoch = 1800000000;
  const clock = t.mock.method(Date, 'now', () => epoch * 1000);
  const headers = signWebhook(options);
  const digest = createHmac('sha256', options.secret).update('v1.evt_1234.1800000000.' + options.body).digest('hex');
  assert.equal(headers['x-mandate-signature'], 'v1=' + digest);
  const verify = (changes = {}) => verifyWebhook({ ...options, headers, ...changes });
  assert.equal(verify({ body: Buffer.from(options.body) }), true);
  const fetchHeaders = new Headers(headers);
  assert.equal(verify({ headers: fetchHeaders }), true);
  fetchHeaders.append('X-Mandate-ID', options.id);
  assert.equal(verify({ headers: fetchHeaders }), false);
  assert.equal(verify({ headers: Object.create(headers) }), false);
  assert.equal(verifyWebhook(null), false);
  for (const alter of [
    { body: options.body + ' ' }, { secret: 'x'.repeat(32) },
    { headers: { ...headers, 'x-mandate-id': 'evt_456' } },
    { headers: { ...headers, 'x-mandate-timestamp': String(epoch + 1) } },
    { headers: { ...headers, 'x-mandate-signature': 'v2=' + digest } },
    { headers: { ...headers, 'x-mandate-signature': ['v1=' + digest] } },
    { headers: { ...headers, 'x-mandate-id': 'evt_1234, evt_1234' } },
    { headers: {} }
  ]) assert.equal(verify(alter), false);
  for (const seconds of [-301, -300, 300, 301]) {
    clock.mock.mockImplementation(() => (epoch + seconds) * 1000);
    assert.equal(verify(), Math.abs(seconds) === 300);
  }
});

test('webhook destination and envelope validation fail before DNS', async t => {
  const lookup = t.mock.method(Resolver.prototype, 'resolve4', async () => []);
  assert.equal(validateWebhookUrl(options.url), 'https://hooks.example.com/mandate/inbox');
  for (const url of [
    'http://hooks.example.com', 'https://10.0.0.1', 'https://0x7f.1', 'https://[::1]',
    'https://localhost', 'https://x.internal', 'https://-bad.example.com', 'https://x.test.',
    'https://x.test:3000', 'https://@x.test', 'https://user:key@x.test', 'https://x.test/?',
    'https://x.test/#', 'https://x.test//next', 'https://x.test/../next', 'https://x.test/%2f',
    'https://x.test/\r\n'
  ]) await assert.rejects(deliverWebhook({ ...options, url }), { code: 'WEBHOOK_INVALID_URL' });
  for (const change of [{ id: 'a.b' }, { secret: 'weak' }, { secret: 'ü'.repeat(65) },
    { body: Buffer.alloc(262145) }, { body: '' }, { timeoutMs: 0 }, { timeoutMs: 30001 }, { signal: {} }]) {
    await assert.rejects(deliverWebhook({ ...options, ...change }));
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test('webhook delivery rejects mixed DNS sets and filters special IPv4 destinations', async t => {
  const post = t.mock.method(https, 'request', () => { throw Error('unexpected'); });
  const lookup = t.mock.method(Resolver.prototype, 'resolve4', async () => []);
  for (const ip of ['0.0.0.0', '127.0.0.1', '100.64.0.1', '169.254.169.254', '168.63.129.16',
    '10.0.0.1', '172.31.255.255', '192.168.10.2', '198.19.1.2', '192.0.2.1', '224.0.0.1', '::1']) {
    lookup.mock.mockImplementation(async () => ['8.8.8.8', ip]);
    await assert.rejects(deliverWebhook(options), { code: 'WEBHOOK_UNSAFE_DESTINATION' });
  }
  lookup.mock.mockImplementation(async () => { throw Error('sensitive hostname'); });
  await assert.rejects(deliverWebhook(options), { message: 'WEBHOOK_DNS_FAILURE' });
  assert.equal(post.mock.callCount(), 0);
});

test('webhook delivery pins the validated address, preserves TLS identity and never follows redirects', async t => {
  const lookup = t.mock.method(Resolver.prototype, 'resolve4', async () => ['8.8.8.8']);
  let received;
  let statusCode = 204;
  const post = t.mock.method(https, 'request', (config, respond) => Object.assign(new EventEmitter(), {
    writableFinished: true,
    end(body) {
      received = { config, body };
      respond({ statusCode, headers: { location: 'https://evil.example.com/' }, destroy() {} });
    },
    destroy() {}
  }));
  assert.deepEqual(await deliverWebhook(options), { statusCode: 204 });
  const { config, body } = received;
  assert.deepEqual(lookup.mock.calls[0].arguments, ['hooks.example.com.']);
  assert.equal(config.hostname, '8.8.8.8');
  assert.equal(config.servername, 'hooks.example.com');
  assert.equal(config.headers.host, config.servername);
  assert.equal(config.headers['content-length'], Buffer.byteLength(options.body));
  assert.equal(config.rejectUnauthorized, true);
  assert.equal(config.agent, false);
  assert.equal(config.method, 'POST');
  assert.equal(config.path, '/mandate/inbox');
  assert.equal(verifyWebhook({ secret: options.secret, body, headers: config.headers }), true);
  for (statusCode of [301, 401, 503]) {
    await assert.rejects(deliverWebhook(options), { code: 'WEBHOOK_HTTP_' + statusCode });
  }
  assert.equal(post.mock.callCount(), 4);
  assert.equal(lookup.mock.callCount(), 4);
});

test('webhook rejects an early acknowledgement and redacts errors from the socket', async t => {
  t.mock.method(Resolver.prototype, 'resolve4', async () => ['8.8.8.8']);
  let early = true;
  const destroy = t.mock.fn();
  t.mock.method(https, 'request', (_, respond) => Object.assign(new EventEmitter(), {
    writableFinished: false,
    end() {
      if (early) respond({ statusCode: 202, destroy() {} });
      else this.emit('error', new Error(options.secret));
    },
    destroy
  }));
  await assert.rejects(deliverWebhook(options), { code: 'WEBHOOK_INCOMPLETE_UPLOAD' });
  early = false;
  await assert.rejects(deliverWebhook(options), { message: 'WEBHOOK_NETWORK_FAILURE' });
  assert.equal(destroy.mock.callCount(), 2);
});

test('webhook cancellation and deadlines cover DNS and stalled requests', async t => {
  let release;
  const lookup = t.mock.method(Resolver.prototype, 'resolve4', () => new Promise(resolve => { release = resolve; }));
  const destroy = t.mock.fn();
  const post = t.mock.method(https, 'request', () => Object.assign(new EventEmitter(), { end() {}, destroy }));
  await assert.rejects(deliverWebhook({ ...options, timeoutMs: 10 }), { code: 'WEBHOOK_TIMEOUT' });
  release(['8.8.8.8']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(post.mock.callCount(), 0);
  lookup.mock.mockImplementation(async () => ['8.8.8.8']);
  await assert.rejects(deliverWebhook({ ...options, timeoutMs: 10 }), { code: 'WEBHOOK_TIMEOUT' });
  assert.equal(destroy.mock.callCount(), 1);
  const controller = new AbortController();
  const send = () => deliverWebhook({ ...options, signal: controller.signal });
  const pending = send();
  controller.abort();
  await assert.rejects(pending, { code: 'WEBHOOK_ABORTED' });
  await assert.rejects(send(), { code: 'WEBHOOK_ABORTED' });
  assert.equal(post.mock.callCount(), 1);
});
