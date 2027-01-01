import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createReceiptSigner } from '../src/crypto/receipt-signer.js';
import { issueReceipt, issueSupersedingReceipt } from '../src/domain/receipts.js';

const cli = fileURLToPath(new URL('../scripts/inspect-receipt.js', import.meta.url));
const old = createReceiptSigner({ keyId: 'old' });
const signer = createReceiptSigner({ keyId: 'current' });
const key = ({ keyId, algorithm, publicKeyPem }, status) => ({ keyId, algorithm, publicKeyPem, status });
const keys = [key(old, 'RETIRED'), key(signer, 'ACTIVE')];
const root = issueReceipt({
  signer: old,
  mandate: { id: 'mnd_a', principalId: 'owner', status: 'ACTIVE' },
  decision: {
    id: 'dec_a', mandateId: 'mnd_a', agentId: 'agent_a', outcome: 'ALLOW', approvalId: null,
    action: 'read', resource: 'sensitive-record'
  },
  input: {
    actionAttemptId: 'att_a', executionStatus: 'SUCCEEDED', tool: 'reader',
    inputHash: 'sha256:' + '1'.repeat(64), outputHash: 'sha256:' + '2'.repeat(64)
  }
});
const correct = receipt => issueSupersedingReceipt({ receipt, signer, reason: 'Sensitive "note": {á}' });
const next = correct(root);

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mandate-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const snapshot = join(dir, 'keys.json');
  const file = join(dir, 'input.json');
  return async (input, reason, trusted = keys, pin) => {
    const json = JSON.stringify({ keys: trusted });
    await writeFile(snapshot, json);
    await writeFile(file, typeof input === 'string' ? input : JSON.stringify(input));
    const expected = pin ?? createHash('sha256').update(json).digest('hex');
    const { stdout, stderr, code = 0 } = await promisify(execFile)(process.execPath,
      ['--no-warnings', cli, snapshot, expected, file], { timeout: 10000 }).catch(e => e);
    assert.equal(stderr, '');
    assert.deepEqual(JSON.parse(stdout), { valid: reason === 'VALID', reason });
    assert.equal(code, reason === 'VALID' ? 0 : reason === 'INVALID_INPUT' ? 2 : 1);
  };
}

test('offline inspector authenticates pinned historical keys and a linear correction chain', async t => {
  const check = await fixture(t);
  await check(root, 'VALID');
  await check([root, next, correct(next)], 'VALID');
  await check(root, 'PIN_MISMATCH', keys, '0'.repeat(64));
  await check(root, 'KEY_NOT_VERIFIABLE', [key(old, 'REVOKED')]);
  await check(root, 'KEY_NOT_FOUND', [keys[1]]);
  await check(root, 'INVALID_KEY', [keys[0], keys[0]]);
});

test('offline inspector rejects forks, altered evidence, invalid signatures and ambiguous files', async t => {
  const check = await fixture(t);
  await check([root, next, correct(root)], 'INVALID_CHAIN');
  await check([root, correct(next)], 'INVALID_CHAIN');
  await check([root, correct({ ...root, resource: 'different' })], 'INVALID_CHAIN');
  await check([root, { ...next, tool: 'different' }], 'INVALID_SIGNATURE');
  await check(next, 'INVALID_RECEIPT');
  await check(JSON.stringify(root).replace('{', '{"id":"ambiguous",'), 'INVALID_INPUT');
  await check(' '.repeat(1048577), 'INVALID_INPUT');
});
