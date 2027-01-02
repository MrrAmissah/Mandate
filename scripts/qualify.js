// Offline verification of an independent reviewer's signed release evidence index.
import { checkSample } from './monitor-evidence.js';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apiHealthContract } from '../src/application/api-health.js';
import { DATABASE_ROLE_POLICY_VERSION } from '../src/deployment/database-role-policy.js';

export const required = Object.freeze([
  'image', 'ingress', 'operators', 'tools', 'webhooks', 'load', 'paging',
  'rotation', 'failover', 'recovery', 'review', 'monitor'
]);

// Fixed filenames, regular files only. Never open a path supplied by the index.
async function artifact(file, max) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || !stat.size || stat.size > max) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw Error();
    return bytes.subarray(0, offset);
  } finally {
    await fd.close();
  }
}

function label(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/.test(value);
}

function recent(timestamp, now, maxAge) {
  const time = Date.parse(timestamp);
  return Number.isFinite(time) && new Date(time).toISOString() === timestamp && time <= now && now - time <= maxAge;
}

export async function qualify([dir, publicKeyFile, target, commit, image, reviewer, promotionFile, ...extra], now = Date.now()) {
  if (!promotionFile || extra.length || !label(target) || !label(reviewer) || !/^[a-f0-9]{40}$/.test(commit) ||
      !/^sha256:[a-f0-9]{64}$/.test(image)) throw Error();
  const bytes = await artifact(join(dir, 'index.json'), 32768);
  const pem = await artifact(publicKeyFile, 8192);
  if (!pem.toString().startsWith('-----BEGIN PUBLIC KEY-----')) throw Error();
  const key = createPublicKey(pem);
  const sig = await artifact(join(dir, 'index.sig'), 64);
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, sig)) throw Error();
  const index = JSON.parse(bytes);
  if (index.schema !== 'mandate.release.v2' || index.target !== target || index.commit !== commit ||
      index.image !== image || index.reviewer !== reviewer || !label(index.operator) || index.operator === reviewer ||
      !recent(index.reviewedAt, now, 86400000) || index.migration !== apiHealthContract.requiredMigration ||
      index.rolePolicy !== DATABASE_ROLE_POLICY_VERSION || index.verdict !== 'approved' ||
      index.unresolved !== 0 || Object.keys(index.evidence).length !== required.length) throw Error();
  for (const [actual, limit] of [['lossSeconds', 'rpoSeconds'], ['restoreSeconds', 'rtoSeconds']]) {
    if (![actual,limit].every(k => Number.isSafeInteger(index[k]) && index[k] >= 0) ||
        index[actual] > index[limit]) throw Error();
  }
  for (const name of required) {
    const report = await artifact(join(dir, name + '.json'), 1048576);
    const digest = createHash('sha256').update(report).digest('hex');
    if (index.evidence[name] !== digest) throw Error();
    const result = JSON.parse(report);
    if (name === 'monitor') {
      checkSample(result, index, 'review', index.reviewedAt, now);
    } else if (result.check !== name || result.passed !== true || result.target !== target ||
        result.commit !== commit || result.image !== image ||
        !recent(result.checkedAt, Date.parse(index.reviewedAt), 7 * 86400000) ||
        !/^sha256:[a-f0-9]{64}$/.test(result.artifactDigest)) throw Error();
  }
  // A pre-review snapshot cannot establish readiness at the time of promotion.
  const promotion = JSON.parse(await artifact(promotionFile, 32768));
  checkSample(promotion, index, 'promotion', index.reviewedAt, now);
  return { event: 'release.evidence_verified', target, commit, image, reviewer,
    reviewedAt: index.reviewedAt, promotionCheckedAt: promotion.checkedAt };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await qualify(process.argv.slice(2))));
  } catch {
    console.error(JSON.stringify({ event: 'release.evidence_rejected' }));
    process.exitCode = 1;
  }
}
