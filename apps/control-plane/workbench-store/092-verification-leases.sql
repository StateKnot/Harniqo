-- Only the trusted provisioning operator supplies clean, sealed grading
-- templates. A physical grading slot is consumed once. Replenish from a
-- clean image, never by reusing a candidate or a previously graded disk.
CREATE TABLE harniqo.verification_slots(
  resource_id uuid PRIMARY KEY, workspace_id uuid UNIQUE NOT NULL,
  runner_id uuid NOT NULL REFERENCES harniqo.runner_registrations,
  revision_id uuid NOT NULL REFERENCES harniqo.verifier_revisions,
  template_id text NOT NULL CHECK(template_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  configuration_sha256 text NOT NULL CHECK(configuration_sha256 ~ '^[0-9a-f]{64}$'),
  issuer_id text NOT NULL CHECK(issuer_id ~ '^[0-9a-f]{64}$'),
  recovery_generation bigint NOT NULL CHECK(recovery_generation BETWEEN 1 AND 9007199254740991),
  enabled boolean NOT NULL DEFAULT true
);
CREATE INDEX verification_slot_runner ON harniqo.verification_slots(runner_id,revision_id) WHERE enabled;
CREATE TABLE harniqo.verification_leases(
  verification_attempt_id uuid PRIMARY KEY REFERENCES harniqo.verification_attempts,
  runner_id uuid NOT NULL REFERENCES harniqo.runner_registrations,
  resource_id uuid NOT NULL UNIQUE REFERENCES harniqo.verification_slots,
  request_id uuid NOT NULL, UNIQUE(runner_id,request_id),
  claims jsonb NOT NULL, issued_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  stop_proof jsonb, finished_at timestamptz, CHECK((stop_proof IS NULL)=(finished_at IS NULL))
);
CREATE INDEX verification_active ON harniqo.verification_leases(runner_id) WHERE finished_at IS NULL;
ALTER TABLE harniqo.verification_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.verification_slots FORCE ROW LEVEL SECURITY;
ALTER TABLE harniqo.verification_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.verification_leases FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.verification_slots TO CURRENT_USER USING(true);
CREATE POLICY migration_owner ON harniqo.verification_leases TO CURRENT_USER USING(true);
REVOKE ALL ON harniqo.verification_slots,harniqo.verification_leases FROM PUBLIC,harniqo_worker,harniqo_runner_api,harniqo_control;

-- Placement is a provisioning decision. An agent Runner cannot request a
-- grading role through heartbeat, claim parameters, or a shared VM key.
CREATE FUNCTION harniqo.separate_verification_slots() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE runner harniqo.runner_registrations;
BEGIN
  PERFORM pg_advisory_xact_lock(92001,1);
  IF TG_TABLE_NAME='verification_slots' THEN
    IF TG_OP='UPDATE' AND to_jsonb(NEW)-'enabled'<>to_jsonb(OLD)-'enabled' THEN
      RAISE EXCEPTION 'immutable_verifier_binding';
    END IF;
    SELECT * INTO STRICT runner FROM harniqo.runner_registrations WHERE runner_id=NEW.runner_id;
    IF NEW.enabled AND (runner.revoked_at IS NOT NULL OR EXISTS(
      SELECT FROM harniqo.runner_routes WHERE pool_id=runner.pool_id
    ) OR EXISTS(SELECT FROM harniqo.runner_vm_slots WHERE resource_id=NEW.resource_id OR workspace_id=NEW.workspace_id
        OR issuer_id=NEW.issuer_id OR runner_id=NEW.runner_id)
      OR EXISTS(SELECT FROM harniqo.run_targets WHERE workspace_id=NEW.workspace_id)) THEN
      RAISE EXCEPTION 'candidate_slot_conflict' USING ERRCODE='HQ409';
    END IF;
  ELSIF TG_TABLE_NAME='runner_routes' THEN
    IF EXISTS(SELECT FROM harniqo.verification_slots s JOIN harniqo.runner_registrations g USING(runner_id)
        WHERE g.pool_id=NEW.pool_id) THEN RAISE EXCEPTION 'verifier_pool_conflict' USING ERRCODE='HQ409'; END IF;
  ELSE
    IF EXISTS(SELECT FROM harniqo.verification_slots WHERE resource_id=NEW.resource_id OR workspace_id=NEW.workspace_id
      OR issuer_id=NEW.issuer_id OR runner_id=NEW.runner_id) THEN
      RAISE EXCEPTION 'verifier_slot_conflict' USING ERRCODE='HQ409';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER disjoint_grading_slots BEFORE INSERT OR UPDATE ON harniqo.verification_slots
  FOR EACH ROW EXECUTE FUNCTION harniqo.separate_verification_slots();
CREATE TRIGGER disjoint_candidate_pools BEFORE INSERT OR UPDATE OF pool_id ON harniqo.runner_routes
  FOR EACH ROW EXECUTE FUNCTION harniqo.separate_verification_slots();
CREATE TRIGGER disjoint_candidate_slots BEFORE INSERT OR UPDATE OF resource_id,workspace_id,issuer_id,runner_id ON harniqo.runner_vm_slots
  FOR EACH ROW EXECUTE FUNCTION harniqo.separate_verification_slots();

CREATE FUNCTION harniqo.claim_verification(fp text,epoch uuid,build text,policy text,req uuid,resource uuid,issuers text[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g harniqo.runner_registrations; slot harniqo.verification_slots; v harniqo.verification_attempts;
  lease harniqo.verification_leases; moment timestamptz; deadline timestamptz;
BEGIN
  g:=harniqo.lock_runner(fp,epoch,build,policy);
  SELECT * INTO slot FROM harniqo.verification_slots s WHERE s.resource_id=resource AND s.runner_id=g.runner_id
    AND s.enabled AND s.issuer_id=ANY(issuers) FOR SHARE;
  IF NOT FOUND OR req IS NULL THEN RAISE EXCEPTION 'grading_slot_unavailable' USING ERRCODE='42501'; END IF;
  SELECT * INTO lease FROM harniqo.verification_leases WHERE runner_id=g.runner_id AND request_id=req;
  IF FOUND THEN
    IF lease.resource_id<>resource THEN RAISE EXCEPTION 'request_id_conflict' USING ERRCODE='HQ409'; END IF;
    IF lease.finished_at IS NOT NULL OR lease.expires_at<=clock_timestamp() THEN
      RAISE EXCEPTION 'grading_lease_expired' USING ERRCODE='HQ410'; END IF;
    SELECT * INTO STRICT v FROM harniqo.verification_attempts WHERE id=lease.verification_attempt_id;
  ELSE
    IF EXISTS(SELECT FROM harniqo.verification_leases WHERE resource_id=resource) OR
        (SELECT count(*) FROM harniqo.verification_leases WHERE runner_id=g.runner_id AND finished_at IS NULL)>=g.capacity
      THEN RETURN NULL; END IF;
    SELECT a.* INTO v FROM harniqo.verification_attempts a
      WHERE (a.organization_id,a.project_id,a.platform_epoch,a.verifier_revision_id)=
            (g.organization_id,g.project_id,epoch,slot.revision_id)
        AND NOT EXISTS(SELECT FROM harniqo.verification_leases WHERE verification_attempt_id=a.id)
        AND NOT EXISTS(SELECT FROM harniqo.score_results WHERE verification_attempt_id=a.id)
        AND EXISTS(SELECT FROM harniqo.project_memberships m WHERE
          (m.organization_id,m.project_id,m.principal_id)=(a.organization_id,a.project_id,a.principal_id) AND m.can_read AND m.can_submit)
      ORDER BY a.requested_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    moment:=date_trunc('second',clock_timestamp());
    deadline:=least(moment+interval '120 seconds',date_trunc('second',g.certificate_expires_at));
    IF deadline<=moment+interval '10 seconds' THEN RAISE EXCEPTION 'renew_runner_certificate' USING ERRCODE='HQ409'; END IF;
    INSERT INTO harniqo.verification_leases(verification_attempt_id,runner_id,resource_id,request_id,issued_at,expires_at,claims)
      VALUES(v.id,g.runner_id,resource,req,moment,deadline,jsonb_build_object('attempt_id',v.id,
        'organization_id',v.organization_id,'workspace_id',slot.workspace_id,'resource_id',resource,
        'template_id',slot.template_id,'configuration_sha256',slot.configuration_sha256,
        'generation',1,'recovery_generation',slot.recovery_generation,
        'issued_at',extract(epoch FROM moment)::bigint,'expires_at',extract(epoch FROM deadline)::bigint))
      RETURNING * INTO lease;
  END IF;
  RETURN jsonb_build_object('owner',jsonb_build_object('kind','verification_attempt','trial_id',v.trial_id,
    'verification_attempt_id',v.id),'scope',jsonb_build_object('organization_id',v.organization_id,'project_id',v.project_id),
    'agent_attempt_id',v.agent_attempt_id,'output_sha256',v.output_sha256,'artifact_sha256',v.artifact_sha256,
    'verifier_revision_id',slot.revision_id,'_broker',jsonb_build_object('issuer',slot.issuer_id,
    'purpose','assignment','claims',lease.claims));
END $$;

CREATE FUNCTION harniqo.read_verification(fp text,epoch uuid,build text,policy text,vid uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g harniqo.runner_registrations; value jsonb;
BEGIN
  g:=harniqo.lock_runner(fp,epoch,build,policy);
  SELECT jsonb_build_object('material',harniqo.verification_material(v.id),'object_key',a.object_key,
      'expires_at',l.claims->'expires_at') INTO value
    FROM harniqo.verification_leases l JOIN harniqo.verification_attempts v ON v.id=l.verification_attempt_id
    JOIN harniqo.verification_slots s USING(resource_id)
    JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(v.organization_id,v.project_id,v.principal_id)
    LEFT JOIN harniqo.workbench_artifacts a ON (a.id,a.attempt_id,a.run_id,a.sha256)=(v.artifact_id,v.agent_attempt_id,v.run_id,v.artifact_sha256)
    WHERE v.id=vid AND l.runner_id=g.runner_id AND s.enabled AND l.finished_at IS NULL AND l.expires_at>clock_timestamp()
      AND m.can_read AND m.can_submit AND (v.organization_id,v.project_id,v.platform_epoch)=(g.organization_id,g.project_id,epoch);
  IF NOT FOUND THEN RAISE EXCEPTION 'grading_lease_unavailable' USING ERRCODE='42501'; END IF;
  RETURN value;
END $$;

-- The Runner API verifies the Broker signature before this transaction.
-- Expiry alone never proves exit. An unused launch cannot attest a score.
CREATE FUNCTION harniqo.finish_verification(fp text,epoch uuid,build text,policy text,vid uuid,issuer text,proof jsonb,report jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE g harniqo.runner_registrations; l harniqo.verification_leases; stored jsonb;
BEGIN
  g:=harniqo.lock_runner(fp,epoch,build,policy);
  SELECT * INTO l FROM harniqo.verification_leases WHERE verification_attempt_id=vid AND runner_id=g.runner_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'grading_lease_unavailable' USING ERRCODE='42501'; END IF;
  IF (SELECT issuer_id FROM harniqo.verification_slots WHERE resource_id=l.resource_id) IS DISTINCT FROM issuer
     OR proof-'confirmed_at'-'signature'-'method' IS DISTINCT FROM l.claims-'issued_at'-'expires_at'
     OR coalesce(proof->>'signature','') !~ '^[0-9a-f]{64}$'
     OR coalesce(proof->>'method','') NOT IN ('libvirt_absent_after_confirmed_start','libvirt_absent_without_dispatch','libvirt_destroy_then_absent')
     OR jsonb_typeof(proof->'confirmed_at') IS DISTINCT FROM 'number'
     OR (proof->>'confirmed_at')::bigint NOT BETWEEN (l.claims->>'issued_at')::bigint-5 AND floor(extract(epoch FROM clock_timestamp()))::bigint+5
     OR (l.stop_proof IS NOT NULL AND l.stop_proof<>proof)
     OR (l.finished_at IS NULL AND (proof->>'method'='libvirt_absent_without_dispatch' OR (proof->>'confirmed_at')::bigint>(l.claims->>'expires_at')::bigint
       OR NOT EXISTS(SELECT FROM harniqo.verification_slots WHERE resource_id=l.resource_id AND enabled))
       AND report#>>'{result,outcome}' IS DISTINCT FROM 'verifier_error') THEN
    RAISE EXCEPTION 'grading_stop_mismatch' USING ERRCODE='HQ409';
  END IF;
  stored:=harniqo.record_verification(vid,report);
  IF l.finished_at IS NULL THEN
    UPDATE harniqo.verification_leases SET stop_proof=proof,finished_at=clock_timestamp() WHERE verification_attempt_id=vid;
  END IF;
  RETURN stored;
END $$;
REVOKE ALL ON FUNCTION harniqo.separate_verification_slots(),
  harniqo.claim_verification(text,uuid,text,text,uuid,uuid,text[]),harniqo.read_verification(text,uuid,text,text,uuid),
  harniqo.finish_verification(text,uuid,text,text,uuid,text,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.claim_verification(text,uuid,text,text,uuid,uuid,text[]),
  harniqo.read_verification(text,uuid,text,text,uuid),harniqo.finish_verification(text,uuid,text,text,uuid,text,jsonb,jsonb)
  TO harniqo_runner_api;
