import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReceiptSigner } from '../src/crypto/receipt-signer.js';
import { PostgresSigningKeyRegistry } from '../src/crypto/signing-key-registry.js';
import { rotationCandidate, rotateSigningKey } from '../src/crypto/signing-key-rotation.js';
import { applyMigrations } from '../src/store/postgres-migrations.js';
import { createPostgresPool, PostgresStore } from '../src/store/postgres-store.js';

function materials(tenantId, keyId) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    tenantId, environment:'test', keyId, ticket:'CHG-503', disposition:'RETIRE',
    publicKeyPem:publicKey.export({ type:'spki', format:'pem' }),
    privateKeyPem:privateKey.export({ type:'pkcs8', format:'pem' })
  };
}

test('rotation refuses missing, mismatched and unexpected key input without returning secrets', () => {
  const input = materials('ten_trial', 'key_first');
  assert.equal(Object.hasOwn(rotationCandidate(input), 'privateKeyPem'), false);
  for (const change of [
    { privateKeyPem:'' }, { publicKeyPem:input.privateKeyPem }, { keyId:'bad' }, { disposition:'delete' },
    { environment:'dev' }, { publicKeyPem:materials('ten_trial','key_other').publicKeyPem }
  ]) assert.throws(() => rotationCandidate({ ...input, ...change }));
});

test('PostgreSQL rotation binds the reviewed plan, serializes contenders and records one winner', {
  skip: !process.env.DATABASE_URL
}, async t => {
  const pool = await createPostgresPool({ connectionString:process.env.DATABASE_URL });
  t.after(() => pool.end());
  await applyMigrations(pool, { logger:{ log() {} } });
  const tenantId = 'ten_' + randomUUID();
  const owner = { tenantId, environment:'test' };
  await pool.query("INSERT INTO mandate.tenants VALUES ($1,'Rotation','ACTIVE',now(),now())", [tenantId]);
  const store = new PostgresStore(pool);
  const registry = new PostgresSigningKeyRegistry(pool, owner);
  const first = createReceiptSigner({ keyId:'key_initial' });
  const payload = { test:true };
  const signature = first.signPayload(payload);
  await registry.registerActive({ ...first, bootstrapOnly:true });
  const candidates = ['key_new_a','key_new_b'].map(id => rotationCandidate(materials(tenantId, id)));
  await assert.rejects(registry.registerActive({ ...candidates[0], bootstrapOnly:true }), /ROTATION_REQUIRED/);
  const plans = await Promise.all(candidates.map(c => rotateSigningKey(store,c)));
  assert.equal(await registry.verifyActiveSigner(first), true);
  await assert.rejects(rotateSigningKey(store,candidates[1],plans[0].confirmation), /PLAN_CHANGED/);
  const results = await Promise.allSettled(candidates.map((c,i) => rotateSigningKey(store,c,plans[i].confirmation)));
  const winners = results.filter(r => r.status === 'fulfilled');
  assert.equal(winners.length,1);
  const winner = winners[0].value;
  const events = await store.list('auditEvents',owner);
  assert.equal(events.length,1);
  assert.equal(events[0].id,winner.auditEventId);
  assert.equal((await store.list('outboxMessages',owner))[0].auditEventId,events[0].id);
  assert.equal(await registry.verifyActiveSigner(first),false);
  assert.equal(await registry.verifyPayload({ ...first, payload, signature }),true);
  await assert.rejects(registry.registerActive({ ...first, bootstrapOnly:true }), /RETIRED/);
  const stale = candidates.findIndex(c => c.keyId !== winner.keyId);
  await assert.rejects(rotateSigningKey(store,candidates[stale],plans[stale].confirmation), /PLAN_CHANGED/);

  const dir = mkdtempSync(join(tmpdir(),'rotate-'));
  t.after(() => rmSync(dir, { force:true, recursive:true }));
  const next = materials(tenantId,'key_recovery');
  writeFileSync(join(dir,'key'),next.privateKeyPem,{ mode:0o600 });
  writeFileSync(join(dir,'pub'),next.publicKeyPem);
  const env = { ...process.env, MANDATE_TENANT_ID:tenantId, MANDATE_ENVIRONMENT:'test',
    MANDATE_NEXT_KEY_ID:next.keyId, MANDATE_ROTATION_TICKET:'INC-501', MANDATE_PREVIOUS_KEY_ACTION:'REVOKE',
    MANDATE_NEXT_PUBLIC_KEY_FILE:join(dir,'pub'), MANDATE_NEXT_PRIVATE_KEY_FILE:join(dir,'key') };
  const run = (...args) => JSON.parse(execFileSync(process.execPath,['scripts/rotate-signing-key.js',...args],{env}));
  const preview = run();
  assert.equal(preview.applied,false);
  assert.equal(preview.previousKeyId,winner.keyId);
  assert.equal(run('--apply',preview.confirmation).applied,true);
  const discoverable = await registry.listDiscoverable();
  assert.ok(!discoverable.some(k => k.keyId === winner.keyId));
  assert.equal(discoverable.find(k => k.status === 'ACTIVE').keyId,next.keyId);
  assert.equal(await registry.verifyActiveSigner(createReceiptSigner(next)),true);
  assert.doesNotMatch(JSON.stringify(await store.list('auditEvents',owner)),/BEGIN .*KEY/);
});
