import { randomUUID } from 'node:crypto';
import { controlRole, enroll, revoke } from './administration.js';
import { recordSecurityEvent } from '../application/security-events.js';

// Offline recovery uses database login identity, never a browser-provided actor.
export async function maintain(view, { tenantId, environment, action, target, reason, name, role }) {
  if (!/^ten_[\w-]+$/.test(tenantId) || !['test','live'].includes(environment) ||
      typeof reason !== 'string' || reason.trim().length < 5 || reason.length > 500 ||
      typeof target !== 'string' || !target) throw Error('Invalid maintenance parameters');
  const ownership = { tenantId, environment };
  const db = view.queryable;
  const { rows:[{ actor }] } = await db.query('SELECT session_user AS actor');
  if (action === 'create') {
    if (target !== tenantId || !name?.trim()) throw Error('Tenant name and confirmation required');
    await db.query("INSERT INTO mandate.tenants (id,name,status,created_at,updated_at) VALUES ($1,$2,'ACTIVE',clock_timestamp(),clock_timestamp())", [tenantId,name]);
  } else if (action === 'resume') {
    if (environment !== 'live') throw Error('Tenant recovery requires live authority');
    const { rowCount } = await db.query(
      `UPDATE mandate.tenants SET status='ACTIVE', updated_at=clock_timestamp()
       WHERE id=$1 AND status='SUSPENDED' AND $2=(
         SELECT id FROM mandate.audit_events WHERE tenant_id=$1 AND environment='live'
         AND type IN ('console.suspend','console.resume') ORDER BY sequence DESC LIMIT 1)
       AND EXISTS (SELECT 1 FROM mandate.audit_events WHERE id=$2 AND tenant_id=$1
                   AND environment='live' AND type='console.suspend')`, [tenantId,target]);
    if (!rowCount) throw Error('Suspension event mismatch');
  } else if (action === 'bootstrap' && controlRole(role)) {
    const tenant = await db.query("SELECT id FROM mandate.tenants WHERE id=$1 AND status='ACTIVE' FOR UPDATE",[tenantId]);
    if (!tenant.rowCount) throw Error('Active tenant required');
    await enroll(view,ownership,{ role, name, credentialId:target });
  } else if (action === 'offboard') {
    await revoke(view,ownership,target,reason);
  } else throw Error('Unknown maintenance operation');
  return recordSecurityEvent({ transaction:view, ownership, requestId:'req_' + randomUUID(),
    actorType:'DATABASE_OPERATOR',actorId:actor,type:'console.' + action,
    objectType:['create','resume'].includes(action) ? 'tenant' : 'credential',
    objectId:action === 'resume' ? tenantId : target, data:{ target, reason, role:role ?? null } });
}
