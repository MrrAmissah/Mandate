import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deploymentScope, evidenceSample } from '../scripts/monitor-evidence.js';
import { qualify, required } from '../scripts/qualify.js';
import { apiHealthContract } from '../src/application/api-health.js';
import { DATABASE_ROLE_POLICY_VERSION } from '../src/deployment/database-role-policy.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'mandate-review-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = join(dir,'trusted.pem');
  writeFileSync(key, publicKey.export({ type:'spki', format:'pem' }));
  const scope = { target:'isolated-test', commit:'a'.repeat(40), image:'sha256:' + 'b'.repeat(64) };
  const checkedAt = new Date(Date.now() - 10000).toISOString();
  const promotion = join(dir,'fresh.json');
  function sample(fields = {}) {
    const report = evidenceSample({ event:'mandate.monitor', ok:true, alerts:[],
      checkedAt:new Date().toISOString() }, scope, 'promotion');
    writeFileSync(promotion, JSON.stringify({ ...report, ...fields }));
  }
  sample();
  const index = { schema:'mandate.release.v2', ...scope, operator:'builder', reviewer:'alice',
    reviewedAt:checkedAt, migration:apiHealthContract.requiredMigration, rolePolicy:DATABASE_ROLE_POLICY_VERSION,
    verdict:'approved', unresolved:0, lossSeconds:0, rpoSeconds:0, restoreSeconds:12, rtoSeconds:15, evidence:{} };
  function record(name, fields = {}) {
    const body = JSON.stringify({
      ...(name === 'monitor' ? { ...scope, phase:'review', event:'mandate.monitor', ok:true, alerts:[] } :
        { ...scope, check:name, passed:true, artifactDigest:'sha256:' + 'c'.repeat(64) }), checkedAt, ...fields
    });
    index.evidence[name] = createHash('sha256').update(body).digest('hex');
    writeFileSync(join(dir,name + '.json'), body);
  }
  function approve(fields = {}) {
    const bytes = Buffer.from(JSON.stringify({ ...index, ...fields }));
    writeFileSync(join(dir,'index.json'), bytes);
    writeFileSync(join(dir,'index.sig'), sign(null, bytes, privateKey));
  }
  for (const name of required) record(name);
  approve();
  return { dir, args:[dir,key,scope.target,scope.commit,scope.image,index.reviewer,promotion], record, approve, sample, checkedAt };
}

test('release evidence binds the trusted key, deployment, candidate, reviewer and exact report bytes', async t => {
  const { dir, args, record, approve } = fixture(t);
  assert.equal((await qualify(args)).event, 'release.evidence_verified');
  await assert.rejects(qualify(args.with(1, fixture(t).args[1])));
  await assert.rejects(qualify(args.with(2, 'production')));
  await assert.rejects(qualify(args.with(3, 'b'.repeat(40))));
  await assert.rejects(qualify(args.with(5, 'eve')));
  await assert.rejects(qualify(args, Date.now()+86400001));
  record('image', { artifactDigest:'sha256:' + 'e'.repeat(64) });
  await assert.rejects(qualify(args));
  approve();
  rmSync(join(dir,'load.json'));
  symlinkSync(join(dir,'image.json'), join(dir,'load.json'));
  await assert.rejects(qualify(args));
});

test('even signed evidence is rejected for failing checks, stale monitoring or unacceptable recovery', async t => {
  const { args, record, approve } = fixture(t);
  for (const fields of [{ unresolved:1 }, { operator:'alice' }, { restoreSeconds:16 }, { lossSeconds:1 },
    { migration:'001' }, { rolePolicy:'obsolete' }, { evidence:{} }]) {
    approve(fields);
    await assert.rejects(qualify(args));
  }
  for (const [check, fields] of [['rotation',{ passed:false }],['paging',{ target:'another' }],
    ['monitor',{ checkedAt:'2020-01-01T00:00:00.000Z' }],['monitor',{ alerts:[{}] }]]) {
    record(check,fields);
    approve();
    await assert.rejects(qualify(args));
    record(check);
  }
});

test('review reports cannot substitute another deployment or lifecycle phase even when re-signed', async t => {
  const { args, record, approve } = fixture(t);
  for (const fields of [{ target:undefined }, { target:'other' }, { image:'sha256:' + 'd'.repeat(64) },
    { commit:'e'.repeat(40) }, { phase:'promotion' }]) {
    record('monitor',fields);
    approve();
    await assert.rejects(qualify(args));
  }
});

test('promotion requires a second healthy sample after review and within the last minute', async t => {
  const { args, sample, checkedAt } = fixture(t);
  const now = Date.parse(checkedAt) + 3600000;
  const stamp = offset => new Date(now + offset).toISOString();
  await assert.rejects(qualify(args.slice(0,6), now));
  await assert.rejects(qualify(args.with(6, join(args[0],'monitor.json')),now));
  for (const fields of [{ checkedAt }, { checkedAt:stamp(-60001) }, { checkedAt:stamp(1) },
    { ok:false }, { alerts:[{severity:'pending'}] }, { phase:'review' }, { image:undefined },
    { target:'other' }, { commit:'b'.repeat(40) }]) {
    sample({ checkedAt:stamp(-1), ...fields });
    await assert.rejects(qualify(args,now));
  }
  sample({ checkedAt:stamp(-60000) });
  assert.equal((await qualify(args,now)).promotionCheckedAt,stamp(-60000));
});

test('monitor evidence requires explicit deployment metadata and an immutable image', () => {
  const env = { MANDATE_RELEASE_TARGET:'pilot', MANDATE_RELEASE_COMMIT:'a'.repeat(40),
    MANDATE_IMAGE:'example.org/mandate@sha256:' + 'b'.repeat(64) };
  assert.deepEqual(deploymentScope(env), { target:'pilot',commit:'a'.repeat(40),image:'sha256:' + 'b'.repeat(64) });
  for (const key of Object.keys(env)) assert.throws(() => deploymentScope({ ...env,[key]:undefined }));
  assert.throws(() => deploymentScope({ ...env,MANDATE_IMAGE:'mandate:latest' }));
  assert.throws(() => evidenceSample({},deploymentScope(env),'unknown'));
});
