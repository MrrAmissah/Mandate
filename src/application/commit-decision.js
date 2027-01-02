import { decideAssignedApproval } from './approval-operations.js';
import { recordSecurityEvent } from './security-events.js';
import { decideApproval } from '../domain/approvals.js';
import { DomainError } from '../domain/errors.js';
import { API_SCOPES, requireScope } from '../auth/authentication.js';

export async function commitDecision({
  transaction, ownership, authentication, requestId, id, body, expectedAssignmentId, expectedApproverId
}) {
  requireScope(authentication, API_SCOPES.APPROVALS_DECIDE);
  const approval = await transaction.get('approvals', ownership, id);
  if (!approval) throw new DomainError('APPROVAL_NOT_FOUND', 'The approval request does not exist.', 404);
  const decisionNow = new Date();
  const decided = await decideAssignedApproval({
    view: transaction,
    ownership,
    approval,
    input: body,
    expectedAssignmentId, expectedApproverId,
    authentication,
    decide: decideApproval,
    now: decisionNow
  });
  await recordSecurityEvent({
    transaction,
    ownership,
    authentication,
    actorType: 'APPROVER',
    actorId: decided.approver.id,
    requestId,
    type: decided.approval.status === 'PENDING' ? 'approval.vote_recorded' : 'approval.decided',
    objectType: 'approval',
    objectId: id,
    data: {
      decision: decided.candidate.status,
      approverId: decided.approver.id,
      credentialId: authentication.credentialId,
      assignmentId: decided.assignment.id,
      decisionReason: decided.candidate.decisionReason,
      evidence: decided.candidate.decisionEvidence
    },
    now: decisionNow
  });
  return decided.approval;
}
