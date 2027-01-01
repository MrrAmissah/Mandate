import { DomainError } from './errors.js';

function valid(rule) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return false;
  return Object.keys(rule).every(op => {
    if (op !== 'equals' && op !== 'max') return false;
    const map = rule[op];
    if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
    const entries = Object.entries(map);
    return entries.length >= 1 && entries.length <= 16 && entries.every(([key, value]) =>
      /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) &&
      (Number.isSafeInteger(value) || (op === 'equals' &&
        (typeof value === 'boolean' || (typeof value === 'string' && value.length <= 256)))));
  });
}

export function validateConstraints(rule) {
  if (!valid(rule)) throw new DomainError('INVALID_REQUEST', 'Invalid constraints. Use equals or max with named attributes.');
  return structuredClone(rule);
}

// Evaluate legacy rows too. An unrecognized policy never becomes an empty policy.
export function satisfiesConstraints(rule = {}, context = {}) {
  if (!valid(rule) || !context || typeof context !== 'object' || Array.isArray(context)) return false;
  return Object.entries(rule.equals ?? {}).every(([key, value]) =>
    Object.hasOwn(context, key) && context[key] === value) &&
    Object.entries(rule.max ?? {}).every(([key, limit]) =>
      Object.hasOwn(context, key) && Number.isSafeInteger(context[key]) && context[key] <= limit);
}
