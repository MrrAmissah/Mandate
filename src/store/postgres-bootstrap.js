function ownership({ tenantId, environment }) {
  if (typeof tenantId !== 'string' || !/^ten_[A-Za-z0-9_-]+$/.test(tenantId)) {
    throw new TypeError('tenantId must be an opaque ten_ identifier.');
  }
  if (!['test', 'live'].includes(environment)) {
    throw new TypeError('environment must be test or live.');
  }
  return { tenantId, environment };
}

export async function ensurePostgresBootstrap(store, {
  tenantId,
  tenantName = 'Local tenant',
  environment,
  credential
}) {
  if (!store?.pool || typeof store.pool.connect !== 'function') {
    throw new TypeError('A PostgreSQL store is required.');
  }
  if (!credential || credential.tenantId !== tenantId || credential.environment !== environment) {
    throw new TypeError('The bootstrap credential must belong to the requested tenant and environment.');
  }

  const scope = ownership({ tenantId, environment });
  const client = await store.pool.connect();
  let locked = false;

  try {
    await client.query(
      'SELECT pg_advisory_lock(hashtextextended($1, 0))',
      ['mandate:bootstrap']
    );
    locked = true;
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO mandate.tenants (id, name, status, created_at, updated_at)
       VALUES ($1,$2,'ACTIVE',now(),now())
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, updated_at = now()`,
      [scope.tenantId, tenantName]
    );
    await client.query(
      `INSERT INTO mandate.api_credentials
        (tenant_id, environment, id, name, secret_hash, prefix, last_four, scopes, status,
         created_at, expires_at, revoked_at, revocation_reason, last_used_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ACTIVE',$9,$10,NULL,NULL,NULL)
       ON CONFLICT (tenant_id, environment, id) DO NOTHING`,
      [scope.tenantId, scope.environment, credential.id, credential.name,
        credential.secretHash, credential.prefix, credential.lastFour, credential.scopes,
        credential.createdAt, credential.expiresAt]
    );
    // A restarting replica must not rotate secrets, broaden scopes or clear expiry.
    const existing = await client.query(
      `SELECT 1 FROM mandate.api_credentials c JOIN mandate.tenants t ON t.id=c.tenant_id
       WHERE c.tenant_id=$1 AND c.environment=$2 AND c.id=$3 AND c.secret_hash=$4
         AND c.scopes @> $5::text[] AND c.scopes <@ $5::text[]
         AND t.status='ACTIVE' AND c.status='ACTIVE'
         AND (c.expires_at IS NULL OR c.expires_at > clock_timestamp())`,
      [scope.tenantId, scope.environment, credential.id, credential.secretHash, credential.scopes]
    );
    if (!existing.rowCount) throw new Error('Bootstrap credential is inactive or differs from persisted authority.');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (locked) {
      await client.query(
        'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
        ['mandate:bootstrap']
      ).catch(() => {});
    }
    client.release();
  }
}
