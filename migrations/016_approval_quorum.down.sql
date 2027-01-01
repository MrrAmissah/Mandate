BEGIN;
LOCK TABLE mandate.mandates, mandate.approvals IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM mandate.mandates WHERE approval_policy IS NOT NULL) THEN
    RAISE EXCEPTION 'cannot discard mandate quorum authority';
  END IF;
END $$;
DROP TRIGGER fixed_member ON mandate.approval_assignment_eligibility;
DROP TRIGGER fixed_assignment ON mandate.approval_assignments;
DROP TRIGGER fixed_snapshot ON mandate.approvals;
DROP FUNCTION mandate.guard_fixed_electorate();
DROP TRIGGER quorum_vote_commit ON mandate.approvals;
DROP TRIGGER quorum_vote_guard ON mandate.approvals;
DROP TRIGGER mandate_quorum_guard ON mandate.mandates;
DROP FUNCTION mandate.validate_quorum_vote();
DROP FUNCTION mandate.guard_quorum_vote();
DROP FUNCTION mandate.guard_mandate_quorum();
ALTER TABLE mandate.approvals DROP COLUMN votes, DROP COLUMN approval_policy;
ALTER TABLE mandate.mandates DROP COLUMN approval_policy;
DELETE FROM mandate.schema_migrations WHERE version='016_approval_quorum';
COMMIT;
