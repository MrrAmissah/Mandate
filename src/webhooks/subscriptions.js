import { randomUUID } from 'node:crypto';
import { DomainError } from '../domain/errors.js';

export const DELIVERY = 'webhook.delivery_requested';
export const APPROVAL_EVENTS = new Set([
  'approval.requested', 'approval.vote_recorded', 'approval.decided',
  'approval.reassigned', 'approval.cancelled', 'approval.expired'
]);

export async function activeSubscription(view, owner) {
  if (!view.queryable) {
    return view.list('webhookSubscriptions', owner).find(row => !row.disabledAt) ?? null;
  }
  const { rows } = await view.queryable.query(
    `SELECT id, endpoint_id, created_at FROM mandate.webhook_subscriptions
      WHERE tenant_id=$1 AND environment=$2 AND disabled_at IS NULL`,
    [owner.tenantId, owner.environment]
  );
  const row = rows[0];
  return row ? { id: row.id, endpointId: row.endpoint_id, createdAt: row.created_at.toISOString(), disabledAt: null } : null;
}

export async function changeSubscription(view, owner, endpoint, body, disableId) {
  const subscription = await activeSubscription(view, owner);
  let next;
  if (disableId) {
    if (subscription?.id !== disableId) {
      throw new DomainError('SUBSCRIPTION_NOT_FOUND', 'No matching active subscription.', 404);
    }
    next = { ...subscription, disabledAt: new Date().toISOString() };
    if (view.queryable) {
      const result = await view.queryable.query(
        `UPDATE mandate.webhook_subscriptions SET disabled_at=clock_timestamp()
          WHERE tenant_id=$1 AND environment=$2 AND id=$3 AND disabled_at IS NULL RETURNING disabled_at`,
        [owner.tenantId, owner.environment, disableId]
      );
      if (!result.rowCount) throw new DomainError('SUBSCRIPTION_INACTIVE', 'Subscription changed.', 409);
      next.disabledAt = result.rows[0].disabled_at.toISOString();
    }
  } else {
    if (endpoint?.tenantId !== owner.tenantId || endpoint.environment !== owner.environment ||
        endpoint.id !== body.endpointId) {
      throw new DomainError('ENDPOINT_NOT_ALLOWED', 'Endpoint is not enabled for this scope.', 403);
    }
    if (subscription) throw new DomainError('SUBSCRIPTION_EXISTS', 'Disable the active subscription first.', 409);
    next = { id: 'whs_' + randomUUID(), endpointId: body.endpointId, createdAt: new Date().toISOString(), disabledAt: null };
    if (view.queryable) {
      const result = await view.queryable.query(
        `INSERT INTO mandate.webhook_subscriptions (tenant_id,environment,id,endpoint_id)
           VALUES ($1,$2,$3,$4) RETURNING created_at`,
        [owner.tenantId, owner.environment, next.id, next.endpointId]
      );
      next.createdAt = result.rows[0].created_at.toISOString();
    }
  }
  if (!view.queryable) view.save('webhookSubscriptions', owner, next);
  return next;
}

export async function recentDeliveries(view, owner, id) {
  if (!view.queryable) {
    return view.list('outboxMessages', owner)
      .filter(row => row.eventType === DELIVERY && row.aggregateId === id)
      .reverse().slice(0, 50)
      .map(({ id, auditEventId, status, attemptCount, createdAt }) => ({ id, auditEventId, status, attemptCount, createdAt }));
  }
  const result = await view.queryable.query(
    `SELECT id,audit_event_id,status,attempt_count,created_at FROM mandate.outbox_messages
      WHERE tenant_id=$1 AND environment=$2 AND aggregate_id=$3 AND event_type='webhook.delivery_requested'
      ORDER BY created_at DESC,id DESC LIMIT 50`,
    [owner.tenantId, owner.environment, id]
  );
  return result.rows.map(row => ({
    id: row.id, auditEventId: row.audit_event_id, status: row.status,
    attemptCount: row.attempt_count, createdAt: row.created_at.toISOString()
  }));
}

export async function queueNotification(transaction, owner, event) {
  if (!APPROVAL_EVENTS.has(event.type)) return;
  const subscription = await activeSubscription(transaction, owner);
  if (!subscription) return;
  await transaction.enqueueOutbox(owner, {
    id: 'out_' + randomUUID(), eventType: DELIVERY, aggregateType: 'webhook_subscription',
    aggregateId: subscription.id, auditEventId: event.id,
    payload: { type: event.type, approvalId: event.objectId, createdAt: event.createdAt },
    status: 'PENDING', attemptCount: 0, availableAt: event.createdAt, createdAt: event.createdAt
  });
}
