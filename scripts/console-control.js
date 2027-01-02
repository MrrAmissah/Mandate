import { createPostgresPool, PostgresStore } from '../src/store/postgres-store.js';
import { maintain } from '../src/review/maintenance.js';

const [action,tenantId,environment,target,reason,name,role,...extra] = process.argv.slice(2);
if (extra.length || !target || !reason || process.env.MANDATE_CONFIRM_TENANT !== tenantId) {
  throw Error('Expected MANDATE_CONFIRM_TENANT and action tenantId environment target reason [name [role]]');
}
const store = new PostgresStore(await createPostgresPool({ connectionString:process.env.DATABASE_URL,ssl:true,max:1 }));
try {
  const event = await store.transaction(view => maintain(view,{ action,tenantId,environment,target,reason,name,role }));
  console.log(JSON.stringify({ action,tenantId,environment,target,eventId:event.id }));
} catch {
  console.error('Control operation unconfirmed. Inspect tenant state and the audit log before retrying.');
  process.exitCode = 1;
} finally { await store.close(); }
