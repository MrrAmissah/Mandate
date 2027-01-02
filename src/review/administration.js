import { createApiCredential, assertCredentialUsable } from '../auth/api-credentials.js';
import { createApproverIdentity, disableApproverIdentity, resolveAuthenticatedApprover } from '../application/approval-operations.js';
import { recordSecurityEvent } from '../application/security-events.js';
import { DomainError } from '../domain/errors.js';

const scopes = new Map([
  ['administrator', ['console:admin']],
  ['emergency', ['console:suspend']],
  ['reader', ['approval_inbox:read']],
  ['reviewer', ['approval_inbox:read', 'approvals:decide']]
]);
export const controlRole = role => role === 'administrator' || role === 'emergency';

function requireState(condition, status = 409) {
  if (!condition) throw new DomainError('CONTROL_DENIED', 'Administration request refused.', status);
}

export function validateEnrollment({ role, name, credentialId, environment }) {
  if (!scopes.has(role) || typeof name !== 'string' || !name.trim() || name.length > 100 ||
      !/^key_console_[a-zA-Z0-9_-]{8,100}$/.test(credentialId) ||
      (role === 'emergency' && environment !== 'live')) throw Error('Invalid console enrollment');
}

// Never return or retain the generated bearer secret. Enrollment is insert-only.
export async function enroll(view, ownership, target, authentication) {
  const { credentialId, name, role } = target;
  validateEnrollment({ ...target, environment: ownership.environment });
  const { credential } = createApiCredential({ ...ownership, id: credentialId, name, scopes: scopes.get(role) });
  const result = await view.queryable.query(
    `INSERT INTO mandate.api_credentials
     (tenant_id,environment,id,name,secret_hash,prefix,last_four,scopes,status,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ACTIVE',clock_timestamp())
     ON CONFLICT DO NOTHING`,
    [ownership.tenantId,ownership.environment,credentialId,credential.name,credential.secretHash,
      credential.prefix,credential.lastFour,credential.scopes]);
  requireState(result.rowCount === 1);
  if (controlRole(role)) return null;
  const identity = await createApproverIdentity({ view, ownership, authentication, input: { displayName: name, credentialId } });
  return identity.id;
}

export async function revoke(view, ownership, credentialId, reason) {
  requireState(/^key_console_/.test(credentialId), 403);
  const result = await view.queryable.query(
    `UPDATE mandate.api_credentials SET status='REVOKED', revoked_at=clock_timestamp(),revocation_reason=$4
     WHERE tenant_id=$1 AND environment=$2 AND id=$3 AND status='ACTIVE'`,
    [ownership.tenantId, ownership.environment, credentialId, reason]);
  requireState(result.rowCount === 1);
  const identity = await resolveAuthenticatedApprover(view, ownership, credentialId);
  if (identity) await disableApproverIdentity({ view, ownership, approverId: identity.id, reason });
  return identity?.id ?? null;
}

async function authenticate(view, { ownership, credentialId, role }) {
  const credential = assertCredentialUsable(await view.get('apiCredentials', ownership, credentialId));
  requireState(controlRole(role) && credential.scopes.length === 1 &&
    credential.scopes[0] === scopes.get(role)[0] && !credential.revokedAt, 403);
  requireState(await view.markCredentialUsed(credential), 401);
  return { ...ownership, credentialId, scopes: credential.scopes };
}

export async function overview(view, binding, peers) {
  const { ownership, role, credentialId } = binding;
  await authenticate(view, binding);
  const { tenantId, environment } = ownership;
  const { rows: [tenant] } = await view.queryable.query(
    'SELECT name,status FROM mandate.tenants WHERE id=$1 AND status=\'ACTIVE\'', [tenantId]);
  requireState(tenant, 403);
  const targets = role === 'emergency' ? [] : [...peers.values()].filter(p => p.ownership.tenantId === tenantId &&
    p.ownership.environment === environment && p.role && !controlRole(p.role));
  const { rows } = await view.queryable.query(
    `SELECT c.id,c.status,c.scopes,c.last_used_at,b.approver_id FROM mandate.api_credentials c
      LEFT JOIN mandate.approver_credential_bindings b ON b.tenant_id=c.tenant_id AND b.environment=c.environment
       AND b.credential_id=c.id AND b.status='ACTIVE'
     WHERE c.tenant_id=$1 AND c.environment=$2 AND c.id=ANY($3::text[])`,
    [tenantId,environment,targets.map(p => p.credentialId)]);
  const operators = targets.map(p => {
    const record = rows.find(r => r.id === p.credentialId);
    const state = !record ? 'UNENROLLED' : record.status !== 'ACTIVE' ? record.status :
      !record.approver_id || !matchesRole(p.role, record.scopes) ? 'MISMATCH' : 'ACTIVE';
    return { id:p.credentialId, name:p.name, role:p.role, state, approverId:record?.approver_id ?? null,
      lastUsed:record?.last_used_at?.toISOString() ?? null };
  });
  const history = await view.queryable.query(
    `SELECT type,actor_id,object_id,created_at FROM mandate.audit_events
     WHERE tenant_id=$1 AND environment=$2 AND type LIKE 'console.%' ORDER BY sequence DESC LIMIT 20`,
    [tenantId,environment]);
  return { ...ownership, tenant, credentialId, role, operators,
    history: history.rows.map(r => ({ ...r, created_at: r.created_at.toISOString() })) };
}

export function matchesRole(role, granted) {
  const expected = scopes.get(role);
  return expected && expected.length === granted.length && expected.every(scope => granted.includes(scope));
}

export async function administer(view, binding, session, body, requestId) {
  const { role, ownership } = binding;
  const authentication = await authenticate(view, binding);
  requireState(body && Object.keys(body).sort().join() === 'action,reason,target' &&
    typeof body.reason === 'string' && body.reason.trim().length >= 5 && body.reason.length <= 500, 400);
  const { action, target } = body;
  const reason = body.reason.trim();
  let approverId = null;
  if (action === 'suspend') {
    requireState(role === 'emergency' && ownership.environment === 'live' && target === ownership.tenantId, 403);
    const result = await view.queryable.query(
      "UPDATE mandate.tenants SET status='SUSPENDED',updated_at=clock_timestamp() WHERE id=$1 AND status='ACTIVE'", [target]);
    requireState(result.rowCount === 1);
  } else {
    const operator = session.operators.find(p => p.id === target);
    requireState(role === 'administrator' && operator && !controlRole(operator.role), 403);
    if (action === 'enroll' && operator.state === 'UNENROLLED') {
      approverId = await enroll(view, ownership, { ...operator, credentialId:target }, authentication);
    } else if (action === 'revoke' && operator.state === 'ACTIVE') {
      const current = await view.get('apiCredentials',ownership,target);
      requireState(current && matchesRole(operator.role,current.scopes));
      approverId = await revoke(view,ownership,target,reason);
      requireState(approverId === operator.approverId);
    } else requireState(false);
  }
  const event = await recordSecurityEvent({ transaction:view, ownership, authentication, requestId,
    type:'console.' + action, objectType:action === 'suspend' ? 'tenant' : 'credential', objectId:target,
    data:{ reason, approverId, role } });
  return { action, target, approverId, eventId:event.id };
}
