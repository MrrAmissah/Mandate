import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createSession } from './session.js';

export async function playground() {
  let session = await createSession();
  let busy = false;
  const files = new Map();
  for (const [path, file, mime] of [
    ['/', 'index.html', 'text/html'], ['/ui.js', 'ui.js', 'text/javascript'],
    ['/ui.css', 'ui.css', 'text/css'], ['/logo.png', '../../assets/mandate-raven.png', 'image/png'],
    ['/openapi.yaml', '../../openapi.yaml', 'text/plain'],
    ['/openapi/action-attempts.yaml', '../../openapi/action-attempts.yaml', 'text/plain']
  ]) files.set(path, [await readFile(new URL(file, import.meta.url)), mime]);
  const server = createServer(async (req, res) => {
    function send(status, body = {}, type = 'application/json') {
      res.writeHead(status, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'"
      });
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    }
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) return send(403);
    if (req.method === 'GET' && files.has(req.url)) return send(200, ...files.get(req.url));
    if (busy) return send(409);
    if (req.method === 'GET' && req.url === '/state') return send(200, session.state);
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-playground'] !== '1'
        || !req.url.startsWith('/run/')) return send(403);
    busy = true;
    try {
      const command = req.url.slice(5);
      if (command === 'reset') {
        const previous = session;
        session = await createSession();
        previous.close();
      } else if (!await session.run(command)) return send(409);
      send(200, session.state);
    } catch (error) {
      session.state.phase = 'STOPPED';
      send(409, { code: /^[A-Z_]+$/.test(error.message) ? error.message : 'SESSION_ERROR' });
    } finally { busy = false; }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + host;
  server.once('close', () => session.close());
  return { server, origin };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { origin } = await playground();
  console.log('Local Mandate playground · ' + origin);
}
