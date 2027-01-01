import { createHmac, timingSafeEqual } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIPv4 } from 'node:net';

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// This transport makes IPv4 connections only. No fallback to another family
// or to a second, potentially different DNS resolution is allowed.
const blocked = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '168.63.129.16/32', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
  '224.0.0.0/4', '240.0.0.0/4'
]) {
  const [ip, prefix] = range.split('/');
  blocked.addSubnet(ip, Number(prefix));
}

export function validateWebhookUrl(url) {
  const invalid = () => failure('WEBHOOK_INVALID_URL');
  if (typeof url !== 'string' || url.length > 2048 ||
      !/^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-z0-9_./~-]*)?$/i.test(url)) throw invalid();
  let target;
  try { target = new URL(url); } catch { throw invalid(); }
  if (!target || target.hostname.length > 253 || isIPv4(target.hostname) ||
      !target.hostname.includes('.') || /\.(localhost|local|internal|arpa|onion)$/.test(target.hostname) ||
      target.hostname.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      target.pathname.includes('//') || /\/\.{1,2}(?:\/|$)/.test(url)) throw invalid();
  return target.href;
}

function bytes(value, max) {
  if (!(typeof value === 'string' || Buffer.isBuffer(value)) ||
      value.length === 0 || value.length > max || Buffer.byteLength(value) > max) {
    throw failure('WEBHOOK_INVALID_INPUT');
  }
  return Buffer.from(value);
}

function mac(secret, id, timestamp, body) {
  const key = bytes(secret, 128);
  if (key.length < 32 || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw failure('WEBHOOK_INVALID_INPUT');
  }
  return createHmac('sha256', key).update(`v1.${id}.${timestamp}.`).update(body).digest();
}

export function signWebhook({ secret, id, body }) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = mac(secret, id, timestamp, bytes(body, 262144));
  return {
    'x-mandate-id': id,
    'x-mandate-timestamp': timestamp,
    'x-mandate-signature': 'v1=' + digest.toString('hex')
  };
}

// Use the unparsed HTTP body. The receiver must separately deduplicate IDs.
export function verifyWebhook(input) {
  try {
    const { secret, headers, body } = input;
    const read = name => headers instanceof Headers ? headers.get(name)
      : Object.hasOwn(headers, name) ? headers[name] : undefined;
    const id = read('x-mandate-id');
    const timestamp = read('x-mandate-timestamp');
    const signature = read('x-mandate-signature');
    if (typeof timestamp !== 'string' || !/^[1-9]\d{9,11}$/.test(timestamp) ||
        Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300 ||
        typeof signature !== 'string' || !/^v1=[a-f0-9]{64}$/.test(signature)) return false;
    const expected = mac(secret, id, timestamp, bytes(body, 262144));
    return timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex'));
  } catch {
    return false;
  }
}

export async function deliverWebhook({ url, secret, id, body, timeoutMs = 5000, signal }) {
  const target = new URL(validateWebhookUrl(url));
  const payload = bytes(body, 262144);
  const signed = signWebhook({ secret, id, body: payload });
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw failure('WEBHOOK_INVALID_TIMEOUT');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw failure('WEBHOOK_INVALID_INPUT');
  if (signal?.aborted) throw failure('WEBHOOK_ABORTED');

  const resolver = new Resolver();
  return new Promise((resolve, reject) => {
    let request;
    let settled = false;
    const abort = () => finish('WEBHOOK_ABORTED');
    const timer = setTimeout(() => finish('WEBHOOK_TIMEOUT'), timeoutMs);
    function finish(code, statusCode) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolver.cancel();
      request?.destroy();
      if (code) reject(failure(code));
      else resolve({ statusCode });
    }

    signal?.addEventListener('abort', abort, { once: true });
    resolver.resolve4(target.hostname + '.').then(addresses => {
      if (settled) return;
      if (!addresses.length || addresses.some(ip => !isIPv4(ip) || blocked.check(ip))) {
        return finish('WEBHOOK_UNSAFE_DESTINATION');
      }
      // Connect to the checked numeric address while authenticating the DNS name.
      request = https.request({
        method: 'POST', hostname: addresses[0], port: 443, path: target.pathname,
        servername: target.hostname, rejectUnauthorized: true, minVersion: 'TLSv1.2',
        agent: false, maxHeaderSize: 16384,
        headers: {
          host: target.hostname, 'content-type': 'application/json',
          'content-length': payload.length, ...signed
        }
      }, response => {
        const { statusCode } = response;
        response.destroy();
        if (statusCode >= 200 && statusCode < 300) {
          // Do not acknowledge a receiver that replies before the upload finishes.
          if (!request.writableFinished) return finish('WEBHOOK_INCOMPLETE_UPLOAD');
          finish(null, statusCode);
        }
        else finish('WEBHOOK_HTTP_' + statusCode);
      });
      request.on('error', () => finish('WEBHOOK_NETWORK_FAILURE'));
      request.end(payload);
    }, () => finish('WEBHOOK_DNS_FAILURE')).catch(() => finish('WEBHOOK_NETWORK_FAILURE'));
  });
}
