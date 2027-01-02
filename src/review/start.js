import { readFile } from 'node:fs/promises';
import { createPostgresPool, PostgresStore } from '../store/postgres-store.js';
import { createReviewServer } from './server.js';

const env = process.env;
const origin = env.MANDATE_REVIEW_ORIGIN;
const port = Number(env.MANDATE_REVIEW_PORT ?? 8790);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid review port');
const file = name => readFile(env['MANDATE_REVIEW_' + name + '_FILE'], 'utf8');
const [key, cert, ca, registry] = await Promise.all(['KEY', 'CERT', 'CA', 'BINDINGS'].map(file));
const pool = await createPostgresPool({ connectionString: env.DATABASE_URL, ssl: true, max: 6 });
const store = new PostgresStore(pool);
const server = await createReviewServer({ store, origin, key, cert, ca, bindings: JSON.parse(registry) });
await pool.query('SELECT 1');
server.listen(port, env.MANDATE_REVIEW_HOST ?? '127.0.0.1', () => console.log('Reviewer service listening on port ' + port));
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  if (stopping) return;
  stopping = true;
  server.close(() => store.close());
});
