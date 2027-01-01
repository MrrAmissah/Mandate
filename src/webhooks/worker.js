import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { validateWebhookUrl, deliverWebhook } from './transport.js';
import { DELIVERY, APPROVAL_EVENTS, activeSubscription } from './subscriptions.js';

export function endpointId(url) {
  return 'whe_' + createHash('sha256').update(validateWebhookUrl(url)).digest('hex');
}

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

export function webhookHandler({ view, tenantId, environment, url, secret, send = deliverWebhook }) {
  const destination = endpointId(url);
  if (!tenantId || !['test', 'live'].includes(environment) || typeof secret !== 'string' ||
      Buffer.byteLength(secret) < 32 || Buffer.byteLength(secret) > 128) fail('WEBHOOK_INVALID_CONFIG');
  return async (payload, message) => {
    if (message.tenantId !== tenantId || message.environment !== environment ||
        message.eventType !== DELIVERY || message.aggregateType !== 'webhook_subscription' ||
        !APPROVAL_EVENTS.has(payload.type) || typeof payload.approvalId !== 'string' ||
        typeof payload.createdAt !== 'string') fail('WEBHOOK_INVALID_MESSAGE');
    const subscription = await activeSubscription(view, { tenantId, environment });
    // A new subscription never inherits events from a disabled subscription.
    if (subscription?.id !== message.aggregateId) fail('WEBHOOK_SUBSCRIPTION_DISABLED');
    if (subscription.endpointId !== destination) fail('WEBHOOK_DESTINATION_CHANGED');
    const id = message.auditEventId;
    const body = JSON.stringify({
      id, type: payload.type, approvalId: payload.approvalId, createdAt: payload.createdAt,
      subscriptionId: subscription.id, tenantId, environment
    });
    await send({ url, secret, id, body });
  };
}

export async function installWebhookHandler(handlers, pool, config, env) {
  if (handlers.has(DELIVERY)) fail('WEBHOOK_RESERVED_HANDLER');
  if (!env.MANDATE_WEBHOOK_URL && !env.MANDATE_WEBHOOK_SECRET_FILE) return;
  if (!env.MANDATE_WEBHOOK_SECRET_FILE || !env.MANDATE_WEBHOOK_URL || !config.tenantId ||
      config.leaseMs < 10000) fail('WEBHOOK_INVALID_CONFIG');
  const secret = (await readFile(env.MANDATE_WEBHOOK_SECRET_FILE, 'utf8')).replace(/\r?\n$/, '');
  handlers.set(DELIVERY, webhookHandler({
    view: { queryable: pool }, tenantId: config.tenantId, environment: config.environment,
    url: env.MANDATE_WEBHOOK_URL, secret
  }));
}
