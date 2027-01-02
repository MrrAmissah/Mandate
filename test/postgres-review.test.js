import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createPostgresPool, PostgresStore } from '../src/store/postgres-store.js';
import { MemoryStore } from '../src/store/memory-store.js';

import assert from 'node:assert/strict';
import { request } from 'node:https';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { maintain } from '../src/review/maintenance.js';
import { createReviewServer } from '../src/review/server.js';
import { createApiCredential, revokeApiCredential } from '../src/auth/api-credentials.js';
import { createApproverIdentity, createApprovalAssignment, reassignApproval } from '../src/application/approval-operations.js';
import { createApprovalRequest } from '../src/domain/approvals.js';
import { createMandate } from '../src/domain/mandates.js';

async function exercise(t, store, ownership) {
  const cwd = mkdtempSync(join(tmpdir(), 'review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function issue(name) {
    execFileSync('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes',
      '-days','1','-subj','/CN=' + name,'-addext','subjectAltName=DNS:review.example',
      '-keyout',name + '.key','-out',name + '.pem'], { cwd, stdio: 'ignore' });
    return { key: readFileSync(join(cwd, name + '.key')), cert: readFileSync(join(cwd, name + '.pem')) };
  }
  const tls = issue('server'), client = issue('client'), unknown = issue('unknown');
  const fingerprint = new X509Certificate(client.cert).fingerprint256.replaceAll(':', '');
  const { credential } = createApiCredential({ ...ownership, name:'reviewer', scopes:['approval_inbox:read','approvals:decide'] });
  const admin = createApiCredential({ ...ownership, name:'owner', scopes:['approvers:write'] }).credential;
  const authentication = { ...ownership, credentialId:admin.id, scopes:admin.scopes };
  if (store.ensureBootstrap) await store.ensureBootstrap({ ...ownership, credential:admin });
  else store.save('apiCredentials', ownership, admin);
  await store.save('apiCredentials', ownership, credential);
  const identity = await store.transaction(view => createApproverIdentity({ view, ownership, authentication,
    input:{ displayName:'Alex', credentialId:credential.id } }));
  const mandate = createMandate({
    principalId:'principal_owner', agentId:'agent_ops', purpose:'Review deployment', resources:['web:stage'],
    allowedActions:['deploy'], approvalRequiredActions:['deploy'], validUntil:new Date(Date.now()+3600000).toISOString()
  });
  await store.save('mandates', ownership, mandate);
  const approval = createApprovalRequest({ mandateId:mandate.id, agentId:mandate.agentId, action:'deploy',
    resource:'web:stage', summary:'Review deployment', expiresAt:new Date(Date.now()+600000).toISOString() });
  await store.save('approvals', ownership, approval);
  const assignment = { type:'APPROVER', id:identity.id };
  await store.transaction(view => createApprovalAssignment({ view, ownership, approvalId:approval.id, assignment, authentication }));
  let now = Date.now();
  const origin = 'https://review.example';
  const binding = { ...ownership, fingerprint, credentialId:credential.id };
  const other = issue('other');
  const otherBinding = { ...binding, tenantId:'ten_other',
    fingerprint:new X509Certificate(other.cert).fingerprint256.replaceAll(':', '') };
  const manager = issue('manager'), standby = issue('standby'), recruit = issue('recruit');
  const controls = [[manager,'administrator'],[standby,'emergency'],[recruit,'reviewer']].map(([peer,role]) => ({
    ...ownership, environment:role === 'emergency' ? 'live' : ownership.environment,
    fingerprint:new X509Certificate(peer.cert).fingerprint256.replaceAll(':',''),
    role, name:'Operator ' + role, credentialId:'key_console_' + role + '_01'
  }));
  const config = { ...tls, store, origin, bindings:[binding,otherBinding,...controls],
    ca:[client.cert,unknown.cert,other.cert,manager.cert,standby.cert,recruit.cert], clock:()=>now };
  await assert.rejects(createReviewServer({ ...config, bindings:[binding,binding] }), /duplicate/);
  const server = await createReviewServer(config);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  function call(path, data, headers = {}, peer = client) {
    return new Promise((resolve,reject) => {
      const req = request({ host:'127.0.0.1',port:server.address().port,path,agent:false,servername:"review.example",ca:tls.cert,...peer,
        method:data ? 'POST':'GET',headers:{ host:'review.example',origin,'content-type':'application/json',...headers }
      }, res => {
        let text = '';
        res.on('data', c => { text += c; });
        res.on('end', () => resolve({ status:res.statusCode, text }));
      });
      req.on('error',reject);
      req.end(JSON.stringify(data));
    });
  }
  await assert.rejects(call('/inbox',undefined,{},{}));
  assert.equal((await call('/inbox',undefined,{},unknown)).status,403);
  assert.equal((await call('/inbox',undefined,{ host:'bad.example' })).status,403);
  assert.equal((await call('/')).status,200);
  assert.equal((await call('/inbox',undefined,{},other)).status,401);
  assert.equal((await call('/operators')).status,403);
  assert.equal((await call('/inbox',undefined,{},manager)).status,403);
  if (store.ensureBootstrap) {
    const change = (args) => store.transaction(view => maintain(view,{ ...ownership,reason:'SEC-101', ...args }));
    const extra = 'ten_' + randomUUID();
    const create = () => change({ tenantId:extra, action:'create', target:extra, name:'Secondary tenant' });
    assert.equal((await create()).objectId,extra);
    await assert.rejects(create());
    for (const op of controls.slice(0,2)) await change({ ...op,action:'bootstrap',target:op.credentialId });
    const control = async peer => {
      const response = await call('/operators',undefined,{},peer);
      assert.equal(response.status,200,response.text);
      assert.doesNotMatch(response.text,/secretHash|fingerprint|ten_other/);
      const state = JSON.parse(response.text);
      assert.equal(state.operators.length,peer === manager ? 1 : 0);
      return (action,target,headers={}) => call('/control',{ action,target,reason:'Incident SEC-101' },
        { 'x-review-token':state.token,...headers },peer);
    };
    const target = controls[2].credentialId;
    assert.equal((await (await control(manager))('suspend',ownership.tenantId)).status,403);
    assert.equal((await (await control(manager))('enroll',controls[1].credentialId)).status,403);
    const enroll = await control(manager);
    assert.equal((await enroll('enroll',target,{ origin:'https://other.example' })).status,403);
    const results = await Promise.all([enroll('enroll',target),enroll('enroll',target)]);
    assert.deepEqual(results.map(r=>r.status).sort(),[200,409],JSON.stringify(results));
    assert.equal((await call('/inbox',undefined,{},recruit)).status,200);
    assert.equal((await (await control(manager))('revoke',target)).status,200);
    assert.equal((await call('/inbox',undefined,{},recruit)).status,401);
    assert.equal((await (await control(manager))('enroll',target)).status,409);
    const stop = await (await control(standby))('suspend',ownership.tenantId);
    assert.equal(stop.status,200);
    assert.equal((await call('/inbox')).status,401);
    const live = { ...ownership,environment:'live' };
    const event = (await store.list('auditEvents',live)).find(e=>e.type==='console.suspend');
    assert.equal(event.id,JSON.parse(stop.text).eventId);
    await assert.rejects(change({ ...live,action:'resume',target:'aud_wrong' }));
    await change({ ...live,action:'resume',target:event.id });
    await assert.rejects(change({ ...live,action:'resume',target:event.id }));
    await change({ action:'offboard',target:controls[0].credentialId });
    assert.equal((await call('/operators',undefined,{},manager)).status,401);
  }
  async function load() {
    const r = await call('/inbox');
    assert.equal(r.status,200,r.text);
    assert.ok(!r.text.includes(credential.secretHash));
    const { items, token } = JSON.parse(r.text);
    assert.equal(items[0].id,approval.id);
    return (extra={}, headers={}) => call('/decision',{ id:approval.id,assignmentId:items[0].assignment.id,
      decision:'APPROVED',reason:'Checked the change',...extra },{ 'x-review-token':token,...headers });
  }
  if (!store.ensureBootstrap) {
    const revoked = await load();
    store.save('apiCredentials',ownership,revokeApiCredential(credential,'Offboarded'));
    assert.equal((await revoked()).status,401);
    store.save('apiCredentials',ownership,credential);
  }
  if (store.ensureBootstrap) {
    const pending = await load();
    const setStatus = status => store.pool.query('UPDATE mandate.tenants SET status=$2 WHERE id=$1', [ownership.tenantId,status]);
    await setStatus('SUSPENDED');
    assert.equal((await pending()).status,401);
    assert.equal((await call('/inbox')).status,401);
    await setStatus('ACTIVE');
  }
  const stale = await load();
  assert.equal((await stale({}, { origin:'https://elsewhere.example' })).status,403);
  await store.transaction(view => reassignApproval({ view, ownership, approval, input:{ assignment }, authentication }));
  assert.equal((await stale()).status,409);
  const expired = await load();
  now += 301000;
  assert.equal((await expired()).status,409);
  assert.equal((await (await load())({ tenantId:'ten_wrong' })).status,400);
  const old = await load();
  const vote = await load();
  assert.equal((await old()).status,409);
  const pair = await Promise.all([vote(),vote()]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[200,409], JSON.stringify(pair));
  assert.equal((await store.get('approvals',ownership,approval.id)).status,'APPROVED');
  assert.equal((await store.list('auditEvents',ownership)).filter(e=>e.type==='approval.decided').length,1);
  if (!store.ensureBootstrap) {
    store.save('apiCredentials',ownership,{ ...credential, scopes:['approval_inbox:read'] });
    assert.equal(JSON.parse((await call('/inbox')).text).token,null);
    store.save('apiCredentials',ownership,{ ...credential, scopes:['*'] });
    assert.equal((await call('/inbox')).status,403);
    store.save('apiCredentials',ownership,revokeApiCredential(credential,'Offboarded'));
    assert.equal((await call('/inbox')).status,401);
  }
}

test('review mTLS, read-only access, revocation, reassignment and single submission', t => {
  const ownership = { tenantId:'ten_review', environment:'test' };
  return exercise(t, new MemoryStore(ownership), ownership);
});

test('PostgreSQL isolates certificate administration, emergency recovery and single-vote evidence', { skip: !process.env.DATABASE_URL }, async t => {
  const store = new PostgresStore(await createPostgresPool({ connectionString: process.env.DATABASE_URL }));
  t.after(() => store.close());
  await exercise(t, store, { tenantId:'ten_' + randomUUID(), environment:'test' });
});
