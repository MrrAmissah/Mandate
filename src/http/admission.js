import { performance } from 'node:perf_hooks';
import { resolveRequestId, sendJson } from './utils.js';

function bound(value, fallback, limit) {
  if (value === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(String(value)) || Number(value) > limit) {
    throw new Error('Invalid HTTP admission limit');
  }
  return Number(value);
}

// Global to one process. Never derive a client identity from forwarded headers.
export function withAdmission(handler, env = process.env, clock = () => performance.now()) {
  const rate = bound(env.MANDATE_HTTP_REQUESTS_PER_SECOND, 200, 100000);
  const capacity = bound(env.MANDATE_HTTP_MAX_ACTIVE, 64, 10000);
  let credit = rate, last = clock(), active = 0;
  return async (req, res) => {
    const requestId = resolveRequestId(req.headers['x-request-id']);
    function error(status, code, message, headers = {}) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      sendJson(res, status, { error: { code, message, requestId, details: null } }, {
        'x-request-id': requestId, connection: 'close', ...headers
      });
    }
    const now = clock();
    credit = Math.min(rate, credit + Math.max(0, now - last) * rate / 1000);
    last = now;
    if (credit < 1 || active >= capacity) {
      return error(429, 'RATE_LIMITED', 'Retry after one second.', { 'retry-after': '1' });
    }
    credit--;
    active++;
    try {
      if (!req.url.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) {
        return error(400, 'INVALID_REQUEST', 'Expected an origin-relative request.');
      }
      if (Number(req.headers['content-length']) > 256000) {
        return error(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 256 KB.');
      }
      await handler(req, res);
    } catch {
      error(500, 'INTERNAL_ERROR', 'The request failed.');
    } finally {
      active--;
    }
  };
}
