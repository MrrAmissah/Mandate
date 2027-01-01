import { ApprovalExpiryWorker } from '../src/application/approval-expiry-worker.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createStaticSigningKeyRegistry } from '../src/crypto/signing-key-registry.js';
import { createReceiptSigner } from '../src/crypto/receipt-signer.js';
import { createStoredApiKeyAuthenticator } from '../src/auth/authentication.js';
import { assertCredentialUsable, createApiCredentialRecord, hashApiKey, verifyApiKey } from '../src/auth/api-credentials.js';
import { createServerHandler } from '../src/http/server-handler.js';
import { MemoryStore } from '../src/store/memory-store.js';
import { PostgresStore, createPostgresPool } from '../src/store/postgres-store.js';
import { applyMigrations } from '../src/store/postgres-migrations.js';

async function exercise(t, postgres) {
  const owner = { tenantId: 'ten_' + randomUUID(), environment: 'test' };
  const store = postgres
    ? new PostgresStore(await createPostgresPool({ connectionString: process.env.DATABASE_URL, max: 8 }))
    : new MemoryStore(owner);
  if (postgres) {
    t.after(() => store.close());
    await applyMigrations(store.pool, { logger: { log() {} } });
  }
  const keys = {};
  for (const name of ['owner', 'alice', 'bob', 'carol', 'alias']) {
    keys[name] = randomUUID();
    const credential = createApiCredentialRecord({
      ...owner, name, id: 'key_' + name,
      scopes: name === 'owner' ? ['*'] : ['approvals:decide', 'approval_inbox:read']
    }, keys[name]);
    if (postgres) await store.ensureBootstrap({ ...owner, credential });
    else store.save('apiCredentials', owner, credential);
  }
  const signer = createReceiptSigner({ keyId: 'key_quorum' });
  const server = createServer(createServerHandler({
    store, signer, signingKeys: createStaticSigningKeyRegistry(signer),
    health: { liveness: () => ({}), readiness: () => ({ ready: true }) },
    authenticator: createStoredApiKeyAuthenticator({ store, hashApiKey, verifyApiKey, assertCredentialUsable })
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  async function call(path, body, user = 'owner', key = randomUUID()) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/v1/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-api-key': keys[user], 'idempotency-key': key },
      body: body ? JSON.stringify(body) : undefined
    });
    const value = await res.json();
    assert.ok(res.status < 500, path + ' ' + JSON.stringify(value.error));
    return value;
  }

  const group = await call('approver-groups', { name: 'Finance' });
  const ids = [];
  for (const name of ['alice', 'bob', 'carol']) {
    const actor = await call('approver-identities', { displayName: name, credentialId: 'key_' + name });
    ids.push(actor.id);
    assert.ok((await call('approver-groups/' + group.id + '/members', { approverId: actor.id })).id);
  }
  assert.ok((await call('approver-identities/' + ids[0] + '/bindings', { credentialId: 'key_alias' })).id);

  const policy = { groupId: group.id, approverIds: ids, requiredApprovals: 2 };
  const input = {
    principalId: 'principal', agentId: 'agent', purpose: 'Release report',
    resources: ['report'], allowedActions: ['release'], approvalRequiredActions: ['release']
  };
  const make = overrides => call('mandates', { ...input, approvalPolicy: { ...policy, ...overrides } });
  for (const requiredApprovals of [0, 4, 1.5, '2', null]) {
    assert.equal((await make({ requiredApprovals })).error.code, 'INVALID_REQUEST');
  }
  assert.equal((await make({ approverIds: [ids[0], ids[0]] })).error.code, 'INVALID_REQUEST');
  const mandate = await make();
  const request = { agentId: 'agent', mandateId: mandate.id, resource: 'report', action: 'release' };
  const create = (extra = {}) => call('approvals', {
    ...request, summary: 'Release', expiresAt: new Date(Date.now() + 60000).toISOString(),
    assignment: { type: 'GROUP', id: group.id }, ...extra
  });
  const vote = (id, who, key, decision = 'APPROVED') => call('approvals/' + id + '/decide', {
    decision, reason: 'Reviewed by ' + who,
    evidence: [{ type: 'TICKET', url: 'https://example.com/' + who }]
  }, who, key);
  const authorize = approvalId => call('authorize', { ...request, approvalId });
  const cancel = id => call('approvals/' + id + '/cancel', { reason: 'Cancelled by owner' });

  assert.equal((await create({ assignment: { type: 'APPROVER', id: ids[0] } })).error.code, 'APPROVAL_POLICY_MISMATCH');
  assert.equal((await create({ expiresAt: null })).error.code, 'INVALID_REQUEST');
  assert.equal((await create({ requiredApprovals: 1 })).error.code, 'INVALID_REQUEST');
  const expires = await create({ expiresAt: new Date(Date.now() + 1800).toISOString() });
  assert.equal((await vote(expires.id, 'alice')).status, 'PENDING');
  const context = { rows: 5, selection: { columns: ['id', 'total'], archived: false } };
  const { id } = await create({ context });
  assert.ok(id);
  if (postgres) {
    const update = sql => store.pool.query(
      'UPDATE mandate.approvals SET ' + sql + ' WHERE tenant_id=$1 AND environment=$2 AND id=$3',
      [owner.tenantId, owner.environment, id]);
    await assert.rejects(update("status='APPROVED', decided_at=now(), decided_by='fake', decided_by_approver_id='fake'"));
    await assert.rejects(update("context='{}'"), /immutable/);
    await assert.rejects(update('approval_policy=NULL'), /immutable/);
    const pending = await store.get('approvals', owner, id);
    const assignment = await call('approvals/' + id + '/assignment', null);
    const forged = {
      approverId: ids[0], credentialId: 'key_alice', assignmentId: assignment.id, decision: 'APPROVED',
      decidedAt: new Date().toISOString(), reason: null, evidence: []
    };
    const write = vote => store.transaction(tx => tx.save('approvals', owner, { ...pending, votes: [vote] }));
    await assert.rejects(write(forged), /matching active authority and audit/);
    await assert.rejects(write({ ...forged, evidence: [{ type: 'TICKET', url: 'https://example.com/?token=x' }] }),
      /evidence is invalid/);
  }
  const key = randomUUID();
  const first = await vote(id, 'alice', key);
  assert.equal(first.status, 'PENDING');
  assert.equal(first.approvalsReceived, 1);
  assert.equal(first.votes, undefined);
  assert.equal((await authorize(id)).outcome, 'REQUIRE_APPROVAL');
  assert.equal((await vote(id, 'alias')).error.code, 'APPROVAL_ALREADY_VOTED');
  assert.equal((await call('approval-inbox', null, 'alice')).data.length, 0);
  const item = await call('approval-inbox/' + id, null, 'bob');
  assert.deepEqual(item.context, context);
  assert.deepEqual((await call('approval-inbox', null, 'bob')).data.find(row => row.id === id).context, context);
  assert.equal(item.requiredApprovals, 2);
  assert.equal(item.approvalsReceived, 1);
  assert.equal(item.actionable, true);
  assert.equal((await call('approvals/' + id + '/reassign', { assignment: { type: 'GROUP', id: group.id } })).error.code, 'APPROVAL_POLICY_MISMATCH');
  const duplicate = await create();
  const sameActor = await Promise.all([vote(duplicate.id, 'alice'), vote(duplicate.id, 'alias')]);
  assert.equal(sameActor.filter(v => v.status === 'PENDING').length, 1);
  assert.equal(sameActor.filter(v => v.error?.code === 'APPROVAL_ALREADY_VOTED').length, 1);
  const race = await Promise.all(['bob','carol'].map(user => vote(id, user)));
  assert.equal(race.filter(x => x.status === 'APPROVED').length, 1);
  assert.equal(race.filter(x => x.error?.code === 'APPROVAL_ALREADY_DECIDED').length, 1);
  assert.deepEqual(await vote(id, 'alice', key), first);
  const durable = await store.get('approvals', owner, id);
  assert.equal(durable.votes.length, 2);
  assert.equal(durable.votes[0].reason, 'Reviewed by alice');
  assert.equal((await call('approvals/' + id, null)).votes, undefined);
  for (const changed of [{}, { ...context, rows: 6 },
    { ...context, selection: { columns: ['total', 'id'], archived: false } }]) {
    const denied = await call('authorize', { ...request, approvalId: id, context: changed });
    assert.equal(denied.outcome, 'REQUIRE_APPROVAL');
    assert.equal((await store.get('approvals', owner, id)).status, 'APPROVED');
    if (postgres) {
      await assert.rejects(store.pool.query(
        "UPDATE mandate.approvals SET status='CONSUMED', consumed_at=now(), consumed_by_decision_id=$1 WHERE id=$2",
        [denied.id, id]), /matching decision/);
    }
  }
  const matching = () => call('authorize', { ...request, approvalId: id,
    context: { selection: { archived: false, columns: ['id', 'total'] }, rows: 5 } });
  const outcomes = await Promise.all([matching(), matching()]);
  assert.equal(outcomes.filter(x => x.outcome === 'ALLOW').length, 1);
  const events = (await store.list('auditEvents', owner)).filter(e => e.objectId === id);
  for (const type of ['approval.vote_recorded','approval.decided']) {
    assert.equal(events.filter(e => e.type === type).length, 1);
  }
  if (postgres) {
    await assert.rejects(store.pool.query("UPDATE mandate.approvals SET votes='[]' WHERE id=$1", [id]), /vote/);
  }
  const veto = await create();
  await vote(veto.id, 'alice');
  assert.equal((await vote(veto.id, 'bob', undefined, 'REJECTED')).status, 'REJECTED');
  assert.equal((await authorize(veto.id)).outcome, 'REQUIRE_APPROVAL');
  const contested = await create();
  await vote(contested.id, 'alice');
  const results = await Promise.all([cancel(contested.id), vote(contested.id, 'bob')]);
  assert.equal(results.filter(r => r.status).length, 1);
  assert.ok(['CANCELLED', 'APPROVED'].includes((await store.get('approvals', owner, contested.id)).status));
  const wait = Date.parse(expires.expiresAt) - Date.now();
  if (wait >= 0) await new Promise(resolve => setTimeout(resolve, wait + 15));
  assert.equal((await vote(expires.id, 'bob')).error.code, 'APPROVAL_EXPIRED');
  const worker = new ApprovalExpiryWorker({ store, workerId: 'quorum-test', scope: owner });
  assert.equal((await worker.pollOnce()).status, 'EXPIRED');
  const expired = await store.get('approvals', owner, expires.id);
  assert.equal(expired.status, 'EXPIRED');
  assert.equal(expired.votes.length, 1);
  for (const n of [1, 3]) {
    const m = await make({ requiredApprovals: n });
    const a = await create({ mandateId: m.id });
    for (const [i, name] of ['alice', 'bob', 'carol'].slice(0, n).entries()) {
      assert.equal((await vote(a.id, name)).status, i + 1 === n ? 'APPROVED' : 'PENDING');
    }
  }
}
test('memory quorum HTTP contract', t => exercise(t, false));
test('PostgreSQL quorum HTTP contract and final vote races', { skip: !process.env.DATABASE_URL }, t => exercise(t, true));
