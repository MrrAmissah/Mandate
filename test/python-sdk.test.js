import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { assertCredentialUsable, createApiCredentialRecord, hashApiKey, verifyApiKey } from '../src/auth/api-credentials.js';
import { createStoredApiKeyAuthenticator } from '../src/auth/authentication.js';
import { createReceiptSigner } from '../src/crypto/receipt-signer.js';
import { createStaticSigningKeyRegistry } from '../src/crypto/signing-key-registry.js';
import { createRuntimeHandler } from '../src/http/runtime-handler.js';
import { MemoryStore } from '../src/store/memory-store.js';
test('Python SDK exercises the Mandate approval and receipt lifecycle', async t => {
  const owner = { tenantId: 'ten_example', environment: 'test' };
  const store = new MemoryStore(owner);
  function issueKey(name, scopes) {
    const secret = randomUUID();
    store.save('apiCredentials', owner, createApiCredentialRecord({
      ...owner, name, id: 'key_' + name, scopes
    }, secret));
    return secret;
  }
  const admin = issueKey('owner', ['mandates:write', 'approvers:write']);
  const agent = issueKey('agent', [
    'authorizations:write', 'approvals:write', 'action_attempts:write', 'receipts:write', 'receipts:read'
  ]);
  const reviewer = issueKey('reviewer', ['approvals:decide']);
  const signer = createReceiptSigner({ keyId: 'key_demo_signer' });
  const server = createServer(createRuntimeHandler({
    store, signer, signingKeys: createStaticSigningKeyRegistry(signer),
    authenticator: createStoredApiKeyAuthenticator({ store, hashApiKey, verifyApiKey, assertCredentialUsable })
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => server.close());
  await promisify(execFile)('python3', ['-B', 'lifecycle.py'], {
    timeout: 20000, cwd: fileURLToPath(new URL('../packages/python/', import.meta.url)),
    env: { PATH: process.env.PATH, FIXTURE_URL: base, OWNER: admin, AGENT: agent, REVIEWER: reviewer }
  });
});
