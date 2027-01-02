import { createHash, randomUUID } from 'node:crypto';
import { recordSecurityEvent } from '../application/security-events.js';
import { createReceiptSigner } from './receipt-signer.js';
import { normalizePublicKey, validateKeyId } from './signing-key-registry.js';

export class RotationError extends Error {}

export function rotationCandidate({ tenantId, environment, keyId, publicKeyPem, privateKeyPem, ticket, disposition }) {
  if (typeof tenantId !== 'string' || !/^ten_[A-Za-z0-9_-]{1,120}$/.test(tenantId) ||
      !['test', 'live'].includes(environment) || !['RETIRE', 'REVOKE'].includes(disposition) ||
      typeof ticket !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{2,79}$/.test(ticket)) {
    throw new RotationError('INVALID_ROTATION_INPUT');
  }
  if (!publicKeyPem?.startsWith('-----BEGIN PUBLIC KEY-----') || !privateKeyPem?.startsWith('-----BEGIN PRIVATE KEY-----')) {
    throw new RotationError('INVALID_KEY_FILES');
  }
  validateKeyId(keyId);
  const signer = createReceiptSigner({ keyId, publicKeyPem, privateKeyPem });
  const challenge = { keyId, tenantId, environment, nonce: randomUUID() };
  if (!signer.verifyPayload(challenge, signer.signPayload(challenge))) throw new RotationError('SIGNER_CHECK_FAILED');
  const { fingerprint, pem } = normalizePublicKey(signer.publicKeyPem);
  return { tenantId, environment, keyId, fingerprint, publicKeyPem: pem, ticket, disposition };
}

// The confirmation binds the exact tenant, current key, replacement, change ticket and retirement policy.
// A stale or repeated confirmation can never activate another key.
export async function rotateSigningKey(store, candidate, confirmation) {
  const { tenantId, environment, keyId, fingerprint, publicKeyPem, disposition, ticket } = candidate;
  const ownership = { tenantId, environment };
  const requestId = 'req_' + randomUUID();
  return store.transaction(async transaction => {
    const db = transaction.queryable;
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query("SET LOCAL statement_timeout = '15s'");
    const current = await db.query(
      `SELECT k.key_id, k.fingerprint, session_user AS operator
       FROM mandate.signing_keys k JOIN mandate.tenants t ON t.id=k.tenant_id
       WHERE k.tenant_id=$1 AND k.environment=$2 AND k.status='ACTIVE' AND t.status='ACTIVE'
       FOR UPDATE OF k`, [tenantId, environment]);
    if (current.rowCount !== 1) throw new RotationError('ACTIVE_SIGNER_REQUIRED');
    const old = current.rows[0];
    const collision = await db.query(
      `SELECT 1 FROM mandate.signing_keys WHERE tenant_id=$1 AND environment=$2
       AND (key_id=$3 OR fingerprint=$4)`, [tenantId, environment, keyId, fingerprint]);
    if (collision.rowCount) throw new RotationError('SIGNING_KEY_ALREADY_REGISTERED');
    const plan = {
      ...ownership, previousKeyId: old.key_id, previousFingerprint: old.fingerprint,
      keyId, fingerprint, disposition, ticket, operator: old.operator
    };
    const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
    if (confirmation === undefined) return { ...plan, applied: false, confirmation: digest };
    if (confirmation !== digest) throw new RotationError('ROTATION_PLAN_CHANGED');
    const changed = await db.query(
      `UPDATE mandate.signing_keys SET
         status=CASE WHEN $4='REVOKE' THEN 'REVOKED' ELSE 'RETIRED' END,
         retired_at=CASE WHEN $4='RETIRE' THEN clock_timestamp() END,
         revoked_at=CASE WHEN $4='REVOKE' THEN clock_timestamp() END,
         revocation_reason=CASE WHEN $4='REVOKE' THEN $5::text END
       WHERE tenant_id=$1 AND environment=$2 AND key_id=$3 AND status='ACTIVE'`,
      [tenantId, environment, old.key_id, disposition, ticket]);
    if (changed.rowCount !== 1) throw new RotationError('ROTATION_PLAN_CHANGED');
    const inserted = await db.query(
      `INSERT INTO mandate.signing_keys
        (tenant_id,environment,key_id,algorithm,public_key_pem,fingerprint,status,activated_at)
       VALUES ($1,$2,$3,'Ed25519',$4,$5,'ACTIVE',clock_timestamp()) RETURNING activated_at`,
      [tenantId, environment, keyId, publicKeyPem, fingerprint]);
    const now = new Date(inserted.rows[0].activated_at);
    const event = await recordSecurityEvent({
      transaction, ownership, requestId, actorType:'OPERATOR', actorId:old.operator,
      type:'signing_key.rotated', objectType:'signing_key', objectId:keyId, data:plan, now
    });
    return { ...plan, applied:true, requestId, auditEventId:event.id, activatedAt:now.toISOString() };
  });
}
