# Protecting tool calls with Mandate

Run the example from the repository root on Node.js 22 after installing dependencies.

```sh
node examples/github-sandbox.js
node --test test/integration-sdk.test.js
```

The [example](../examples/github-sandbox.js) starts the real HTTP runtime with temporary owner, agent and reviewer credentials. A changed commit is denied. A matching branch needs review. After a simulated human approves, the agent resubmits the request, reserves it, calls an in-process GitHub substitute exactly once and verifies a signed receipt. Repeating the same invocation cannot reserve the decision again. No GitHub account, token, remote write or database is involved.

## Node.js and TypeScript

The [SDK](../packages/sdk/index.js) ships as local ESM with [type declarations](../packages/sdk/index.d.ts). No registry install is required. This example assumes a host that already authenticated its user and loaded a matching mandate.

```js
import { createMandateClient, createProtectedRouter, githubBranchTool } from './packages/sdk/index.js';

const client = createMandateClient({
  baseUrl: process.env.MANDATE_ORIGIN,
  apiKey: process.env.MANDATE_AGENT_KEY
});
const router = createProtectedRouter({
  client, mandateId: process.env.MANDATE_ID, agentId: 'agent_release',
  tools: {
    createBranch: githubBranchTool({
      owner: 'example', repo: 'sandbox', token: process.env.GITHUB_TOKEN
    })
  }
});
```

Calling the configured adapter can create a real branch. Use a disposable repository and restrict the token to that repository. Review workflows triggered by new branches first. The adapter accepts only a new branch under `agent/` and a 40-character lower-case commit SHA. The configured repository, full branch and commit form one resource, for example `github:example/sandbox:refs/heads/agent/report@1111111111111111111111111111111111111111`. Use `githubBranchRequest` to derive the exact target for the mandate and approval. Do not grant a wildcard covering unreviewed commits. This adapter does not update existing refs, merge pull requests or delete anything. Real-provider operation is unverified.

Use the agent scopes in the example. Keep reviewer and owner keys separate. Credentials stay on the host. The SDK requires HTTPS except on literal loopback addresses, rejects redirects and bounds response size and time. Use one client per credential.

## Host integration contract

- Register trusted tool definitions on the host. Each preparation function must validate the full input, derive an exact action and resource that bind every significant argument, and return a side-effect-free plan. Only its `execute` function may touch the provider. Honor the abort signal, pass the attempt ID as a provider idempotency key where supported, and return a JSON-safe, redacted result.
- The authenticated host chooses the mandate, agent, invocation ID and any approval ID. Reject untrusted identity overrides. Use the same durable invocation ID for a retry of the same operation. Use a new ID when submitting an approved request for fresh policy evaluation.
- For MCP, pass validated `tools/call` parameters to `router.mcp({ name, arguments }, context)` with `context = { invocationId, approvalId }`. It returns a text content block. Check `isError` and the decision before reporting success. Map transport errors to a safe host error. Never expose the unguarded tool as a fallback.
- For A2A, the authenticated host maps a task to a registered skill and validated JSON input and calls `router.a2a({ skillId, input }, context)`. Map a pending approval to an input-required task, denial to rejection, and only a verified successful receipt to completion. Bind a remote task to local identity and ownership before resuming. This A2A profile does not implement an A2A server.
- For a direct call use `router.invoke(name, args, context)`. A decision alone never proves execution. Inspect `receipt.executionStatus`. A signed `PARTIAL` means the outcome is uncertain. Do not automatically repeat a provider operation.

## Recovery and evidence

Low-level SDK calls accept an optional final idempotency key. Supply and persist one before retries. A fresh UUID is generated if omitted. The router derives the authorization key from the SHA-256 hex digest of the UTF-8 JSON array `[mandateId, agentId, invocationId]`. Each reservation uses a fresh key so an old reservation response cannot cause a repeated execution. Protection depends on the server's idempotency retention window. Keep a durable host ledger for longer replay protection and crash recovery.

The receipt hashes the JSON authorization request and the returned result. A failed or ambiguous provider call records the hash of `{"status":"UNCONFIRMED"}` and a partial outcome. If completion or verification fails after execution, the error carries `attemptId` and `execution`. Reconcile the provider before retrying anything. Recover completion and receipt requests with the authorization key plus `-complete` and `-receipt` respectively. A process crash can leave an attempt reserved until expiry. An API signature check establishes what Mandate signed. It cannot prove an external side effect.

## Example policy templates

Use these fields in a mandate with explicit principal, agent, purpose and short validity window. Replace the sample resource with one produced by a trusted adapter. The templates alone do not connect to these providers.

| Provider | Exact resource pattern | Allowed and approval-required action | Explicit deny |
| --- | --- | --- | --- |
| Gmail | `gmail:mailbox_1:message:sha256:<digest>` | `gmail.message.send` | `gmail.message.delete` |
| Vercel | `vercel:team_1:project_1:production:deployment_1` | `vercel.deployment.promote` | `vercel.project.delete` |

For Gmail bind the full immutable message envelope, recipients, content and attachments to the digest. For Vercel pin the team, project, target and immutable deployment ID. Show reviewers the actual destination and content through an access-controlled interface. Do not trust an agent-written summary alone.

## Autonomous work with a policy check at each step

Run `node examples/autonomous.js`. One delegated agent reads a frozen sample and calculates its mean (34) without human input. Both operations run against the same immutable dataset. The host verifies a separate signed receipt for each operation and compares the result against the input. A proposed export pauses for approval and deletion is denied. Neither receives a reservation.

The [example](../examples/autonomous.js) inspects the sandbox store directly. It checks ten agent audit events in the test tenant, matches decisions, reservations, completions and receipt IDs, and checks two other scopes for leakage. This is an in-process test fixture. The tool caller does not receive a database credential or an audit API.

