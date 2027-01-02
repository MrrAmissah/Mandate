import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { createRuntime } from '../src/runtime.js';
import { createServerHandler } from '../src/http/server-handler.js';
import { deleteExpiredIdempotencyBatch } from '../src/application/idempotency-retention.js';
import { OutboxDispatcher } from '../src/outbox/dispatcher.js';
import { PostgresOutboxQueue } from '../src/outbox/postgres-outbox-queue.js';
import { endpointId, webhookHandler } from '../src/webhooks/worker.js';
import { DELIVERY } from '../src/webhooks/subscriptions.js';
import { PostgresStore } from '../src/store/postgres-store.js';
import { createApiCredential } from '../src/auth/api-credentials.js';
import { createMandate } from '../src/domain/mandates.js';
import { evaluateAuthorization } from '../src/domain/authorization.js';
import { reserveActionAttempt } from '../src/application/action-attempt-service.js';
import { lockReceiptForSupersession } from '../src/store/receipt-supersession.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { applyMigrations } from '../src/store/postgres-migrations.js';
import {
  applyDatabaseRolePolicy,
  parseDatabaseRolePolicyConfig
} from '../src/deployment/database-role-policy.js';

const databaseUrl = process.env.DATABASE_URL;
const postgresTest = databaseUrl ? test : test.skip;

function quoteIdentifier(value) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Unsafe test role identifier.');
  return `"${value}"`;
}

function quoteServerIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function quoteLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function roleConnectionString(connectionString, role, password) {
  const url = new URL(connectionString);
  url.username = role;
  url.password = password;
  return url.toString();
}

