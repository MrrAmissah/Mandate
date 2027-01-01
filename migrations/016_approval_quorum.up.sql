BEGIN;

ALTER TABLE mandate.mandates ADD COLUMN approval_policy jsonb;
ALTER TABLE mandate.approvals
  ADD COLUMN approval_policy jsonb,
  ADD COLUMN votes jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE FUNCTION mandate.guard_mandate_quorum() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p jsonb := NEW.approval_policy;
  ids jsonb := p->'approverIds';
BEGIN
  IF TG_OP='UPDATE' AND (OLD.approval_policy IS DISTINCT FROM p OR
      (p IS NOT NULL AND OLD.approval_required_actions IS DISTINCT FROM NEW.approval_required_actions)) THEN
    RAISE EXCEPTION 'mandate approval policy is immutable';
  END IF;
  IF p IS NULL THEN RETURN NEW; END IF;
  IF jsonb_typeof(p) IS DISTINCT FROM 'object'
     OR (p - ARRAY['groupId','approverIds','requiredApprovals']) <> '{}'
     OR jsonb_typeof(p->'groupId') IS DISTINCT FROM 'string'
     OR p->>'groupId' !~ '^apg_[A-Za-z0-9_-]{1,100}$'
     OR jsonb_typeof(ids) IS DISTINCT FROM 'array'
     OR jsonb_array_length(ids) NOT BETWEEN 1 AND 16
     OR EXISTS (SELECT FROM jsonb_array_elements(ids) x WHERE jsonb_typeof(x)<>'string'
                  OR x#>>'{}' !~ '^apv_[A-Za-z0-9_-]{1,100}$')
     OR (SELECT count(DISTINCT x) FROM jsonb_array_elements(ids) x) <> jsonb_array_length(ids)
     OR jsonb_typeof(p->'requiredApprovals') IS DISTINCT FROM 'number'
     OR p->>'requiredApprovals' !~ '^[1-9][0-9]?$'
     OR (p->>'requiredApprovals')::int > jsonb_array_length(ids)
     OR jsonb_array_length(NEW.approval_required_actions)=0 THEN
    RAISE EXCEPTION 'invalid mandate approval policy';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mandate_quorum_guard BEFORE INSERT OR UPDATE ON mandate.mandates
FOR EACH ROW EXECUTE FUNCTION mandate.guard_mandate_quorum();

CREATE FUNCTION mandate.guard_quorum_vote() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p jsonb := NEW.approval_policy;
  expected jsonb;
  n integer := jsonb_array_length(NEW.votes);
  v jsonb := NEW.votes->-1;
  outcome text;
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT approval_policy INTO expected FROM mandate.mandates
      WHERE tenant_id=NEW.tenant_id AND environment=NEW.environment AND id=NEW.mandate_id;
    IF p IS DISTINCT FROM expected OR NEW.votes <> '[]'
       OR (p IS NOT NULL AND NEW.expires_at IS NULL) THEN
      RAISE EXCEPTION 'approval must inherit mandate policy with no votes and a deadline';
    END IF;
    RETURN NEW;
  END IF;
  IF p IS DISTINCT FROM OLD.approval_policy OR NEW.mandate_id<>OLD.mandate_id
    OR (p IS NOT NULL AND ROW(NEW.tenant_id,NEW.environment,NEW.id,NEW.agent_id,NEW.action,NEW.resource,NEW.summary,NEW.expires_at,NEW.requested_at)
      IS DISTINCT FROM ROW(OLD.tenant_id,OLD.environment,OLD.id,OLD.agent_id,OLD.action,OLD.resource,OLD.summary,OLD.expires_at,OLD.requested_at)) THEN
    RAISE EXCEPTION 'approval authority is immutable';
  END IF;
  IF p IS NOT NULL AND OLD.status <> NEW.status AND NOT (
      (OLD.status='PENDING' AND NEW.status IN ('APPROVED','REJECTED','CANCELLED','EXPIRED'))
      OR (OLD.status='APPROVED' AND NEW.status IN ('CONSUMED','EXPIRED'))) THEN
    RAISE EXCEPTION 'invalid quorum state transition';
  END IF;
  IF OLD.votes=NEW.votes THEN
    IF p IS NOT NULL AND OLD.status='PENDING' AND NEW.status IN ('APPROVED','REJECTED','CONSUMED') THEN
      RAISE EXCEPTION 'approval requires a deciding vote';
    END IF;
    RETURN NEW;
  END IF;
  IF p IS NULL OR OLD.status<>'PENDING' OR n<>jsonb_array_length(OLD.votes)+1
     OR NEW.votes - (n-1) <> OLD.votes OR jsonb_typeof(v) IS DISTINCT FROM 'object'
     OR NOT (v ?& ARRAY['approverId','credentialId','assignmentId','decision','decidedAt','reason','evidence'])
     OR v - ARRAY['approverId','credentialId','assignmentId','decision','decidedAt','reason','evidence'] <> '{}'
     OR EXISTS (SELECT FROM unnest(ARRAY['approverId','credentialId','assignmentId','decision','decidedAt']) k
                WHERE jsonb_typeof(v->k) IS DISTINCT FROM 'string')
     OR v->>'decision' NOT IN ('APPROVED','REJECTED')
     OR NOT ((p->'approverIds') ? (v->>'approverId'))
     OR EXISTS (SELECT FROM jsonb_array_elements(OLD.votes) prev
                WHERE prev->>'approverId'=v->>'approverId' OR prev->>'credentialId'=v->>'credentialId'
                   OR prev->>'assignmentId'<>v->>'assignmentId')
     OR (v->>'decidedAt')::timestamptz NOT BETWEEN NEW.requested_at AND NEW.expires_at
     OR (v->>'decidedAt')::timestamptz >= NEW.expires_at
     OR (v->'reason'<>'null' AND (jsonb_typeof(v->'reason')<>'string'
          OR char_length(btrim(v->>'reason')) NOT BETWEEN 1 AND 2000 OR btrim(v->>'reason')<>v->>'reason')) THEN
    RAISE EXCEPTION 'invalid or duplicate approval vote';
  END IF;
  outcome := CASE WHEN v->>'decision'='REJECTED' THEN 'REJECTED'
                  WHEN n=(p->>'requiredApprovals')::int THEN 'APPROVED' ELSE 'PENDING' END;
  IF NEW.status<>outcome OR (outcome<>'PENDING' AND (
     NEW.decided_by_approver_id IS DISTINCT FROM v->>'approverId'
     OR NEW.decided_at IS DISTINCT FROM (v->>'decidedAt')::timestamptz
     OR NEW.decision_reason IS DISTINCT FROM v->>'reason'
     OR NEW.decision_evidence IS DISTINCT FROM v->'evidence')) THEN
    RAISE EXCEPTION 'vote does not match approval outcome';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER quorum_vote_guard BEFORE INSERT OR UPDATE ON mandate.approvals
FOR EACH ROW EXECUTE FUNCTION mandate.guard_quorum_vote();

-- Validate evidence inside a trigger, without granting runtime function execution.
CREATE FUNCTION mandate.validate_quorum_vote() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v jsonb := NEW.votes->-1;
  refs jsonb := v->'evidence';
  item jsonb;
  evidence_url text;
  label_value text;
  digest_value text;
  seen_urls text[] := ARRAY[]::text[];
  authority text;
BEGIN
  IF refs IS NULL
     OR jsonb_typeof(refs) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'approval decision evidence is invalid';
  END IF;
  IF jsonb_array_length(refs) > 8
     OR octet_length(refs::text) > 16384 THEN
    RAISE EXCEPTION 'approval decision evidence is invalid';
  END IF;

  FOR item IN SELECT element FROM jsonb_array_elements(refs) AS elements(element)
  LOOP
    IF jsonb_typeof(item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'approval decision evidence is invalid';
    END IF;
    IF (item - ARRAY['type','url','label','sha256']::text[]) <> '{}'::jsonb
       OR jsonb_typeof(item -> 'type') IS DISTINCT FROM 'string'
       OR jsonb_typeof(item -> 'url') IS DISTINCT FROM 'string'
       OR COALESCE(item ->> 'type', '') NOT IN ('DOCUMENT','TICKET','CHANGE','POLICY','OTHER') THEN
      RAISE EXCEPTION 'approval decision evidence is invalid';
    END IF;

    evidence_url := item ->> 'url';
    IF char_length(evidence_url) < 9
       OR char_length(evidence_url) > 2048
       OR evidence_url !~ '^https://'
       OR evidence_url ~ '[[:space:][:cntrl:]]'
       OR position('?' in evidence_url) > 0
       OR position('#' in evidence_url) > 0 THEN
      RAISE EXCEPTION 'approval decision evidence is invalid';
    END IF;
    authority := split_part(substr(evidence_url, 9), '/', 1);
    IF authority = '' OR position('@' in authority) > 0 OR evidence_url = ANY(seen_urls) THEN
      RAISE EXCEPTION 'approval decision evidence is invalid';
    END IF;
    seen_urls := array_append(seen_urls, evidence_url);

    IF item ? 'label' AND item -> 'label' <> 'null'::jsonb THEN
      IF jsonb_typeof(item -> 'label') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'approval decision evidence is invalid';
      END IF;
      label_value := item ->> 'label';
      IF char_length(btrim(label_value)) < 1
         OR char_length(label_value) > 200
         OR label_value IS DISTINCT FROM btrim(label_value) THEN
        RAISE EXCEPTION 'approval decision evidence is invalid';
      END IF;
    END IF;

    IF item ? 'sha256' AND item -> 'sha256' <> 'null'::jsonb THEN
      IF jsonb_typeof(item -> 'sha256') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'approval decision evidence is invalid';
      END IF;
      digest_value := item ->> 'sha256';
      IF digest_value !~ '^sha256:[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'approval decision evidence is invalid';
      END IF;
    END IF;
  END LOOP;

  IF NEW.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'approval decision cannot commit after expiry deadline';
  END IF;
  IF NOT EXISTS (
    SELECT FROM mandate.approval_assignments a
    JOIN mandate.approval_assignment_eligibility e
      ON (e.tenant_id,e.environment,e.assignment_id)=(a.tenant_id,a.environment,a.id)
    JOIN mandate.approver_identities i
      ON (i.tenant_id,i.environment,i.id)=(e.tenant_id,e.environment,e.approver_id)
    JOIN mandate.approver_credential_bindings b
      ON (b.tenant_id,b.environment,b.approver_id)=(i.tenant_id,i.environment,i.id)
    JOIN mandate.api_credentials c
      ON (c.tenant_id,c.environment,c.id)=(b.tenant_id,b.environment,b.credential_id)
    JOIN mandate.audit_events ev
      ON (ev.tenant_id,ev.environment,ev.object_id)=(a.tenant_id,a.environment,a.approval_id)
    WHERE (a.tenant_id,a.environment,a.approval_id)=(NEW.tenant_id,NEW.environment,NEW.id)
      AND a.status='ACTIVE' AND a.id=v->>'assignmentId' AND a.source_type='GROUP'
      AND a.source_id=NEW.approval_policy->>'groupId'
      AND i.status='ACTIVE' AND i.id=v->>'approverId' AND b.status='ACTIVE'
      AND c.status='ACTIVE' AND c.id=v->>'credentialId' AND c.revoked_at IS NULL
      AND (c.expires_at IS NULL OR c.expires_at>clock_timestamp())
      AND ('approvals:decide'=ANY(c.scopes) OR '*'=ANY(c.scopes))
      AND ev.type=CASE WHEN NEW.status='PENDING' THEN 'approval.vote_recorded' ELSE 'approval.decided' END
      AND ev.object_type='approval' AND ev.actor_type='APPROVER' AND ev.actor_id=i.id
      AND ev.created_at=(v->>'decidedAt')::timestamptz
      AND ev.data=jsonb_build_object('decision',v->'decision','approverId',i.id,
          'credentialId',c.id,'assignmentId',a.id,'decisionReason',v->'reason','evidence',refs)
  ) THEN
    RAISE EXCEPTION 'quorum vote requires matching active authority and audit evidence';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER quorum_vote_commit AFTER UPDATE ON mandate.approvals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.votes IS DISTINCT FROM OLD.votes)
EXECUTE FUNCTION mandate.validate_quorum_vote();

-- No direct assignment or later eligibility insert may change the fixed electorate.
CREATE FUNCTION mandate.guard_fixed_electorate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p jsonb;
  roster jsonb;
BEGIN
  IF TG_TABLE_NAME='approvals' THEN
    SELECT jsonb_agg(e.approver_id) INTO roster
      FROM mandate.approval_assignments a
      JOIN mandate.approval_assignment_eligibility e
        ON (e.tenant_id,e.environment,e.assignment_id)=(a.tenant_id,a.environment,a.id)
     WHERE (a.tenant_id,a.environment,a.approval_id)=(NEW.tenant_id,NEW.environment,NEW.id)
       AND a.source_type='GROUP' AND a.source_id=NEW.approval_policy->>'groupId' AND a.status='ACTIVE';
    IF roster IS NULL OR NOT (roster @> (NEW.approval_policy->'approverIds')
                           AND roster <@ (NEW.approval_policy->'approverIds')) THEN
      RAISE EXCEPTION 'approval requires the fixed group electorate';
    END IF;
  ELSIF TG_TABLE_NAME='approval_assignments' THEN
    SELECT approval_policy INTO p FROM mandate.approvals
     WHERE (tenant_id,environment,id)=(NEW.tenant_id,NEW.environment,NEW.approval_id);
    IF p IS NOT NULL AND (NEW.source_type<>'GROUP' OR NEW.source_id<>p->>'groupId'
        OR NEW.status='SUPERSEDED' OR (TG_OP='INSERT' AND EXISTS (
          SELECT FROM mandate.approval_assignments prior WHERE
           (prior.tenant_id,prior.environment,prior.approval_id)=(NEW.tenant_id,NEW.environment,NEW.approval_id)))) THEN
      RAISE EXCEPTION 'fixed quorum assignment cannot change';
    END IF;
  ELSE
    SELECT r.approval_policy INTO p FROM mandate.approval_assignments a
      JOIN mandate.approvals r ON (r.tenant_id,r.environment,r.id)=(a.tenant_id,a.environment,a.approval_id)
     WHERE (a.tenant_id,a.environment,a.id)=(NEW.tenant_id,NEW.environment,NEW.assignment_id);
    IF p IS NOT NULL AND NOT ((p->'approverIds') ? NEW.approver_id) THEN
      RAISE EXCEPTION 'approver outside fixed electorate';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER fixed_snapshot AFTER INSERT ON mandate.approvals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.approval_policy IS NOT NULL)
EXECUTE FUNCTION mandate.guard_fixed_electorate();
CREATE TRIGGER fixed_assignment BEFORE INSERT OR UPDATE ON mandate.approval_assignments
FOR EACH ROW EXECUTE FUNCTION mandate.guard_fixed_electorate();
CREATE TRIGGER fixed_member BEFORE INSERT ON mandate.approval_assignment_eligibility
FOR EACH ROW EXECUTE FUNCTION mandate.guard_fixed_electorate();

INSERT INTO mandate.schema_migrations(version) VALUES ('016_approval_quorum');
COMMIT;
