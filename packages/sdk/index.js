import { MandateError, readObject } from './response.js';
export { MandateError };
import { randomUUID } from 'node:crypto';
export { createProtectedRouter, githubBranchTool, githubBranchRequest } from './integrations.js';

function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new TypeError('Invalid identifier');
  }
  return value;
}

export function createMandateClient({ baseUrl, apiKey, timeoutMs = 10000, fetchImpl = globalThis.fetch }) {
  const url = new URL(baseUrl);
  const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000 ||
      typeof apiKey !== 'string' || !/^[!-~]+$/.test(apiKey)) {
    throw new TypeError('Expected an HTTPS origin, a credential and a bounded timeout');
  }
  async function post(path, body, key = randomUUID()) {
    identifier(key);
    let response;
    try {
      response = await fetchImpl(url.origin + '/v1/' + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'idempotency-key': key },
        body: JSON.stringify(body)
      });
      const data = await readObject(response);
      if (!response.ok) {
        const code = data.error?.code;
        throw new MandateError(typeof code === 'string' && /^[A-Z0-9_]{1,96}$/.test(code)
          ? code : 'HTTP_ERROR', response.status);
      }
      return data;
    } catch (error) {
      if (error instanceof MandateError) throw error;
      throw new MandateError(response ? 'INVALID_RESPONSE' : 'TRANSPORT_ERROR', response?.status);
    }
  }
  return Object.freeze({
    createMandate: (input, key) => post('mandates', input, key),
    createApprover: (input, key) => post('approver-identities', input, key),
    authorize: (input, key) => post('authorize', input, key),
    requestApproval: (input, key) => post('approvals', input, key),
    decide: (id, input, key) => post('approvals/' + identifier(id) + '/decide', input, key),
    reserve: (decisionId, key) => post('action-attempts', { decisionId: identifier(decisionId) }, key),
    complete: (id, input, key) => post('action-attempts/' + identifier(id) + '/complete', input, key),
    receipt: (actionAttemptId, key) => post('receipts', { actionAttemptId: identifier(actionAttemptId) }, key),
    verify: (receipt, key) => post('receipts/verify', { receipt }, key)
  });
}
