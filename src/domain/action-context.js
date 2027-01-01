import { canonicalize } from '../crypto/canonical-json.js';
import { DomainError } from './errors.js';
import { assertObject } from './validate.js';

function invalid() {
  throw new DomainError('INVALID_REQUEST', 'Context must fit 8 KiB and 8 levels of JSON with safe integers and valid text.');
}

function inspect(value, depth) {
  if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value)) return;
  if (typeof value === 'string') {
    if (!value.isWellFormed() || value.includes('\0')) invalid();
    return;
  }
  if (depth >= 8 || typeof value !== 'object') invalid();
  for (const [key, child] of Object.entries(value)) {
    inspect(key, depth + 1);
    inspect(child, depth + 1);
  }
}

export function actionContext(value = {}) {
  assertObject(value, 'context');
  inspect(value, 0);
  if (Buffer.byteLength(canonicalize(value)) > 8192) invalid();
  return structuredClone(value);
}

export function sameContext(reviewed = {}, submitted = {}) {
  return canonicalize(reviewed) === canonicalize(submitted);
}