## Connect an MCP client over stdio

Run `npm ci --ignore-scripts` once at the repository root. Configure a local MCP client with the absolute path to Node.js 22 and the [server script](../examples/mcp-stdio.js). For hosts accepting an `mcpServers` map, adapt the paths below.

```json
{
  "mcpServers": {
    "mandate-sample": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/Mandate/examples/mcp-stdio.js"]
    }
  }
}
```

Ask the client to call `readTotals`, then `calculateMean`, then `exportTotals`. Use empty arguments. The first two return results and receipts. The last returns an approval requirement. The sample has no approval UI or remote write credentials. It refuses extra arguments and does not read approval or agent identity from MCP metadata.

The wrapper implements a small [MCP 2025-06-18 tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) subset over [stdio](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports). One child process owns one in-memory sandbox with a ten-minute mandate, 20 allowed uses, 1,024 unique request IDs and a 65,536-character line limit. Every new tool request is a separate invocation. It processes requests serially and has no remote transport, durable retry ledger or cancellation support. Never reuse the demonstration's self-issued credentials or mandate bootstrap for a shared server.

## Tested Python client, LangChain tools and LangGraph

The [compatibility exercise](../examples/compatibility/mcp_graph.py) launches the actual Node server through the [official Python MCP client](https://github.com/modelcontextprotocol/python-sdk). It binds three [LangChain tools](https://docs.langchain.com/oss/python/langchain/tools) and executes two in a compiled [LangGraph state graph](https://docs.langchain.com/oss/python/langgraph/graph-api). No model, API token, hosted session or provider account is required.

Use Node.js 22.24.0 on your PATH and CPython 3.12 on Linux x86_64. The optional [wheel pins and hashes](../examples/compatibility/requirements.txt) target this platform. They include MCP 1.26.0, LangChain Core 1.2.18 and LangGraph 1.0.9. Keep these dependencies in an isolated environment outside the repository. From the repository root after `npm ci --ignore-scripts`, run the following.

```sh
venv=$(mktemp -d)
python3.12 -m venv "$venv"
"$venv/bin/python" -m pip install --only-binary=:all: --require-hashes -r examples/compatibility/requirements.txt
"$venv/bin/python" -m pip check
"$venv/bin/python" -I examples/compatibility/mcp_graph.py
```

The graph reads three totals and checks their mean of 34. The Node router verifies a signed receipt for each call. The Python adapter checks the target and successful completion, then returns only the result to the graph. The exercise checks that the two attempts and receipts differ, that export stops for review, and that a forged identity and an unregistered tool are rejected. It does not resume an approval or perform live third-party actions.

## Framework integration patterns

The exercise above tests the local LangChain and LangGraph path. CrewAI, AutoGen and LlamaIndex remain design patterns without tested bindings. Use the stdio sample with a compatible client, or call the protected router in a trusted service. Register only protected tools. Keep provider credentials inaccessible to the model, code execution sandbox and alternate direct tools.

| Host | Where to apply the check | What to persist or return |
| --- | --- | --- |
| LangGraph | Use a protected execution node after planning. Keep the proposed arguments frozen across a pause. | Checkpoint the invocation ID, exact target and decision. Route pending work to review. Resume with fresh authorization and never rerun an already completed effect. |
| LangChain | Bind a wrapped tool whose implementation calls the protected router. | Return the minimum necessary result on verified success. Convert denial and approval requirements into explicit, non-retryable outcomes for the planner. |
| CrewAI | Give each worker its own host-selected agent and mandate. Route delegated tasks through the receiving worker’s boundary. | Carry correlation IDs across handoffs. Never copy another worker’s approval or credential. |
| AutoGen | Resolve the authenticated actor at the tool executor. Treat conversation messages as proposals. | Track call IDs per actor and conversation. Stop automatic retries on ambiguous completion. |
| LlamaIndex | Protect the actual retrieval or write function. Bind the resource to the permitted index, document and relevant query or mutation digest. | Check authorization before data access. Return only authorized records and store the receipt outside the model context. |

### A shared tool boundary

Use this function in a trusted Node host with the router above. Persist a host-issued invocation ID before the first attempt. After a human approves, submit a fresh invocation ID plus the matching approval ID. The planner supplies only the proposed branch and commit.

```js
export function makeBranchTool(router, invocation) {
  return async function createAgentBranch(branch, sha) {
    const { decision, receipt, result } = await router.invoke(
      'createBranch', { branch, sha }, invocation
    );
    if (decision.outcome !== 'ALLOW') return { status: decision.outcome };
    if (receipt?.executionStatus !== 'SUCCEEDED') {
      throw new Error('Stop and reconcile the branch with GitHub.');
    }
    return { status: 'SUCCEEDED', ref: result.ref, receiptId: receipt.id };
  };
}
```

For Python hosts, give the framework the same narrow callable through your authenticated application boundary. Here is a framework-neutral adapter for the local example that can be registered as an async tool. The host supplies the session and trusted invocation. Use a concurrency-safe provider ledger in a shared service.

```python
def make_report_tool(call_protected_tool):
    async def read_weekly_report() -> str:
        """Read the weekly report under the current delegated mandate."""
        result = await call_protected_tool("readTotals", {})
        if result.get("status") != "SUCCEEDED":
            raise RuntimeError("Report unavailable under the current mandate")
        return result["report"]
    return read_weekly_report
```

Here `call_protected_tool` is an application callback that must enforce the policy and verify completion before returning the report. It is not a Python SDK method. For a working transport with no custom bridge, use the MCP server above.
