import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRuntime } from '../src/runtime.js';
import { createApiCredential } from '../src/auth/api-credentials.js';
import { applyMigrations } from '../src/store/postgres-migrations.js';
import { createPostgresPool } from '../src/store/postgres-store.js';

test('runtime binds stored credentials to its signing domain and rejects bootstrap drift',
  { skip: !process.env.DATABASE_URL }, async t => {
    const pool = await createPostgresPool({ connectionString: process.env.DATABASE_URL });
    t.after(() => pool.end());
    await applyMigrations(pool, { logger: { log() {} } });
    const tenantId = 'ten_' + randomUUID();
    const env = { DATABASE_URL: process.env.DATABASE_URL, MANDATE_TENANT_ID: tenantId,
      MANDATE_API_KEY: randomUUID(), MANDATE_API_SCOPES: 'mandates:read' };
    const runtime = await createRuntime({ env });
    t.after(() => runtime.close());
    const authenticate = key => runtime.authenticator.authenticate(key);
    assert.equal((await authenticate(env.MANDATE_API_KEY)).tenantId, tenantId);
    for (const override of [{ MANDATE_API_KEY: randomUUID() }, { MANDATE_API_SCOPES: 'mandates:write' }]) {
      await assert.rejects(createRuntime({ env: { ...env, ...override } }), /persisted authority/);
    }
    const login = await authenticate(env.MANDATE_API_KEY);
    assert.deepEqual(login.scopes, ['mandates:read']);
    const other = 'ten_' + randomUUID();
    await pool.query("INSERT INTO mandate.tenants VALUES ($1,'Other','ACTIVE',now(),now())", [other]);
    for (const scope of [{ tenantId: other, environment: 'test' }, { tenantId, environment: 'live' }]) {
      const { secret, credential } = createApiCredential({ ...scope, name: 'Other', scopes: ['mandates:read'] });
      await runtime.store.save('apiCredentials', scope, credential);
      await assert.rejects(authenticate(secret), { code: 'UNAUTHORIZED' });
      assert.equal((await runtime.store.findCredentialBySecretHash(credential.secretHash)).lastUsedAt, null);
    }
    const row = await runtime.store.get('apiCredentials', login, login.credentialId);
    await pool.query("UPDATE mandate.api_credentials SET scopes=ARRAY['mandates:write'] WHERE tenant_id=$1 AND environment='test'", [tenantId]);
    assert.equal(await runtime.store.markCredentialUsed(row), false);
    await pool.query("UPDATE mandate.tenants SET status='SUSPENDED' WHERE id=$1", [tenantId]);
    await assert.rejects(authenticate(env.MANDATE_API_KEY), { code: 'UNAUTHORIZED' });
    await assert.rejects(createRuntime({ env }), /inactive/);
  });
