CREATE OR REPLACE FUNCTION harniqo.claim_verification(fp text,epoch uuid,build text,policy text,req uuid,resource uuid,issuers text[])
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
    -- A lost claim acknowledgement must remain recoverable for revoke, including
    -- after expiry. Re-issue only the original signed timestamps. Neither ensure
    -- nor material access accepts an expired lease. A completed claim stays closed.
    IF lease.finished_at IS NOT NULL THEN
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
      ON CONFLICT(verification_attempt_id) DO NOTHING RETURNING * INTO lease;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  RETURN jsonb_build_object('owner',jsonb_build_object('kind','verification_attempt','trial_id',v.trial_id,
    'verification_attempt_id',v.id),'scope',jsonb_build_object('organization_id',v.organization_id,'project_id',v.project_id),
    'agent_attempt_id',v.agent_attempt_id,'output_sha256',v.output_sha256,'artifact_sha256',v.artifact_sha256,
    'verifier_revision_id',slot.revision_id,'_broker',jsonb_build_object('issuer',slot.issuer_id,
    'purpose','assignment','claims',lease.claims));
END $$;
