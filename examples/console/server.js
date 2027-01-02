import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createSession } from './session.js';

const headers = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
};

export async function startConsole() {
  const files = new Map();
  for (const [path, file, type] of [
    ['/', 'index.html', 'text/html'], ['/console.js', 'console.js', 'text/javascript'],
    ['/console.css', 'console.css', 'text/css'], ['/logo.png', '../../assets/mandate-raven.png', 'image/png']
  ]) files.set(path, [await readFile(new URL(file, import.meta.url)), type]);
  let session = await createSession();
  let revision = randomUUID();
  let busy = false;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    function send(status, data, type = 'application/json') {
      res.writeHead(status, { ...headers, 'content-type': type });
      res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    }
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
      return send(403, { code: 'FORBIDDEN' });
    }
    if (req.method === 'GET' && files.has(req.url)) return send(200, ...files.get(req.url));
    const read = req.method === 'GET' && req.url === '/state';
    if (!read && (req.method !== 'POST' || req.url !== '/commands' || req.headers.origin !== origin ||
        req.headers['content-type'] !== 'application/json')) return send(403, { code: 'FORBIDDEN' });
    if (busy || (!read && req.headers['x-console-revision'] !== revision)) return send(409, { code: 'REFRESH_REQUIRED' });
    busy = true;
    try {
      if (read) return send(200, { revision, state: await session.snapshot() });
      const size = Number(req.headers['content-length']);
      if (!Number.isInteger(size) || size < 2 || size > 4096) return send(413, { code: 'INVALID_SIZE' });
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      const command = JSON.parse(body);
      if (!command || !['reset', 'approve', 'reject', 'revoke', 'create', 'verify'].includes(command.type)) {
        return send(400, { code: 'INVALID_COMMAND' });
      }
      // Consume the revision before dispatch. A lost response must never silently repeat a write.
      revision = randomUUID();
      let result;
      if (command.type === 'reset') {
        const old = session;
        session = await createSession();
        await old.close();
      } else result = await session.run(command);
      return send(200, { revision, state: await session.snapshot(), result });
    } catch (error) {
      const status = error instanceof SyntaxError ? 400 : (error.status >= 400 && error.status < 500 ? error.status : 500);
      return send(status, { code: /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'COMMAND_FAILED' });
    } finally { busy = false; }
  });
  server.maxConnections = 32;
  server.once('close', () => session.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + host;
  return { server, origin };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { origin } = await startConsole();
  console.log('Mandate Console · Local sandbox · ' + origin);
}
