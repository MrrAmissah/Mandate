import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createReceiptSigner } from '../src/crypto/receipt-signer.js';
import { databaseTransport } from '../src/store/database-transport.js';
import { createRuntime } from '../src/runtime.js';

function keys(type = 'ed25519') {
  return generateKeyPairSync(type, {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
}

test('signer refuses incomplete, mismatched and non-Ed25519 key pairs', () => {
  const { privateKey, publicKey } = keys();
  const other = keys('ed448');
  for (const [privateKeyPem, publicKeyPem] of [
    [privateKey, undefined], [undefined, publicKey], [privateKey, keys().publicKey],
    [other.privateKey, other.publicKey]
  ]) assert.throws(() => createReceiptSigner({ privateKeyPem, publicKeyPem }));
  const signer = createReceiptSigner({ privateKeyPem: privateKey, publicKeyPem: publicKey });
  assert.equal(signer.verifyPayload({}, signer.signPayload({})), true);
});

test('runtime refuses weak bootstrap credentials, unknown scopes and missing tenant', async () => {
  const { privateKey, publicKey } = keys();
  const base = { MANDATE_STORE: 'postgres', MANDATE_ENVIRONMENT: 'live', MANDATE_KEY_ID: 'key_live',
    MANDATE_API_KEY: 'a'.repeat(40), MANDATE_API_SCOPES: 'mandates:read', MANDATE_TENANT_ID: 'ten_live',
    MANDATE_PRIVATE_KEY_PEM: privateKey, MANDATE_PUBLIC_KEY_PEM: publicKey };
  for (const [bad, message] of [
    [{ MANDATE_API_KEY: 'replace-with-a-long-random-secret' }, /randomly generated/],
    [{ MANDATE_API_KEY: 'example' }, /randomly generated/],
    [{ MANDATE_TENANT_ID: undefined }, /tenant ID/],
    [{ MANDATE_API_SCOPES: 'unknown' }, /Unknown live API scope/]
  ]) await assert.rejects(createRuntime({ env: { ...base, ...bad } }), message);
});

test('PostgreSQL rejects TLS downgrades and URL overrides across consumers', () => {
  const remote = 'postgresql://user:secret@db.example/mandate';
  assert.throws(() => databaseTransport(remote, false), /require/);
  for (const param of ['ssl=false', 'sslmode=disable', 'sslmode=no-verify', 'host=localhost',
    'sslmode=verify-full&sslmode=disable', 'sslcert=file', 'password=other', 'options=unsafe']) {
    assert.throws(() => databaseTransport(remote + '?' + param, true), /Only application_name/);
  }
  const config = databaseTransport(remote + '?sslmode=verify-full', false);
  assert.equal(config.ssl.rejectUnauthorized, true);
  assert.equal(config.ssl.checkServerIdentity('other.example', { subjectaltname: 'DNS:other.example' }).code,
    'ERR_TLS_CERT_ALTNAME_INVALID');
  assert.equal(config.connectionString, remote);
  assert.equal(databaseTransport('postgresql://127.0.0.1/db', false).ssl, false);
});

test('serialization failures release clients and queue entries before a later request', async () => {
  const { PostgresStore } = await import('../src/store/postgres-store.js');
  let active = 0, attempts = 0;
  const pool = { async connect() {
    assert.equal(active, 0);
    active++;
    return { async query() {}, release() { active--; } };
  } };
  const store = new PostgresStore(pool, { maximumTransactionAttempts: 2 });
  const scope = { authorizationKey: 'example' };
  const first = store.transaction(async () => {
    attempts++;
    throw Object.assign(new Error('private'), { code: '40001' });
  }, scope);
  const second = store.transaction(async () => 'ok', scope);
  await assert.rejects(first, { status: 503, code: 'TRANSACTION_BUSY' });
  assert.equal(attempts, 2);
  assert.equal(await second, 'ok');
  assert.equal(active, 0);
  assert.equal(store.authorizationQueues.size, 0);
});

test('internal error logs omit SQL detail and stack traces', async t => {
  const { logInternalError } = await import('../src/http/utils.js');
  const calls = [];
  t.mock.method(console, 'error', value => calls.push(JSON.parse(value)));
  logInternalError({ code: 'secret', detail: 'sensitive row', stack: 'private' }, 'req_test');
  assert.deepEqual(calls, [{ event: 'api.internal_error', requestId: 'req_test', category: 'UNEXPECTED' }]);
});