async function verifyLiveRuntime({ apiUrl, workerPool, cleanupPool, suffix }) {
  const ownership = { tenantId: 'ten_live_' + suffix, environment: 'live' };
  const key = randomUUID();
  const signing = generateKeyPairSync('ed25519');
  const url = 'https://hooks.example.com/approval';
  const runtime = await createRuntime({ env: {
    DATABASE_URL: apiUrl, MANDATE_STORE: 'postgres', MANDATE_ENVIRONMENT: 'live',
    MANDATE_TENANT_ID: ownership.tenantId, MANDATE_API_KEY: key,
    MANDATE_API_CREDENTIAL_ID: 'key_owner_' + suffix,
    MANDATE_API_SCOPES: 'mandates:write,approvers:write,webhooks:write,webhooks:read',
    MANDATE_WEBHOOK_ENDPOINT_ID: endpointId(url),
    MANDATE_KEY_ID: 'key_signing_' + suffix,
    MANDATE_PRIVATE_KEY_PEM: signing.privateKey.export({ format: 'pem', type: 'pkcs8' }),
    MANDATE_PUBLIC_KEY_PEM: signing.publicKey.export({ format: 'pem', type: 'spki' })
  } });
  const server = createServer(createServerHandler(runtime));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async (path, body, secret = key) => {
      const res = await fetch(base + '/v1/' + path, {
        method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5000),
        headers: { 'x-api-key': secret, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify(body)
      });
      const result = await res.json();
      assert.ok(res.ok, path + ' ' + res.status + ' ' + result.error?.code);
      return result;
    };
    const issue = async (name, scopes) => {
      const pair = createApiCredential({ ...ownership, name, scopes });
      await runtime.store.save('apiCredentials', ownership, pair.credential);
      return pair;
    };
    const agent = await issue('agent', ['authorizations:write', 'approvals:write',
      'approvals:read', 'action_attempts:write', 'receipts:write', 'receipts:read']);
    const reviewers = [];
    const group = await call('approver-groups', { name: 'Release' });
    const approverIds = [];
    for (const name of ['Alice', 'Bob']) {
      const reviewer = await issue(name, ['approvals:decide', 'approval_inbox:read']);
      const actor = await call('approver-identities', { displayName: name, credentialId: reviewer.credential.id });
      await call('approver-groups/' + group.id + '/members', { approverId: actor.id });
      approverIds.push(actor.id);
      reviewers.push(reviewer.secret);
    }
    const subscription = await call('webhook-subscriptions', { endpointId: endpointId(url) });
    const mandate = await call('mandates', {
      principalId: 'owner', agentId: 'agent', purpose: 'Release reviewed totals',
      resources: ['report'], allowedActions: ['release'], approvalRequiredActions: ['release'],
      constraints: { max: { rows: 50 } },
      approvalPolicy: { groupId: group.id, approverIds, requiredApprovals: 2 }
    });
    const request = {
      mandateId: mandate.id, agentId: 'agent', resource: 'report', action: 'release', context: { rows: 5 }
    };
    assert.equal((await call('authorize', request, agent.secret)).outcome, 'REQUIRE_APPROVAL');
    const approval = await call('approvals', {
      ...request, assignment: { type: 'GROUP', id: group.id },
      summary: 'Release totals', expiresAt: new Date(Date.now() + 60000).toISOString()
    }, agent.secret);
    for (const [index, secret] of reviewers.entries()) {
      const inbox = await call('approval-inbox/' + approval.id, undefined, secret);
      assert.deepEqual(inbox.context, request.context);
      const vote = await call('approvals/' + approval.id + '/decide', { decision: 'APPROVED' }, secret);
      assert.equal(vote.status, index === 0 ? 'PENDING' : 'APPROVED');
    }
    const decision = await call('authorize', { ...request, approvalId: approval.id }, agent.secret);
    assert.equal(decision.outcome, 'ALLOW');
    assert.equal((await call('approvals/' + approval.id, undefined, agent.secret)).status, 'CONSUMED');
    const attempt = await call('action-attempts', { decisionId: decision.id }, agent.secret);
    const completed = await call('action-attempts/' + attempt.id + '/complete', {
      executionStatus: 'SUCCEEDED', tool: 'report.release',
      inputHash: 'sha256:' + 'a'.repeat(64), outputHash: 'sha256:' + 'b'.repeat(64)
    }, agent.secret);
    assert.equal(completed.status, 'COMPLETED');
    const receipt = await call('receipts', { actionAttemptId: attempt.id }, agent.secret);
    assert.equal((await call('receipts/verify', { receipt }, agent.secret)).valid, true);
    const correction = await call('receipts/' + receipt.id + '/supersede', { reason: 'Test correction' }, agent.secret);
    assert.equal((await call('receipts/verify', { receipt: correction }, agent.secret)).valid, true);

    const queue = new PostgresOutboxQueue(workerPool);
    const received = [];
    const handler = webhookHandler({
      ...ownership, view: { queryable: workerPool }, url, secret: randomUUID(),
      send: async ({ body }) => received.push(JSON.parse(body))
    });
    const worker = new OutboxDispatcher({
      scope: ownership, workerId: 'role-proof', queue, now: () => queue.databaseNow(),
      handlers: { [DELIVERY]: handler }
    });
    for (let i = 0; i < 3; i++) assert.equal((await worker.pollOnce()).kind, 'PROCESSED');
    assert.equal((await worker.pollOnce()).kind, 'IDLE');
    assert.deepEqual(received.map(item => item.type).sort(),
      ['approval.decided', 'approval.requested', 'approval.vote_recorded']);
    const deliveries = await call('webhook-subscriptions/' + subscription.id + '/deliveries');
    assert.equal(deliveries.items.length, 3);
    for (const item of deliveries.items) {
      assert.equal(item.status, 'PROCESSED');
      assert.ok(received.some(event => event.id === item.auditEventId && event.approvalId === approval.id));
    }
    assert.equal((await deleteExpiredIdempotencyBatch(cleanupPool, ownership)).deletedCount, 0);
    const locked = await cleanupPool.query(
      `UPDATE mandate.idempotency_records SET response_status=418
       WHERE tenant_id=$1 AND environment='live' AND scope='authorize' RETURNING response_status`,
      [ownership.tenantId]);
    assert.equal(locked.rowCount, 2);
    assert.ok(locked.rows.every(row => row.response_status === 200));
    await assert.rejects(cleanupPool.query(
      'UPDATE mandate.idempotency_records SET response_body=response_body WHERE false'), { code: '42501' });
    const columns = await cleanupPool.query(
      `SELECT column_name FROM information_schema.column_privileges
       WHERE grantee=current_user AND table_schema='mandate' AND table_name='idempotency_records'
       AND privilege_type='UPDATE'`);
    assert.deepEqual(columns.rows.map(row => row.column_name), ['response_status']);
  } finally {
    server.close();
    await runtime.close();
  }
}

