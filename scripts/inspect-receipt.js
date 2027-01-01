// Offline only. Trust the caller's pinned key set, never keys supplied by receipts.
import { open, constants } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { verifyMandateReceipt } from '../packages/receipt-verifier/index.js';

const limit = 1024 * 1024;
const evidence = [
  'decisionId', 'mandateId', 'actionAttemptId', 'principalId', 'agentId', 'action', 'resource',
  'executionStatus', 'inputHash', 'outputHash', 'tool', 'provider', 'model', 'approvalId',
  'authorizedAt', 'executedAt'
];
const optional = new Set(['provider', 'model', 'approvalId', 'authorizedAt']);
const common = ['id', 'version', 'keyId', 'algorithm', 'signature', 'issuedAt', ...evidence];
const correction = [...common, 'supersedesReceiptId', 'supersessionReason'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const digest = value => /^sha256:[a-f0-9]{64}$/.test(value);

async function read(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error();
    const result = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < result.length) {
      const { bytesRead } = await file.read(result, offset, result.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error();
    return result.subarray(0, offset);
  } finally {
    await file.close();
  }
}

function parse(bytes) {
  const source = new TextDecoder('utf8', { fatal: true }).decode(bytes);
  const value = JSON.parse(source);
  // JSON.parse alone silently accepts duplicate fields. Scan only after validating syntax.
  const scopes = [];
  for (const match of source.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    if (match[0] === '{') scopes.push(new Set());
    else if (match[0] === '}') scopes.pop();
    else if (match[1]) {
      const name = JSON.parse(match[0].slice(0, -match[1].length));
      if (scopes.at(-1).has(name)) throw new Error();
      scopes.at(-1).add(name);
    }
  }
  return value;
}

function shape(receipt, index) {
  const fields = index === 0 ? common : correction;
  return receipt && typeof receipt === 'object' && !Array.isArray(receipt)
    && Object.keys(receipt).length === fields.length
    && fields.every(name => Object.hasOwn(receipt, name)
      && (text(receipt[name]) || (optional.has(name) && receipt[name] === null)))
    && receipt.version === (index === 0 ? '1.1' : '1.2')
    && (index === 0 || [...receipt.supersessionReason].length <= 1000)
    && ['SUCCEEDED', 'PARTIAL', 'FAILED'].includes(receipt.executionStatus)
    && digest(receipt.inputHash) && digest(receipt.outputHash)
    && receipt.signature.length === 86
    && Buffer.from(receipt.signature, 'base64url').toString('base64url') === receipt.signature;
}

async function inspect(args) {
  if (args.length !== 3 || !/^[0-9a-f]{64}$/.test(args[1])) return 'USAGE';
  const [keyPath, pin, path] = args;
  const trusted = await read(keyPath);
  if (createHash('sha256').update(trusted).digest('hex') !== pin) return 'PIN_MISMATCH';
  const snapshot = parse(trusted);
  const keys = Array.isArray(snapshot) ? snapshot : snapshot?.keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 256
    || keys.some(k => !text(k?.keyId) || !text(k.publicKeyPem)
      || !k.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----') || k.publicKeyPem.includes('PRIVATE KEY'))
    || new Set(keys.map(k => k.keyId)).size !== keys.length) return 'INVALID_KEY';
  const input = parse(await read(path));
  const chain = Array.isArray(input) ? input : [input];
  if (!chain.length || chain.length > 256) return 'INVALID_CHAIN';
  const seen = new Set();
  for (const [index, receipt] of chain.entries()) {
    if (!shape(receipt, index)) return 'INVALID_RECEIPT';
    const result = verifyMandateReceipt(receipt, keys);
    if (!result.valid) return result.reason;
    if (seen.has(receipt.id) || (index && receipt.supersedesReceiptId !== chain[index - 1].id)
      || evidence.some(name => receipt[name] !== chain[0][name])) return 'INVALID_CHAIN';
    seen.add(receipt.id);
  }
  return 'VALID';
}

const reason = await inspect(process.argv.slice(2)).catch(() => 'INVALID_INPUT');
const valid = reason === 'VALID';
process.stdout.write(JSON.stringify({ valid, reason }) + '\n');
process.exitCode = valid ? 0 : ['USAGE', 'INVALID_INPUT'].includes(reason) ? 2 : 1;
