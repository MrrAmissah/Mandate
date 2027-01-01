import { actionContext } from './action-context.js';
import { randomUUID } from 'node:crypto';
import { DomainError } from './errors.js';
import { assertObject, optionalIsoDate, requiredString } from './validate.js';

const DECISION_EVIDENCE_TYPES = new Set(['DOCUMENT', 'TICKET', 'CHANGE', 'POLICY', 'OTHER']);
const SHA256 = /^sha256:[0-9a-f]{64}$/;

function unicodeLength(value) {
  return [...value].length;
}

function optionalDecisionReason(value) {
  if (value === undefined || value === null) return null;
  const reason = requiredString(value, 'reason');
  if (unicodeLength(reason) > 2000) {
    throw new DomainError('INVALID_REQUEST', 'reason must not exceed 2000 characters.');
  }
  return reason;
}

function normalizeEvidenceReference(value, index) {
  assertObject(value, `evidence[${index}]`);
  const allowedKeys = new Set(['type', 'url', 'label', 'sha256']);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    throw new DomainError('INVALID_REQUEST', 'evidence references contain an unsupported field.');
  }
  const type = requiredString(value.type, `evidence[${index}].type`).toUpperCase();
  if (!DECISION_EVIDENCE_TYPES.has(type)) {
    throw new DomainError('INVALID_REQUEST', 'evidence.type must be DOCUMENT, TICKET, CHANGE, POLICY, or OTHER.');
  }
  const rawUrl = requiredString(value.url, `evidence[${index}].url`);
  if (unicodeLength(rawUrl) > 2048) {
    throw new DomainError('INVALID_REQUEST', 'evidence.url must not exceed 2048 characters.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DomainError('INVALID_REQUEST', 'evidence.url must be a valid absolute HTTPS URL.');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new DomainError(
      'INVALID_REQUEST',
      'evidence.url must use HTTPS and must not contain credentials, a query string, or a fragment.'
    );
  }
  if (unicodeLength(parsed.href) > 2048) {
    throw new DomainError('INVALID_REQUEST', 'normalized evidence.url must not exceed 2048 characters.');
  }
  const label = value.label === undefined || value.label === null
    ? null
    : requiredString(value.label, `evidence[${index}].label`);
  if (label !== null && unicodeLength(label) > 200) {
    throw new DomainError('INVALID_REQUEST', 'evidence.label must not exceed 200 characters.');
  }
  const sha256 = value.sha256 === undefined || value.sha256 === null
    ? null
    : requiredString(value.sha256, `evidence[${index}].sha256`);
  if (sha256 !== null && !SHA256.test(sha256)) {
    throw new DomainError('INVALID_REQUEST', 'evidence.sha256 must use sha256:<64 lowercase hex>.');
  }
  return Object.freeze({ type, url: parsed.href, label, sha256 });
}

function normalizeDecisionEvidence(value) {
  if (value === undefined || value === null) return Object.freeze([]);
  if (!Array.isArray(value)) throw new DomainError('INVALID_REQUEST', 'evidence must be an array.');
  if (value.length > 8) throw new DomainError('INVALID_REQUEST', 'evidence must contain at most 8 references.');
  const references = value.map(normalizeEvidenceReference);
  const urls = new Set();
  for (const reference of references) {
    if (urls.has(reference.url)) throw new DomainError('INVALID_REQUEST', 'evidence URLs must be unique.');
    urls.add(reference.url);
  }
  if (Buffer.byteLength(JSON.stringify(references), 'utf8') > 15 * 1024) {
    throw new DomainError('INVALID_REQUEST', 'evidence metadata must not exceed 15 KiB.');
  }
  return Object.freeze(references);
}

export function createApprovalRequest(input, now = new Date()) {
  assertObject(input);
  const expiresAt = optionalIsoDate(input.expiresAt, 'expiresAt');
  if (expiresAt && Date.parse(expiresAt) <= now.getTime()) {
    throw new DomainError('INVALID_WINDOW', 'expiresAt must be in the future.');
  }
  return {
    id: `apr_${randomUUID()}`,
    mandateId: requiredString(input.mandateId, 'mandateId'),
    agentId: requiredString(input.agentId, 'agentId'),
    action: requiredString(input.action, 'action'),
    resource: requiredString(input.resource, 'resource'),
    summary: requiredString(input.summary, 'summary'),
    context: actionContext(input.context),
    status: 'PENDING',
    requestedAt: now.toISOString(),
    expiresAt,
    decidedAt: null,
    decidedBy: null,
    decisionReason: null,
    decisionEvidence: [],
    consumedAt: null,
    consumedByDecisionId: null
  };
}

export function decideApproval(approval, input, now = new Date()) {
  assertObject(input);
  if (approval.status !== 'PENDING') {
    throw new DomainError('APPROVAL_ALREADY_DECIDED', 'This approval request has already been decided.', 409);
  }
  if (approval.expiresAt && now.getTime() >= Date.parse(approval.expiresAt)) {
    throw new DomainError('APPROVAL_EXPIRED', 'This approval request has expired.', 409);
  }
  const decision = requiredString(input.decision, 'decision').toUpperCase();
  if (!['APPROVED', 'REJECTED'].includes(decision)) {
    throw new DomainError('INVALID_REQUEST', 'decision must be APPROVED or REJECTED.');
  }
  return {
    ...approval,
    status: decision,
    decidedAt: now.toISOString(),
    decidedBy: requiredString(input.decidedBy, 'decidedBy'),
    decisionReason: optionalDecisionReason(input.reason),
    decisionEvidence: normalizeDecisionEvidence(input.evidence)
  };
}

export function consumeApproval(approval, decisionId, now = new Date()) {
  if (approval.status !== 'APPROVED') {
    throw new DomainError('APPROVAL_NOT_USABLE', 'Only an approved, unused approval can be consumed.', 409);
  }
  if (approval.expiresAt && now.getTime() >= Date.parse(approval.expiresAt)) {
    throw new DomainError('APPROVAL_EXPIRED', 'This approval request has expired.', 409);
  }
  return {
    ...approval,
    status: 'CONSUMED',
    consumedAt: now.toISOString(),
    consumedByDecisionId: requiredString(decisionId, 'decisionId')
  };
}