async function tablePrivilege(client, role, table, action) {
  const result = await client.query(
    'SELECT has_table_privilege($1, $2, $3) AS allowed',
    [role, table, action]
  );
  return result.rows[0].allowed;
}

async function columnPrivilege(client, role, table, column, action) {
  const result = await client.query(
    'SELECT has_column_privilege($1, $2, $3, $4) AS allowed',
    [role, table, column, action]
  );
  return result.rows[0].allowed;
}

async function databasePrivilege(client, role, database, action) {
  const result = await client.query(
    'SELECT has_database_privilege($1, $2, $3) AS allowed',
    [role, database, action]
  );
  return result.rows[0].allowed;
}

async function schemaPrivilege(client, role, schema, action) {
  const result = await client.query(
    'SELECT has_schema_privilege($1, $2, $3) AS allowed',
    [role, schema, action]
  );
  return result.rows[0].allowed;
}

async function sequencePrivilege(client, role, sequence, action) {
  const result = await client.query(
    'SELECT has_sequence_privilege($1, $2, $3) AS allowed',
    [role, sequence, action]
  );
  return result.rows[0].allowed;
}

async function routinePrivilege(client, role, routine, action = 'EXECUTE') {
  const result = await client.query(
    'SELECT has_function_privilege($1, $2, $3) AS allowed',
    [role, routine, action]
  );
  return result.rows[0].allowed;
}

