import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createProtectedRouter } from '../packages/sdk/index.js';
import { sandbox } from './github-sandbox.js';

export const reportTools = [
  ['readTotals', 'Read the frozen sample totals'],
  ['calculateMean', 'Compute the mean of the same sample'],
  ['exportTotals', 'Request an export requiring human approval']
].map(([name, description]) => ({
  name, description, inputSchema: { type: 'object', properties: {}, additionalProperties: false }
}));

export async function reportRouter({ agent, admin }) {
  const agentId = 'reports';
  const resource = 'reports:sample:v1';
  const mandate = await admin.createMandate({
    principalId: 'example', agentId, purpose: 'Read and summarize the sample report',
    validUntil: new Date(Date.now() + 600000).toISOString(), maxUses: 20,
    resources: [resource], allowedActions: reportTools.map(tool => tool.name),
    approvalRequiredActions: ['exportTotals'], deniedActions: ['deleteReport']
  });
  const rows = Object.freeze([24, 36, 42]);
  function plan(action, execute) {
    return input => {
      assert.deepEqual(input, {});
      return { action, resource, execute };
    };
  }
  return createProtectedRouter({ client: agent, mandateId: mandate.id, agentId, tools: {
    readTotals: plan('readTotals', async () => [...rows]),
    calculateMean: plan('calculateMean', async () => rows.reduce((a, b) => a + b) / rows.length),
    exportTotals: plan('exportTotals', async () => rows.join(',')),
    deleteReport: plan('deleteReport', async () => assert.fail('Unexpected deletion'))
  } });
}

export function autonomousDemo() {
  return sandbox(async context => {
    const router = await reportRouter(context);
    const invoke = name => router.invoke(name, {}, { invocationId: randomUUID() });
    const read = await invoke('readTotals');
    assert.equal(read.receipt?.executionStatus, 'SUCCEEDED');
    const summary = await invoke('calculateMean');
    assert.equal(summary.receipt?.executionStatus, 'SUCCEEDED');
    assert.equal(summary.result, read.result.reduce((a, b) => a + b) / read.result.length);
    assert.notEqual(read.receipt.actionAttemptId, summary.receipt.actionAttemptId);
    const pending = await invoke('exportTotals');
    const denied = await invoke('deleteReport');
    assert.equal(pending.decision.outcome, 'REQUIRE_APPROVAL');
    assert.equal(denied.decision.outcome, 'DENY');
    const events = context.audit().filter(event => event.actorId === 'key_agent');
    assert.equal(context.audit({ tenantId: 'ten_example', environment: 'live' }).length, 0);
    assert.equal(context.audit({ tenantId: 'ten_other', environment: 'test' }).length, 0);
    assert.equal(events.length, 10);
    const proof = [read, summary, pending, denied].map(({ decision, receipt }) => {
      const ids = new Set([decision.id]);
      if (receipt) {
        ids.add(receipt.actionAttemptId);
        ids.add(receipt.id);
      }
      const chain = events.filter(e => ids.has(e.objectId));
      assert.equal(chain[0].data.outcome, decision.outcome);
      assert.deepEqual(chain.map(e => e.type), receipt
        ? ['authorization.evaluated', 'action_attempt.reserved', 'action_attempt.completed', 'receipt.issued']
        : ['authorization.evaluated']);
      return { action: decision.action, outcome: decision.outcome, verifiedReceipt: receipt?.id,
        auditSequences: chain.map(e => e.sequence) };
    });
    return { mean: summary.result, proof };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await autonomousDemo(), null, 2));
}
