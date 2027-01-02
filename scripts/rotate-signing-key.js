import { readFile } from 'node:fs/promises';
import { createPostgresPool, PostgresStore } from '../src/store/postgres-store.js';
import { rotateSigningKey, rotationCandidate, RotationError } from '../src/crypto/signing-key-rotation.js';

async function main(env, args) {
  if (args.length && (args.length !== 2 || args[0] !== '--apply' || !/^[a-f0-9]{64}$/.test(args[1]))) {
    throw new RotationError('EXPECTED_PREVIEW_OR_APPLY_DIGEST');
  }
  const candidate = rotationCandidate({
    tenantId: env.MANDATE_TENANT_ID, environment: env.MANDATE_ENVIRONMENT,
    keyId: env.MANDATE_NEXT_KEY_ID, ticket: env.MANDATE_ROTATION_TICKET,
    disposition: env.MANDATE_PREVIOUS_KEY_ACTION ?? 'RETIRE',
    publicKeyPem: await readFile(env.MANDATE_NEXT_PUBLIC_KEY_FILE, 'utf8'),
    privateKeyPem: await readFile(env.MANDATE_NEXT_PRIVATE_KEY_FILE, 'utf8')
  });
  if (!env.DATABASE_URL || ![undefined, 'true', 'false'].includes(env.MANDATE_DATABASE_SSL)) {
    throw new RotationError('INVALID_DATABASE_CONFIG');
  }
  const store = new PostgresStore(await createPostgresPool({
    connectionString:env.DATABASE_URL, max:1, ssl:env.MANDATE_DATABASE_SSL === 'true'
  }));
  try {
    console.log(JSON.stringify(await rotateSigningKey(store, candidate, args[1])));
  } finally {
    await store.close();
  }
}

main(process.env, process.argv.slice(2)).catch(error => {
  console.error(JSON.stringify({ code: error instanceof RotationError ? error.message : 'ROTATION_FAILED' }));
  process.exitCode = 1;
});
