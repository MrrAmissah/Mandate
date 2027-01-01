import { DomainError } from './errors.js';
import { assertObject } from './validate.js';

export function normalizeApprovalPolicy(value, actions) {
  if (value === undefined) return undefined;
  assertObject(value, 'approvalPolicy');
  const { groupId, approverIds, requiredApprovals } = value;
  if (!actions.length || Object.keys(value).some(k => !['groupId', 'approverIds', 'requiredApprovals'].includes(k))
    || typeof groupId !== 'string' || !/^apg_[A-Za-z0-9_-]{1,100}$/.test(groupId)
    || !Array.isArray(approverIds) || approverIds.length < 1 || approverIds.length > 16
    || approverIds.some(id => typeof id !== 'string' || !/^apv_[A-Za-z0-9_-]{1,100}$/.test(id))
    || new Set(approverIds).size !== approverIds.length
    || !Number.isInteger(requiredApprovals) || requiredApprovals < 1 || requiredApprovals > approverIds.length) {
    throw new DomainError('INVALID_REQUEST', 'Specify protected actions, one group, 1–16 distinct approvers and a valid approval threshold.');
  }
  return { groupId, approverIds: [...approverIds].sort(), requiredApprovals };
}

export function checkElectorate(policy, assignment) {
  if (assignment.sourceType !== 'GROUP' || assignment.sourceId !== policy.groupId
    || policy.approverIds.length !== assignment.eligibleApproverIds.length
    || !policy.approverIds.every(id => assignment.eligibleApproverIds.includes(id))) {
    throw new DomainError('APPROVAL_POLICY_MISMATCH', 'Assignment must match the group and electorate fixed by the mandate.', 409);
  }
}

export function recordVote(approval, decision, assignment, credentialId) {
  const { votes, approvalPolicy } = approval;
  checkElectorate(approvalPolicy, assignment);
  if (votes.some(v => v.approverId === decision.decidedBy || v.credentialId === credentialId)) {
    throw new DomainError('APPROVAL_ALREADY_VOTED', 'An identity or credential may vote only once.', 409);
  }
  const vote = {
    approverId: decision.decidedBy, credentialId, assignmentId: assignment.id,
    decision: decision.status, decidedAt: decision.decidedAt,
    reason: decision.decisionReason, evidence: decision.decisionEvidence
  };
  const next = [...votes, vote];
  const terminal = vote.decision === 'REJECTED' || next.length === approvalPolicy.requiredApprovals;
  return { ...(terminal ? decision : approval), votes: next };
}

export function quorumSatisfied(mandate, approval) {
  const policy = mandate.approvalPolicy;
  if (!policy) return !approval.approvalPolicy;
  const votes = approval.votes ?? [];
  return policy.groupId === approval.approvalPolicy?.groupId
    && policy.requiredApprovals === approval.approvalPolicy.requiredApprovals
    && policy.requiredApprovals === votes.length
    && policy.approverIds.length === approval.approvalPolicy.approverIds.length
    && policy.approverIds.every(id => approval.approvalPolicy.approverIds.includes(id))
    && new Set(votes.map(v => v.approverId)).size === votes.length
    && new Set(votes.map(v => v.credentialId)).size === votes.length
    && votes.every(v => v.decision === 'APPROVED' && v.assignmentId === votes[0].assignmentId
      && v.credentialId && policy.approverIds.includes(v.approverId));
}

// Never include another reviewer's evidence or credential in a vote history.
export function publicApproval(approval) {
  if (!approval.approvalPolicy) return approval;
  const { votes, approvalPolicy, ...result } = approval;
  return {
    ...result,
    requiredApprovals: approvalPolicy.requiredApprovals,
    approvalsReceived: votes.filter(v => v.decision === 'APPROVED').length
  };
}
