import { isDeepStrictEqual } from 'node:util';
import { readObject } from './response.js';
import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function check(condition, message = 'Invalid integration input') {
  if (!condition) throw new TypeError(message);
}
function id(value) {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value));
  return value;
}

// The destination is trusted host configuration. The model can propose only a new
// branch and the exact commit. Neither a branch update nor a merge is supported.
export function githubBranchRequest({ owner, repo }, args) {
  for (const segment of [owner, repo]) {
    check(typeof segment === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/.test(segment));
  }
  check(args && Object.keys(args).sort().join(',') === 'branch,sha');
  const { branch, sha } = args;
  check(typeof branch === 'string' && /^agent\/[a-z0-9][a-z0-9_-]{0,62}$/.test(branch));
  check(typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha));
  return {
    action: 'github.branch.create',
    resource: 'github:' + owner + '/' + repo + ':refs/heads/' + branch + '@' + sha
  };
}

export function githubBranchTool({ owner, repo, token, fetchImpl = globalThis.fetch }) {
  check(typeof token === 'string' && /^[!-~]+$/.test(token));
  return args => {
    const input = structuredClone(args);
    const target = githubBranchRequest({ owner, repo }, input);
    const ref = 'refs/heads/' + input.branch;
    return {
      ...target,
      async execute({ signal }) {
        const response = await fetchImpl('https://api.github.com/repos/' + owner + '/' + repo + '/git/refs', {
          method: 'POST', signal, redirect: 'error',
          headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
            'user-agent': 'mandate-github-adapter', 'content-type': 'application/json' },
          body: JSON.stringify({ ref, sha: input.sha })
        });
        if (response.status !== 201) {
          await response.body?.cancel();
          throw new Error('Branch creation unconfirmed');
        }
        const data = await readObject(response);
        check(data.ref === ref && data.object?.sha === input.sha, 'Unexpected ref');
        return { ref, sha: input.sha };
      }
    };
  };
}

function matches(value, request) {
  return ['mandateId', 'agentId', 'resource', 'action'].every(k => value[k] === request[k]);
}

// Bind identity at the authenticated host boundary, never from a tool call.
// The invocation ID and approval ID are also assigned by the trusted host.
export function createProtectedRouter({ client, mandateId, agentId, tools }) {
  id(mandateId);
  id(agentId);
  const registry = new Map(Object.entries(tools));
  async function invoke(name, args, { invocationId, approvalId }) {
    const prepare = registry.get(id(name));
    check(typeof prepare === 'function', 'Unregistered tool');
    const { action, resource, context, execute } = prepare(structuredClone(args));
    check(typeof execute === 'function' && typeof action === 'string' && action.trim() &&
      typeof resource === 'string' && resource.trim());
    const request = { mandateId, agentId, action, resource };
    if (context !== undefined) request.context = structuredClone(context);
    if (approvalId !== undefined) request.approvalId = id(approvalId);
    const key = digest([mandateId, agentId, id(invocationId)]);
    const decision = await client.authorize(request, key);
    check(matches(decision, request) && isDeepStrictEqual(decision.context ?? {}, request.context ?? {}), 'Decision mismatch');
    if (decision.outcome === 'DENY' || decision.outcome === 'REQUIRE_APPROVAL') return { decision };
    check(decision.outcome === 'ALLOW' && (decision.approvalId ?? null) === (approvalId ?? null),
      'Missing or inconsistent ALLOW');
    // Never replay an old RESERVED response to run the tool again. Another
    // invocation with the same decision must lose the reservation race.
    const attempt = await client.reserve(id(decision.id));
    check(matches(attempt, request) && attempt.decisionId === decision.id && attempt.status === 'RESERVED',
      'Reservation mismatch');
    id(attempt.id);
    const budget = Date.parse(attempt.expiresAt) - Date.now() - 5000;
    check(budget > 0, 'Insufficient reservation window');
    const execution = { tool: name, inputHash: 'sha256:' + digest(request) };
    let result;
    try {
      result = await execute({ signal: AbortSignal.timeout(Math.min(budget, 15000)), attemptId: attempt.id });
      execution.outputHash = 'sha256:' + digest(result);
      execution.executionStatus = 'SUCCEEDED';
    } catch {
      // A lost provider response does not imply the side effect never happened.
      result = undefined;
      execution.outputHash = 'sha256:' + digest({ status: 'UNCONFIRMED' });
      execution.executionStatus = 'PARTIAL';
    }
    try {
      const done = await client.complete(attempt.id, execution, key + '-complete');
      check(done.status === 'COMPLETED' && done.id === attempt.id);
      const receipt = await client.receipt(attempt.id, key + '-receipt');
      check(matches(receipt, request) && receipt.actionAttemptId === attempt.id &&
        receipt.decisionId === decision.id && receipt.executionStatus === execution.executionStatus &&
        receipt.inputHash === execution.inputHash && receipt.outputHash === execution.outputHash);
      check((await client.verify(receipt)).valid === true);
      return { decision, receipt, result };
    } catch {
      throw Object.assign(new Error('Reconcile execution before retrying'), { attemptId: attempt.id, execution });
    }
  }
  return Object.freeze({
    invoke,
    async mcp({ name, arguments: args }, context) {
      const value = await invoke(name, args, context);
      return { isError: value.receipt?.executionStatus !== 'SUCCEEDED',
        content: [{ type: 'text', text: JSON.stringify(value) }] };
    },
    a2a({ skillId, input }, context) {
      return invoke(skillId, input, context);
    }
  });
}
