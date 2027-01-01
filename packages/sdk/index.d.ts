export type Payload = Record<string, unknown>;
export interface Target { action: string; resource: string }
export interface Request extends Target { mandateId: string; agentId: string; context?: Payload; approvalId?: string }
export interface Decision extends Omit<Request, 'approvalId'> {
  id: string; outcome: 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL'; approvalId: string | null;
  reasonCode: string; reason: string;
}
export interface Completion {
  executionStatus: 'SUCCEEDED' | 'FAILED' | 'PARTIAL'; tool: string; inputHash: string; outputHash: string;
  provider?: string; model?: string;
}
export interface Receipt extends Completion, Target {
  id: string; actionAttemptId: string; decisionId: string; approvalId: string | null;
  mandateId: string; agentId: string; keyId: string; signature: string;
}
export interface Approval { id: string; context?: Payload; status: string; requiredApprovals?: number; approvalsReceived?: number }
export class MandateError extends Error {
  constructor(code: string, status?: number);
  readonly code: string; readonly status: number;
}
export interface MandateClient {
  createMandate(input: Payload, key?: string): Promise<{ id: string }>;
  createApprover(input: Payload, key?: string): Promise<{ id: string }>;
  authorize(input: Request, key?: string): Promise<Decision>;
  requestApproval(input: Request & { summary: string; assignment: { type: 'APPROVER'|'GROUP'; id: string }; expiresAt: string }, key?: string): Promise<Approval>;
  decide(id: string, input: { decision: 'APPROVED'|'REJECTED'; reason?: string; evidence?: Payload[] }, key?: string): Promise<Approval>;
  reserve(decisionId: string, key?: string): Promise<{ id: string; status: 'RESERVED'; expiresAt: string }>;
  complete(id: string, input: Completion, key?: string): Promise<{ id: string; status: 'COMPLETED' }>;
  receipt(actionAttemptId: string, key?: string): Promise<Receipt>;
  verify(receipt: Receipt, key?: string): Promise<{ valid: boolean }>;
}
export function createMandateClient(config: {
  baseUrl: string; apiKey: string; timeoutMs?: number; fetchImpl?: typeof fetch;
}): MandateClient;
export type Tool = (input: unknown) => Target & {
  context?: Payload;
  execute(context: { signal: AbortSignal; attemptId: string }): Promise<unknown>;
};
export interface Repository { owner: string; repo: string }
export function githubBranchRequest(destination: Repository, args: { branch: string; sha: string }): Target;
export function githubBranchTool(config: Repository & { token: string; fetchImpl?: typeof fetch }): Tool;
export interface Invocation { invocationId: string; approvalId?: string }
export interface Outcome { decision: Decision; receipt?: Receipt; result?: unknown }
export function createProtectedRouter(config: {
  client: MandateClient; mandateId: string; agentId: string; tools: Record<string, Tool>;
}): {
  invoke(name: string, args: unknown, context: Invocation): Promise<Outcome>;
  mcp(params: { name: string; arguments: unknown }, context: Invocation): Promise<{
    isError: boolean; content: { type: 'text'; text: string }[];
  }>;
  a2a(task: { skillId: string; input: unknown }, context: Invocation): Promise<Outcome>;
};
