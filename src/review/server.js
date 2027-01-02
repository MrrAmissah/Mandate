import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { listApprovalInbox } from '../application/approval-inbox.js';
import { commitDecision } from '../application/commit-decision.js';
import { assertCredentialUsable } from '../auth/api-credentials.js';
import { API_SCOPES, requireScope } from '../auth/authentication.js';
import { DomainError } from '../domain/errors.js';
import { withAdmission } from '../http/admission.js';
import { readJson, sendJson } from '../http/utils.js';
import { administer, controlRole, matchesRole, overview, validateEnrollment } from './administration.js';

const read = API_SCOPES.APPROVAL_INBOX_READ;
const vote = API_SCOPES.APPROVALS_DECIDE;
function deny(status = 403) {
  throw new DomainError('REVIEW_DENIED', 'Review unavailable.', status);
}

function registry(bindings) {
  if (!Array.isArray(bindings) || !bindings.length || bindings.length > 1000) throw Error('Invalid review registry');
  const peers = new Map(), keys = new Set();
  for (const { fingerprint, tenantId, environment, credentialId, role, name } of bindings) {
    const key = [tenantId, environment, credentialId].join(':');
    if (![fingerprint, tenantId, credentialId].every(v => typeof v === 'string') ||
        !/^[A-F0-9]{64}$/.test(fingerprint) || !/^ten_[\w-]+$/.test(tenantId) ||
        !['live', 'test'].includes(environment) || !/^key_[\w-]+$/.test(credentialId) ||
        peers.has(fingerprint) || keys.has(key)) throw Error('Invalid or duplicate review binding');
    if (role !== undefined) validateEnrollment({ role, name, credentialId, environment });
    peers.set(fingerprint, { ownership: { tenantId, environment }, credentialId, role, name });
    keys.add(key);
  }
  return peers;
}

async function authenticate(view, { ownership, credentialId, role }) {
  const credential = assertCredentialUsable(await view.get('apiCredentials', ownership, credentialId));
  if (credential.revokedAt || credential.id !== credentialId || credential.tenantId !== ownership.tenantId ||
      credential.environment !== ownership.environment || credential.scopes.some(s => s !== read && s !== vote)) deny();
  if (role && !matchesRole(role, credential.scopes)) deny();
  requireScope(credential, read);
  // Also enforce active tenant, current scopes and database-time expiry, as in API authentication.
  if (!await view.markCredentialUsed(credential)) deny(401);
  return { ...ownership, credentialId, scopes: credential.scopes };
}

export async function createReviewServer({ store, origin, bindings, key, cert, ca, clock = Date.now }) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin) throw Error('Expected a canonical HTTPS origin');
  const peers = registry(bindings);
  const sessions = new Map();
  const assets = new Map();
  for (const [path, file, type] of [
    ['/admin', 'admin.html', 'text/html'], ['/admin.js', 'admin.js', 'text/javascript'],
    ['/', 'index.html', 'text/html'], ['/review.js', 'review.js', 'text/javascript'],
    ['/review.css', 'review.css', 'text/css'], ['/logo.png', '../../assets/mandate-raven.png', 'image/png']
  ]) assets.set(path, [await readFile(new URL(file, import.meta.url)), type]);
  const server = createServer({
    key, cert, ca, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: true,
    headersTimeout: 5000, requestTimeout: 10000, handshakeTimeout: 5000, keepAliveTimeout: 3000
  }, withAdmission(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', "default-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'");
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    const requestId = 'req_' + randomUUID();
    res.setHeader('x-request-id', requestId);
    try {
      const peer = req.socket.getPeerCertificate();
      const fingerprint = peer?.fingerprint256?.replaceAll(':', '');
      const binding = peers.get(fingerprint);
      if (!req.socket.authorized || !binding || !(Date.parse(peer.valid_to) > clock()) ||
          req.headers.host !== url.host || (req.headers.origin !== undefined && req.headers.origin !== origin) ||
          (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) deny();
      const { ownership, credentialId } = binding;
      const control = controlRole(binding.role);
      if (req.method === 'GET' && assets.has(req.url)) {
        if (req.url === '/' && control) {
          res.writeHead(303, { location: '/admin' });
          return res.end();
        }
        if (req.url.startsWith('/admin') && !control) deny();
        const [bytes, type] = assets.get(req.url);
        res.writeHead(200, { 'content-type': type });
        return res.end(bytes);
      }
      if (control) {
        if (req.method === 'GET' && req.url === '/operators') {
          const state = await store.transaction(view => overview(view, binding, peers));
          const token = randomUUID();
          sessions.set(fingerprint, { token, until:clock() + 120000, operators:state.operators });
          return sendJson(res, 200, { ...state, token });
        }
        if (req.method !== 'POST' || req.url !== '/control' || req.headers.origin !== origin ||
            req.headers['content-type'] !== 'application/json') deny();
        const body = await readJson(req);
        const session = sessions.get(fingerprint);
        if (!session || session.token !== req.headers['x-review-token'] || session.until <= clock()) deny(409);
        sessions.delete(fingerprint);
        const result = await store.transaction(view => {
          if (clock() >= session.until) deny(409);
          return administer(view, binding, session, body, requestId);
        });
        return sendJson(res, 200, result);
      }
      if (req.method === 'GET' && req.url === '/inbox') {
        const authentication = await authenticate(store, binding);
        const rows = await listApprovalInbox({ view: store, ownership, authentication, limit: 50 });
        const items = rows.slice(0, 50);
        const token = authentication.scopes.includes(vote) ? randomUUID() : null;
        // Only the most recent tab may submit. Never retain action contexts in the session.
        sessions.set(fingerprint, { token, until: clock() + 300000, visible: new Map(
          items.filter(i => i.actionable).map(i => [i.id, { assignment: i.assignment.id, approver: i.approver.id }])
        ) });
        return sendJson(res, 200, { ...ownership, credentialId, items, token, more: rows.length > 50 });
      }
      if (req.method !== 'POST' || req.url !== '/decision' || req.headers.origin !== origin ||
          req.headers['content-type'] !== 'application/json') deny();
      const body = await readJson(req);
      const session = sessions.get(fingerprint);
      if (!session?.token || session.token !== req.headers['x-review-token'] || session.until <= clock()) deny(409);
      sessions.delete(fingerprint);
      const visible = session.visible.get(body?.id);
      if (!visible || visible.assignment !== body.assignmentId || Object.keys(body).length !== 4 ||
          !['APPROVED', 'REJECTED'].includes(body.decision) ||
          typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 2000) deny(400);
      const result = await store.transaction(async transaction => {
        const authentication = await authenticate(transaction, binding);
        if (clock() >= session.until) deny(409);
        return commitDecision({
          transaction, ownership, authentication, requestId, id: body.id,
          expectedAssignmentId: visible.assignment, expectedApproverId: visible.approver,
          body: { decision: body.decision, reason: body.reason.trim() }
        });
      });
      return sendJson(res, 200, { status: result.status });
    } catch (error) {
      const status = error instanceof DomainError && error.status < 500 ? error.status : 500;
      return sendJson(res, status, { code: status === 500 ? 'REVIEW_FAILED' : 'REVIEW_UNAVAILABLE', requestId });
    }
  }));
  server.maxConnections = 128;
  server.maxRequestsPerSocket = 100;
  return server;
}
