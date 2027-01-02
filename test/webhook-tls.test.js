import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import https from 'node:https';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deliverWebhook, verifyWebhook } from '../src/webhooks/transport.js';

const host = 'hooks.mandate.test';

function ephemeralIdentity() {
  const directory = mkdtempSync(join(tmpdir(), 'mandate-https-'));
  const keyPath = join(directory, 'key.pem');
  try {
    const cert = execFileSync('openssl', [
      'req', '-new', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', keyPath, '-days', '1', '-sha256', '-subj', '/CN=' + host,
      '-addext', 'subjectAltName=DNS:' + host, '-addext', 'extendedKeyUsage=serverAuth'
    ], { timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { key: readFileSync(keyPath), cert };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('webhook transport authenticates a real local HTTPS receiver and signs exact wire bytes', async t => {
  const identity = ephemeralIdentity();
  const secret = randomBytes(32);
  const received = [];
  const server = https.createServer(identity, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const authentic = verifyWebhook({ headers: req.headers, secret, body });
    received.push({
      sni: req.socket.servername, host: req.headers.host, method: req.method,
      path: req.url, tls: req.socket.getProtocol(), body, authentic,
      id: req.headers['x-mandate-id'],
      modified: verifyWebhook({ headers: req.headers, secret, body: Buffer.concat([body, Buffer.from(' ')]) })
    });
    if (!authentic) res.writeHead(401);
    else if (req.url === '/redirect') res.writeHead(307, { location: '/inbox' });
    else if (req.url === '/unavailable') res.writeHead(503);
    else res.writeHead(204);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  // Only this test's DNS answer and socket address are synthetic. Preserve the
  // production SNI, Host, TLS checks, request stream and raw HTTP response.
  const localPort = server.address().port;
  const realRequest = https.request;
  const lookup = t.mock.method(Resolver.prototype, 'resolve4', async () => ['8.8.8.8']);
  let trustFixture = true;
  const route = t.mock.method(https, 'request', (options, handler) => {
    assert.equal(options.hostname, '8.8.8.8');
    assert.equal(options.port, 443);
    assert.equal(options.rejectUnauthorized, true);
    return realRequest({
      ...options, hostname: '127.0.0.1', port: localPort,
      ca: trustFixture ? identity.cert : []
    }, handler);
  });
  const body = Buffer.from('{"event":"approval.decided","label":"résumé"}\n');
  const send = (path = '/inbox', overrides = {}) => deliverWebhook({
    url: 'https://' + host + path, id: 'evt_tls_1', secret, body, ...overrides
  });
  assert.deepEqual(await send(), { statusCode: 204 });
  assert.equal(lookup.mock.calls[0].arguments[0], host + '.');
  assert.match(received[0].tls, /^TLSv1\.[23]$/);
  assert.deepEqual(received[0], {
    sni: host, host, method: 'POST', path: '/inbox', tls: received[0].tls,
    body, authentic: true, id: 'evt_tls_1', modified: false
  });

  await assert.rejects(send('/inbox', { secret: randomBytes(32) }), { code: 'WEBHOOK_HTTP_401' });
  assert.equal(received[1].authentic, false);
  await assert.rejects(send('/redirect'), { code: 'WEBHOOK_HTTP_307' });
  await assert.rejects(send('/unavailable'), { code: 'WEBHOOK_HTTP_503' });
  assert.equal(received.length, 4);

  await assert.rejects(send('/inbox', { url: 'https://other.mandate.test/inbox' }),
    { code: 'WEBHOOK_NETWORK_FAILURE' });
  trustFixture = false;
  await assert.rejects(send(), { code: 'WEBHOOK_NETWORK_FAILURE' });
  assert.equal(received.length, 4, 'untrusted TLS connections must send no HTTP data');
  lookup.mock.mockImplementation(async () => ['127.0.0.1']);
  await assert.rejects(send(), { code: 'WEBHOOK_UNSAFE_DESTINATION' });
  assert.equal(route.mock.callCount(), 6, 'loopback DNS must fail before the socket adapter');
});
