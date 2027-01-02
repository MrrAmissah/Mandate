// Synthetic data and credentials for a single local console session.
// All decisions, votes, reservations and signatures go through the HTTP API.
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { assertCredentialUsable, createApiCredential, hashApiKey, verifyApiKey } from '../../src/auth/api-credentials.js';
import { createStoredApiKeyAuthenticator } from '../../src/auth/authentication.js';
import { createReceiptSigner } from '../../src/crypto/receipt-signer.js';
import { createStaticSigningKeyRegistry } from '../../src/crypto/signing-key-registry.js';
import { DomainError } from '../../src/domain/errors.js';
import { createServerHandler } from '../../src/http/server-handler.js';
import { MemoryStore } from '../../src/store/memory-store.js';

const digest = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ownership = { tenantId: 'ten_console', environment: 'test' };
const commandFields = new Map([
  ['approve', ['id', 'reason']], ['reject', ['id', 'reason']],
  ['revoke', ['id', 'reason']], ['verify', ['id']],
  ['create', ['agentId', 'purpose', 'resource', 'action', 'maxUses', 'review']]
]);

function validate(command) {
  const invalid = () => { throw new DomainError('INVALID_REQUEST', 'Invalid console command.'); };
  const fields = commandFields.get(command?.type);
  if (!fields || Object.getPrototypeOf(command) !== Object.prototype ||
      Object.keys(command).some(k => k !== 'type' && !fields.includes(k))) invalid();
  const validText = (value, max) => typeof value === 'string' && value.trim() !== '' &&
    value.length <= max && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
  if (command.type === 'create') {
    const { agentId, purpose, resource, action, maxUses, review } = command;
    if (!validText(agentId, 80) || !validText(action, 80) || !validText(resource, 180) ||
        !validText(purpose, 140) || [agentId, action, resource].some(s => s.includes('*')) ||
        !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 10000 || typeof review !== 'boolean') invalid();
  } else {
    const prefix = command.type === 'revoke' ? 'mnd_' : command.type === 'verify' ? 'rcpt_' : 'apr_';
    if (typeof command.id !== 'string' || !command.id.startsWith(prefix) ||
        !/^[A-Za-z0-9_-]{5,100}$/.test(command.id)) invalid();
    if (command.reason !== undefined && !validText(command.reason, 2000)) invalid();
  }
}