postgresTest('database role policy quiesces sessions and removes current, future and ownership authority', async (t) => {
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8);
  const roles = {
    api: `mdt_api_${suffix}`,
    expiry: `mdt_exp_${suffix}`,
    approvalExpiry: `mdt_aexp_${suffix}`,
    outbox: `mdt_out_${suffix}`,
    maintenance: `mdt_mnt_${suffix}`,
    operator: `mdt_opr_${suffix}`
  };
  const apiPassword = `MdtApi${suffix}A1`;
  const parentRole = `mdt_parent_${suffix}`;
  const customSchema = `mdt_schema_${suffix}`;
  const existingTable = `existing_table_${suffix}`;
  const existingSequence = `existing_sequence_${suffix}`;
  const existingFunction = `existing_function_${suffix}`;
  const existingProcedure = `existing_procedure_${suffix}`;
  const mandateProcedure = `mandate_procedure_${suffix}`;
  const ownedType = `owned_type_${suffix}`;
  const futureTable = `future_table_${suffix}`;
  const futureSequence = `future_sequence_${suffix}`;
  const futureFunction = `future_function_${suffix}`;
  const futureProcedure = `future_procedure_${suffix}`;
  const customFutureTable = `custom_future_table_${suffix}`;
  const customFutureFunction = `custom_future_function_${suffix}`;
  const allRoles = [...Object.values(roles), parentRole];
  const client = await pool.connect();
  let runtimePool;
  let runtimeClient;
  let databaseName;
  let deploymentRoleName;
  try {
    const authority = await client.query(
      `SELECT rolsuper,
              rolsuper OR rolcreaterole AS can_manage_roles,
              current_database() AS database_name,
              current_user AS deployment_role_name
         FROM pg_roles
        WHERE rolname = current_user`
    );
    if (!authority.rows[0]?.rolsuper || !authority.rows[0]?.can_manage_roles) {
      t.skip('PostgreSQL test user must be a superuser for session-quiescence and disposable-role proof.');
      return;
    }
    databaseName = authority.rows[0].database_name;
    deploymentRoleName = authority.rows[0].deployment_role_name;

    await applyMigrations(pool, { logger: { log() {} } });
    await client.query(
      `CREATE ROLE ${quoteIdentifier(roles.api)} LOGIN PASSWORD ${quoteLiteral(apiPassword)}
       NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
    );
    for (const role of [...Object.values(roles).slice(1), parentRole]) {
      await client.query(
        `CREATE ROLE ${quoteIdentifier(role)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
      );
    }

    await client.query(`CREATE SCHEMA ${quoteIdentifier(customSchema)}`);
    await client.query(`CREATE TABLE ${quoteIdentifier(customSchema)}.${quoteIdentifier(existingTable)} (id integer, payload text)`);
    await client.query(`CREATE SEQUENCE ${quoteIdentifier(customSchema)}.${quoteIdentifier(existingSequence)}`);
    await client.query(
      `CREATE FUNCTION ${quoteIdentifier(customSchema)}.${quoteIdentifier(existingFunction)}()
       RETURNS integer LANGUAGE sql AS 'SELECT 1'`
    );
    await client.query(
      `CREATE PROCEDURE ${quoteIdentifier(customSchema)}.${quoteIdentifier(existingProcedure)}()
       LANGUAGE plpgsql AS 'BEGIN NULL; END;'`
    );
    await client.query(
      `CREATE PROCEDURE mandate.${quoteIdentifier(mandateProcedure)}()
       LANGUAGE plpgsql AS 'BEGIN NULL; END;'`
    );
    await client.query(
      `CREATE TYPE ${quoteIdentifier(customSchema)}.${quoteIdentifier(ownedType)} AS ENUM ('one', 'two')`
    );

    await client.query(`GRANT CONNECT ON DATABASE ${quoteServerIdentifier(databaseName)} TO ${quoteIdentifier(roles.api)}`);
    await client.query(`GRANT CREATE ON DATABASE ${quoteServerIdentifier(databaseName)} TO ${quoteIdentifier(roles.api)}`);
    await client.query(`GRANT TEMPORARY ON DATABASE ${quoteServerIdentifier(databaseName)} TO ${quoteIdentifier(roles.api)}`);
    await client.query('GRANT CREATE ON SCHEMA public TO PUBLIC');
    await client.query(`GRANT CREATE, USAGE ON SCHEMA ${quoteIdentifier(customSchema)} TO PUBLIC`);
    await client.query(`GRANT SELECT ON ${quoteIdentifier(customSchema)}.${quoteIdentifier(existingTable)} TO PUBLIC`);
    await client.query(`GRANT UPDATE (payload) ON ${quoteIdentifier(customSchema)}.${quoteIdentifier(existingTable)} TO ${quoteIdentifier(roles.api)}`);
    await client.query(`GRANT USAGE ON SEQUENCE ${quoteIdentifier(customSchema)}.${quoteIdentifier(existingSequence)} TO ${quoteIdentifier(roles.api)}`);
    await client.query(`GRANT EXECUTE ON FUNCTION ${quoteIdentifier(customSchema)}.${quoteIdentifier(existingFunction)}() TO ${quoteIdentifier(roles.api)}`);
    await client.query(`GRANT EXECUTE ON PROCEDURE ${quoteIdentifier(customSchema)}.${quoteIdentifier(existingProcedure)}() TO PUBLIC`);
    await client.query(`GRANT EXECUTE ON PROCEDURE mandate.${quoteIdentifier(mandateProcedure)}() TO ${quoteIdentifier(roles.api)}`);
    await client.query('GRANT SELECT (id) ON mandate.outbox_dead_letter_replays TO PUBLIC');
    await client.query(`GRANT UPDATE (error_code) ON mandate.outbox_attempts TO ${quoteIdentifier(roles.api)}`);

    await client.query(`ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${quoteIdentifier(roles.api)}`);
    await client.query(`ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON ROUTINES TO ${quoteIdentifier(roles.api)}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA mandate GRANT SELECT ON TABLES TO ${quoteIdentifier(roles.api)}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA mandate GRANT USAGE ON SEQUENCES TO ${quoteIdentifier(roles.api)}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA mandate GRANT EXECUTE ON ROUTINES TO ${quoteIdentifier(roles.api)}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${quoteIdentifier(customSchema)} GRANT SELECT ON TABLES TO ${quoteIdentifier(roles.api)}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${quoteIdentifier(customSchema)} GRANT EXECUTE ON ROUTINES TO ${quoteIdentifier(roles.api)}`);

    runtimePool = new Pool({
      connectionString: roleConnectionString(databaseUrl, roles.api, apiPassword),
      max: 1
    });
    runtimeClient = await runtimePool.connect();
    runtimeClient.on('error', () => {});
    await runtimeClient.query('SELECT 1');

    await client.query(`GRANT ${quoteIdentifier(parentRole)} TO ${quoteIdentifier(roles.api)}`);
    await assert.rejects(
      applyDatabaseRolePolicy(client, { roles }),
      /participates in role inheritance/
    );
    await client.query(`REVOKE ${quoteIdentifier(parentRole)} FROM ${quoteIdentifier(roles.api)}`);
    await client.query(`GRANT ${quoteIdentifier(roles.api)} TO ${quoteIdentifier(parentRole)}`);
    await assert.rejects(
      applyDatabaseRolePolicy(client, { roles }),
      /participates in role inheritance/
    );
    await client.query(`REVOKE ${quoteIdentifier(roles.api)} FROM ${quoteIdentifier(parentRole)}`);

    await client.query(
      `ALTER TYPE ${quoteIdentifier(customSchema)}.${quoteIdentifier(ownedType)} OWNER TO ${quoteIdentifier(roles.api)}`
    );
    await assert.rejects(
      applyDatabaseRolePolicy(client, { roles }),
      /owns a protected object/
    );
    await client.query(
      `ALTER TYPE ${quoteIdentifier(customSchema)}.${quoteIdentifier(ownedType)} OWNER TO ${quoteServerIdentifier(deploymentRoleName)}`
    );

    const workerPassword = randomUUID();
    const cleanupPassword = randomUUID();
    await client.query(`ALTER ROLE ${quoteIdentifier(roles.outbox)} LOGIN PASSWORD ${quoteLiteral(workerPassword)}`);
    await client.query(`ALTER ROLE ${quoteIdentifier(roles.maintenance)} LOGIN PASSWORD ${quoteLiteral(cleanupPassword)}`);
    const result = await applyDatabaseRolePolicy(client, { roles });
    assert.equal(result.roles.api, roles.api);
    assert.equal(result.roles.approvalExpiry, roles.approvalExpiry);
    assert.equal(result.policyVersion, '2027-01-02.1');
    assert.ok(result.schemaNames.includes('mandate'));
    assert.ok(result.schemaNames.includes('public'));
    assert.ok(result.schemaNames.includes(customSchema));
    assert.ok(result.tableCount > 0);
    assert.ok(result.terminatedSessionCount >= 1);

    await assert.rejects(runtimeClient.query('SELECT 1'));
    runtimeClient.release(true);
    runtimeClient = null;
    await runtimePool.end();
    runtimePool = null;

    assert.equal(await tablePrivilege(client, roles.api, 'mandate.mandates', 'SELECT'), true);
    assert.equal(await tablePrivilege(client, roles.api, 'mandate.mandates', 'INSERT'), true);
    assert.equal(await tablePrivilege(client, roles.api, 'mandate.mandates', 'DELETE'), false);
    assert.equal(await tablePrivilege(client, roles.api, 'mandate.outbox_dead_letter_replays', 'INSERT'), false);
    assert.equal(
      await columnPrivilege(client, roles.api, 'mandate.outbox_dead_letter_replays', 'id', 'SELECT'),
      false
    );
    assert.equal(
      await columnPrivilege(client, roles.api, 'mandate.outbox_attempts', 'error_code', 'UPDATE'),
      false
    );

    assert.equal(await tablePrivilege(client, roles.expiry, 'mandate.action_attempts', 'UPDATE'), true);
    assert.equal(await tablePrivilege(client, roles.expiry, 'mandate.action_attempts', 'INSERT'), false);
    assert.equal(await tablePrivilege(client, roles.expiry, 'mandate.approvals', 'UPDATE'), false);
    assert.equal(await tablePrivilege(client, roles.expiry, 'mandate.outbox_attempts', 'INSERT'), false);

    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.approvals', 'SELECT'), true);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.approvals', 'UPDATE'), true);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.approvals', 'INSERT'), false);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.approvals', 'DELETE'), false);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.approval_assignments', 'SELECT'), true);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.approval_assignments', 'UPDATE'), true);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.approval_assignments', 'INSERT'), false);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.action_attempts', 'UPDATE'), false);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.approval_assignment_eligibility', 'SELECT'), false);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.approver_identities', 'SELECT'), false);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.audit_events', 'INSERT'), true);
    assert.equal(await tablePrivilege(client, roles.approvalExpiry, 'mandate.outbox_messages', 'INSERT'), true);

    assert.equal(await tablePrivilege(client, roles.outbox, 'mandate.outbox_messages', 'UPDATE'), true);
    assert.equal(await tablePrivilege(client, roles.outbox, 'mandate.outbox_attempts', 'INSERT'), true);
    assert.equal(await tablePrivilege(client, roles.outbox, 'mandate.receipts', 'SELECT'), false);
    assert.equal(await tablePrivilege(client, roles.maintenance, 'mandate.idempotency_records', 'DELETE'), true);
    assert.equal(await tablePrivilege(client, roles.maintenance, 'mandate.idempotency_records', 'UPDATE'), false);
    assert.equal(await tablePrivilege(client, roles.operator, 'mandate.outbox_dead_letter_replays', 'INSERT'), true);
    assert.equal(await tablePrivilege(client, roles.operator, 'mandate.idempotency_records', 'DELETE'), false);

    for (const role of Object.values(roles)) {
      assert.equal(await databasePrivilege(client, role, databaseName, 'CONNECT'), true);
      assert.equal(await databasePrivilege(client, role, databaseName, 'CREATE'), false);
      assert.equal(await databasePrivilege(client, role, databaseName, 'TEMPORARY'), false);
      assert.equal(await schemaPrivilege(client, role, 'mandate', 'USAGE'), true);
      assert.equal(await schemaPrivilege(client, role, 'mandate', 'CREATE'), false);
      assert.equal(await schemaPrivilege(client, role, 'public', 'USAGE'), false);
      assert.equal(await schemaPrivilege(client, role, customSchema, 'USAGE'), false);
    }
    assert.equal(await tablePrivilege(client, roles.api, `${customSchema}.${existingTable}`, 'SELECT'), false);
    assert.equal(await columnPrivilege(client, roles.api, `${customSchema}.${existingTable}`, 'payload', 'UPDATE'), false);
    assert.equal(await sequencePrivilege(client, roles.api, `${customSchema}.${existingSequence}`, 'USAGE'), false);
    assert.equal(await routinePrivilege(client, roles.api, `${customSchema}.${existingFunction}()`), false);
    assert.equal(await routinePrivilege(client, roles.api, `${customSchema}.${existingProcedure}()`), false);
    assert.equal(await routinePrivilege(client, roles.api, `mandate.${mandateProcedure}()`), false);

    runtimePool = new Pool({
      connectionString: roleConnectionString(databaseUrl, roles.api, apiPassword),
      max: 2
    });
    runtimeClient = await runtimePool.connect();
    await runtimeClient.query('SELECT 1');
    await assert.rejects(runtimeClient.query('CREATE TEMP TABLE should_be_denied (id integer)'), /permission denied/);
    await assert.rejects(runtimeClient.query(`CREATE SCHEMA ${quoteIdentifier(`denied_${suffix}`)}`), /permission denied/);
    await assert.rejects(
      runtimeClient.query(`CREATE TABLE ${quoteIdentifier(customSchema)}.${quoteIdentifier(`denied_${suffix}`)} (id integer)`),
      /permission denied/
    );
    await assert.rejects(
      runtimeClient.query(`CALL mandate.${quoteIdentifier(mandateProcedure)}()`),
      /permission denied/
    );
    runtimeClient.release();
    runtimeClient = null;

    // Exercise actual API-role sessions, not the superuser that installed the schema.
    for (const table of ['authorization_decisions', 'receipts']) {
      assert.equal(await tablePrivilege(client, roles.api, 'mandate.' + table, 'UPDATE'), false);
    }
    const store = new PostgresStore(runtimePool);
    const ownership = { tenantId: 'ten_role_' + suffix, environment: 'test' };
    const { credential } = createApiCredential({ ...ownership, name: 'Role check', scopes: ['action_attempts:write'] });
    await store.ensureBootstrap({ ...ownership, tenantName: 'Role check', credential });
    const mandate = createMandate({
      principalId: 'owner', agentId: 'agent', purpose: 'Role check', resources: ['report'], allowedActions: ['read']
    });
    await store.save('mandates', ownership, mandate);
    const request = { mandateId: mandate.id, agentId: 'agent', resource: 'report', action: 'read', context: {} };
    const decision = evaluateAuthorization({ mandate, request });
    await store.save('decisions', ownership, { ...decision, requestId: 'req_role_check' });
    const reserve = () => store.transaction(transaction => reserveActionAttempt({
      transaction, ownership, authentication: { credentialId: credential.id },
      input: { decisionId: decision.id }, requestId: 'req_' + randomUUID()
    }));
    const results = await Promise.allSettled([reserve(), reserve()]);
    assert.equal(results.filter(item => item.value?.status === 'RESERVED').length, 1, JSON.stringify(results));
    assert.equal(results.find(item => item.status === 'rejected').reason.code, 'ACTION_ATTEMPT_ALREADY_RESERVED');
    assert.equal(await store.transaction(tx => lockReceiptForSupersession(tx, ownership, 'rcp_missing')), null);
    await runtimePool.end();
    runtimePool = null;

    const workerPool = new Pool({ connectionString: roleConnectionString(databaseUrl, roles.outbox, workerPassword) });
    const cleanupPool = new Pool({ connectionString: roleConnectionString(databaseUrl, roles.maintenance, cleanupPassword) });
    try {
      await verifyLiveRuntime({
        apiUrl: roleConnectionString(databaseUrl, roles.api, apiPassword),
        workerPool, cleanupPool, suffix
      });
    } finally {
      await Promise.all([workerPool.end(), cleanupPool.end()]);
    }

    await client.query(`CREATE TABLE mandate.${quoteIdentifier(futureTable)} (id integer)`);
    await client.query(`CREATE SEQUENCE mandate.${quoteIdentifier(futureSequence)}`);
    await client.query(
      `CREATE FUNCTION mandate.${quoteIdentifier(futureFunction)}() RETURNS integer LANGUAGE sql AS 'SELECT 1'`
    );
    await client.query(
      `CREATE PROCEDURE mandate.${quoteIdentifier(futureProcedure)}() LANGUAGE plpgsql AS 'BEGIN NULL; END;'`
    );
    await client.query(`CREATE TABLE ${quoteIdentifier(customSchema)}.${quoteIdentifier(customFutureTable)} (id integer)`);
    await client.query(
      `CREATE FUNCTION ${quoteIdentifier(customSchema)}.${quoteIdentifier(customFutureFunction)}()
       RETURNS integer LANGUAGE sql AS 'SELECT 1'`
    );

    assert.equal(await tablePrivilege(client, roles.api, `mandate.${futureTable}`, 'SELECT'), false);
    assert.equal(await sequencePrivilege(client, roles.api, `mandate.${futureSequence}`, 'USAGE'), false);
    assert.equal(await routinePrivilege(client, roles.api, `mandate.${futureFunction}()`), false);
    assert.equal(await routinePrivilege(client, roles.api, `mandate.${futureProcedure}()`), false);
    assert.equal(await tablePrivilege(client, roles.api, `${customSchema}.${customFutureTable}`, 'SELECT'), false);
    assert.equal(await routinePrivilege(client, roles.api, `${customSchema}.${customFutureFunction}()`), false);
  } finally {
    if (runtimeClient) runtimeClient.release(true);
    if (runtimePool) await runtimePool.end().catch(() => {});
    await client.query(`DROP PROCEDURE IF EXISTS mandate.${quoteIdentifier(futureProcedure)}()`).catch(() => {});
    await client.query(`DROP FUNCTION IF EXISTS mandate.${quoteIdentifier(futureFunction)}()`).catch(() => {});
    await client.query(`DROP SEQUENCE IF EXISTS mandate.${quoteIdentifier(futureSequence)}`).catch(() => {});
    await client.query(`DROP TABLE IF EXISTS mandate.${quoteIdentifier(futureTable)}`).catch(() => {});
    await client.query(`DROP PROCEDURE IF EXISTS mandate.${quoteIdentifier(mandateProcedure)}()`).catch(() => {});
    await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(customSchema)} CASCADE`).catch(() => {});
    for (const role of allRoles.reverse()) {
      await client.query(`DROP OWNED BY ${quoteIdentifier(role)}`).catch(() => {});
      await client.query(`DROP ROLE IF EXISTS ${quoteIdentifier(role)}`).catch(() => {});
    }
    client.release();
    await pool.end();
  }
});
