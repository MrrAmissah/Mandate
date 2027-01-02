// Run only against the disposable cluster in verify-local.sh.
import assert from 'node:assert/strict';
import { createPostgresPool } from '../src/store/postgres-store.js';
import { createPostgresHealthPool } from '../src/store/postgres-health-pool.js';

const connectionString = process.env.DATABASE_URL;
assert.equal(new URL(connectionString).hostname, '127.0.0.1');
for (const createPool of [createPostgresPool, createPostgresHealthPool]) {
  const pool = await createPool({ connectionString, ssl: true, connectionTimeoutMillis: 3000 });
  try {
    const query = () => pool.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    if (process.argv[2] === '--untrusted') {
      await assert.rejects(query(), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    } else {
      const result = await query();
      assert.equal(result.rows[0].ssl, true);
    }
  } finally {
    await pool.end();
  }
}
console.log(process.argv[2] === '--untrusted' ? 'Untrusted PostgreSQL certificate rejected' : 'Verified PostgreSQL TLS for runtime and readiness');