export async function createSession() {
  const store = new MemoryStore(ownership);
  function issue(name, scopes) {
    const pair = createApiCredential({ ...ownership, name, scopes });
    store.save('apiCredentials', ownership, pair.credential);
    return { id: pair.credential.id, secret: pair.secret };
  }
  const admin = issue('Console owner', ['mandates:write', 'approvers:write']);
  const reader = issue('Console viewer', ['mandates:read', 'authorizations:read', 'receipts:read']);
  const agent = issue('Example agent host', [
    'authorizations:write', 'approvals:write', 'action_attempts:write', 'receipts:write'
  ]);
  const reviewer = issue('Alex Morgan', ['approvals:decide', 'approval_inbox:read']);
  const firstReviewer = issue('Sam Chen', ['approvals:decide']);
  const signer = createReceiptSigner({ keyId: 'key_console_' + randomUUID() });
  const server = createServer(createServerHandler({
    store, signer, signingKeys: createStaticSigningKeyRegistry(signer),
    health: { liveness: () => ({ status: 'ok' }), readiness: () => ({ ready: true }) },
    authenticator: createStoredApiKeyAuthenticator({ store, ownership, hashApiKey, verifyApiKey, assertCredentialUsable })
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/v1/';
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    server.close();
    server.closeAllConnections();
  }

  async function call(actor, path, body) {
    if (closed) throw new DomainError('SESSION_CLOSED', 'This console session is closed.', 410);
    // Bypass environment proxy settings so demo credentials stay on loopback.
    const req = request(base + path, {
      agent: false, method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5000),
      headers: { 'x-api-key': actor.secret, 'content-type': 'application/json', 'idempotency-key': randomUUID() }
    });
    const pending = once(req, 'response');
    req.end(body && JSON.stringify(body));
    const [response] = await pending;
    let text = '';
    response.setEncoding('utf8');
    for await (const chunk of response) text += chunk;
    const data = JSON.parse(text);
    if (response.statusCode >= 400) throw new DomainError(data.error.code, data.error.message, response.statusCode);
    return data;
  }

  function grant({ agentId, action, resource, purpose, maxUses, review }, approvalPolicy) {
    if (store.list('mandates', ownership).length >= 100) {
      throw new DomainError('SESSION_FULL', 'Reset the sandbox to create more mandates.', 409);
    }
    return call(admin, 'mandates', {
      principalId: 'console_owner', agentId, purpose, maxUses, allowedActions: [action], resources: [resource],
      approvalRequiredActions: review ? [action] : [], approvalPolicy
    });
  }

  async function seed() {
    const group = await call(admin, 'approver-groups', { name: 'Data reviewers' });
    const approverIds = [];
    for (const [actor, displayName] of [[reviewer, 'Alex Morgan'], [firstReviewer, 'Sam Chen']]) {
      const identity = await call(admin, 'approver-identities', { displayName, credentialId: actor.id });
      await call(admin, 'approver-groups/' + group.id + '/members', { approverId: identity.id });
      approverIds.push(identity.id);
    }

    async function complete(agentId, purpose, resource, action, input, compute) {
      const mandate = await grant({ agentId, purpose, resource, action, maxUses: 20, review: false });
      const request = { mandateId: mandate.id, agentId, resource, action };
      await call(agent, 'authorize', { ...request, action: 'record.delete' });
      const decision = await call(agent, 'authorize', request);
      if (decision.outcome !== 'ALLOW') throw new Error('Unexpected sandbox decision.');
      const attempt = await call(agent, 'action-attempts', { decisionId: decision.id });
      if (attempt.status !== 'RESERVED') throw new Error('Sandbox reservation failed.');
      const output = compute(input);
      const completed = await call(agent, 'action-attempts/' + attempt.id + '/complete', {
        executionStatus: 'SUCCEEDED', tool: action, inputHash: digest(input), outputHash: digest(output)
      });
      await call(agent, 'receipts', { actionAttemptId: completed.id });
    }

    await complete('agent_reports', 'Read weekly totals', 'reports:weekly', 'reports.read',
      { weekly: [18, 21, 33] }, reports => reports.weekly);
    await complete('agent_support', 'Summarize support tickets', 'tickets:inbox', 'tickets.summarize',
      ['open', 'resolved', 'open'], tickets => ({ open: tickets.filter(t => t === 'open').length }));

    async function pending(agentId, purpose, resource, action, context, minutes, quorum = false) {
      const policy = quorum ? { groupId: group.id, approverIds, requiredApprovals: 2 } : undefined;
      const mandate = await grant({ agentId, purpose, resource, action, maxUses: 5, review: true }, policy);
      const request = { mandateId: mandate.id, agentId, resource, action, context };
      const decision = await call(agent, 'authorize', request);
      if (decision.outcome !== 'REQUIRE_APPROVAL') throw new Error('Review required in sandbox.');
      const approval = await call(agent, 'approvals', {
        ...request, summary: purpose, expiresAt: new Date(Date.now() + minutes * 60000).toISOString(),
        assignment: quorum ? { type: 'GROUP', id: group.id } : { type: 'APPROVER', id: approverIds[0] }
      });
      if (quorum) await call(firstReviewer, 'approvals/' + approval.id + '/decide', {
        decision: 'APPROVED', reason: 'Reviewed the sample export fields.'
      });
    }

    await pending('agent_release', 'Promote the website release', 'website:production', 'deployment.promote',
      { version: '2.4.1', checksPassed: 18 }, 45);
    await pending('agent_comms', 'Send the monthly newsletter', 'newsletter:subscribers', 'newsletter.send',
      { recipients: 320, draft: 'monthly-01' }, 90);
    await pending('agent_analytics', 'Export the weekly report', 'reports:weekly', 'report.export',
      { rows: 42, format: 'CSV', redacted: true }, 30, true);
  }

  try {
    await seed();
  } catch (error) {
    close();
    throw error;
  }

  async function snapshot() {
    const [mandates, approvals, decisions, receipts] = await Promise.all([
      call(reader, 'mandates?limit=100'), call(reviewer, 'approval-inbox?limit=100'),
      call(reader, 'decisions?limit=100'), call(reader, 'receipts?limit=100')
    ]);
    const active = new Set(mandates.data.filter(m => m.status === 'ACTIVE').map(m => m.id));
    return {
      mandates: mandates.data.reverse(),
      approvals: approvals.data.filter(item => item.actionable && active.has(item.mandateId)).reverse(),
      decisions: decisions.data.reverse(), receipts: receipts.data.reverse(),
      events: store.list('auditEvents', ownership).reverse()
    };
  }

  async function run(command) {
    validate(command);
    const { type, id, reason } = command;
    if (type === 'create') return grant(command);
    if (type === 'verify') {
      const receipt = await call(reader, 'receipts/' + id);
      return call(reader, 'receipts/verify', { receipt });
    }
    if (type === 'revoke') {
      return call(admin, 'mandates/' + id + '/revoke', { reason: reason ?? 'Revoked in the local console.' });
    }
    const item = await call(reviewer, 'approval-inbox/' + id);
    const mandate = await call(reader, 'mandates/' + item.mandateId);
    if (!item.actionable || mandate.status !== 'ACTIVE') {
      throw new DomainError('NOT_ACTIONABLE', 'This request is no longer actionable.', 409);
    }
    return call(reviewer, 'approvals/' + id + '/decide', {
      decision: type === 'approve' ? 'APPROVED' : 'REJECTED', reason
    });
  }

  return { snapshot, run, close };
}
