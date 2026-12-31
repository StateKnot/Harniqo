-- The operator seals one physical slot to the personal workspace's route and its exact Runner.
-- Only the Broker and the Runner API hold the issuer key. Its fingerprint identifies it here.
CREATE TABLE harniqo.runner_vm_slots (
    route_id uuid PRIMARY KEY REFERENCES harniqo.runner_routes,
    runner_id uuid NOT NULL REFERENCES harniqo.runner_registrations,
    resource_id uuid NOT NULL UNIQUE, workspace_id uuid NOT NULL UNIQUE,
    template_id text NOT NULL CHECK(template_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
    configuration_sha256 text NOT NULL CHECK(configuration_sha256 ~ '^[0-9a-f]{64}$'),
    issuer_id text NOT NULL CHECK(issuer_id ~ '^[0-9a-f]{64}$'),
    recovery_generation bigint NOT NULL CHECK(recovery_generation BETWEEN 1 AND 9007199254740991),
    last_generation bigint NOT NULL DEFAULT 0 CHECK(last_generation BETWEEN 0 AND 9007199254740991)
);
ALTER TABLE harniqo.runner_assignments DROP CONSTRAINT runner_assignments_resource_identity_key,
    ADD COLUMN vm_launch jsonb, ADD COLUMN vm_current jsonb, ADD COLUMN vm_request_proofs jsonb,
    ADD COLUMN vm_stop jsonb;
CREATE UNIQUE INDEX runner_resource_in_use ON harniqo.runner_assignments(resource_identity) WHERE terminal_result IS NULL;

-- A scoped legacy worker may only update attempts on its own transport.
CREATE POLICY runner_attempt_transport ON harniqo.hermes_attempts AS RESTRICTIVE TO harniqo_worker
    USING (EXISTS(SELECT FROM harniqo.runs r WHERE r.id=run_id AND r.runner_route_id IS NULL));

CREATE FUNCTION harniqo.configure_vm_runner_route(org uuid,proj uuid,sess uuid,pool uuid,epoch uuid,rid uuid,
    resource uuid,template text,digest text,image text,issuer text,recovery bigint) RETURNS uuid
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE route uuid; slot harniqo.runner_vm_slots%ROWTYPE; work uuid;
BEGIN
    route:=harniqo.configure_runner_route(org,proj,sess,pool,epoch);
    SELECT t.workspace_id INTO STRICT work FROM harniqo.runner_routes rr JOIN harniqo.run_targets t USING(session_id)
      JOIN harniqo.runner_registrations reg ON (reg.organization_id,reg.project_id,reg.execution_target_id,reg.pool_id,reg.platform_epoch)=
        (rr.organization_id,rr.project_id,rr.execution_target_id,rr.pool_id,rr.platform_epoch)
      JOIN harniqo.deployment_configuration_revisions v ON v.deployment_revision_id=t.deployment_revision_id
      WHERE rr.route_id=route AND reg.runner_id=rid AND reg.revoked_at IS NULL AND v.snapshot->>'image_digest'=image
        AND v.snapshot->'limits' @> '{"vcpus":1,"memory_mib":1024,"disk_mib":8192}' FOR SHARE OF reg;
    SELECT * INTO slot FROM harniqo.runner_vm_slots WHERE route_id=route;
    IF FOUND THEN
        IF (slot.runner_id,slot.resource_id,slot.template_id,slot.configuration_sha256,slot.issuer_id,slot.recovery_generation)
            IS DISTINCT FROM (rid,resource,template,digest,issuer,recovery) THEN
            RAISE EXCEPTION 'vm_slot_conflict' USING ERRCODE='HQ409';
        END IF;
    ELSE
        IF EXISTS(SELECT FROM harniqo.runs WHERE session_id=sess) THEN RAISE EXCEPTION 'used_route' USING ERRCODE='HQ409'; END IF;
        INSERT INTO harniqo.runner_vm_slots(route_id,runner_id,resource_id,workspace_id,template_id,configuration_sha256,issuer_id,recovery_generation)
          VALUES(route,rid,resource,work,template,digest,issuer,recovery);
        -- Preexisting logical-only offers cannot establish readiness for this new physical slot.
        UPDATE harniqo.runner_offers SET offered_until=clock_timestamp() WHERE proofs @>
          jsonb_build_array(jsonb_build_object('runtime_instance_id',(SELECT runtime_instance_id FROM harniqo.runner_routes WHERE route_id=route)));
    END IF;
    RETURN route;
END $$;

CREATE FUNCTION harniqo.allocate_vm_runner_lease() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE slot harniqo.runner_vm_slots%ROWTYPE; issued bigint; deadline bigint;
BEGIN
    UPDATE harniqo.runner_vm_slots SET last_generation=last_generation+1 WHERE route_id=NEW.route_id RETURNING * INTO slot;
    IF NOT FOUND THEN RETURN NEW; END IF;
    IF slot.runner_id<>NEW.runner_id OR NEW.vm_stop IS NOT NULL THEN RAISE EXCEPTION 'vm_slot_fenced' USING ERRCODE='HQ409'; END IF;
    issued:=floor(extract(epoch FROM clock_timestamp()))::bigint;
    deadline:=floor(extract(epoch FROM NEW.expires_at))::bigint;
    IF deadline<=issued THEN RAISE EXCEPTION 'vm_lease_too_short' USING ERRCODE='HQ409'; END IF;
    NEW.resource_identity:=slot.resource_id;
    NEW.vm_current:=jsonb_build_object('resource_id',slot.resource_id,'organization_id',
      (SELECT organization_id FROM harniqo.runner_routes WHERE route_id=NEW.route_id),'workspace_id',slot.workspace_id,
      'attempt_id',NEW.attempt_id,'template_id',slot.template_id,'configuration_sha256',slot.configuration_sha256,
      'generation',slot.last_generation,'recovery_generation',slot.recovery_generation,'issued_at',issued,'expires_at',deadline);
    IF TG_OP='INSERT' THEN
        NEW.vm_launch:=NEW.vm_current;
        -- The signed launch can be delivered even if the HTTP response or input read is lost.
        -- Reconciliation must retain the writer until the Broker attests physical stop.
        UPDATE harniqo.hermes_attempts SET start_authorized_at=clock_timestamp() WHERE attempt_id=NEW.attempt_id;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER vm_allocate BEFORE INSERT OR UPDATE OF expires_at ON harniqo.runner_assignments
    FOR EACH ROW EXECUTE FUNCTION harniqo.allocate_vm_runner_lease();

CREATE FUNCTION harniqo.with_broker_lease(a harniqo.runner_assignments,envelope jsonb,purpose text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN a.vm_launch IS NULL THEN envelope ELSE envelope||jsonb_build_object('_broker',
    jsonb_build_object('issuer',(SELECT issuer_id FROM harniqo.runner_vm_slots WHERE route_id=a.route_id),'purpose',purpose,
      'claims',CASE purpose WHEN 'assignment' THEN a.vm_launch ELSE a.vm_current END)) END
$$;

ALTER FUNCTION harniqo.claim_runner_assignment(text,uuid,text,text,uuid,jsonb) RENAME TO claim_runner_assignment_base;
REVOKE ALL ON FUNCTION harniqo.claim_runner_assignment_base(text,uuid,text,text,uuid,jsonb) FROM harniqo_runner_api;
CREATE FUNCTION harniqo.claim_runner_assignment(fp text,epoch uuid,build text,policy text,req uuid,proofs jsonb,issuers text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations%ROWTYPE; a harniqo.runner_assignments%ROWTYPE; approved jsonb; response jsonb;
BEGIN
    reg:=harniqo.lock_runner(fp,epoch,build,policy);
    IF jsonb_typeof(proofs) IS DISTINCT FROM 'array' OR jsonb_array_length(proofs)>50 OR req IS NULL
      OR EXISTS(SELECT FROM jsonb_array_elements(proofs) p WHERE jsonb_typeof(p)<>'object'
        OR NOT (p ?& ARRAY['runtime_instance_id','configuration_sha256'])
        OR p-'vm_slot'-'runtime_instance_id'-'configuration_sha256'<>'{}'::jsonb
        OR coalesce(p->>'runtime_instance_id','') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        OR coalesce(p->>'configuration_sha256','') !~ '^[0-9a-f]{64}$')
      OR (SELECT count(DISTINCT p->>'runtime_instance_id') FROM jsonb_array_elements(proofs) p)<>jsonb_array_length(proofs)
      THEN RAISE EXCEPTION 'invalid_runner_offer' USING ERRCODE='22023'; END IF;
    SELECT * INTO a FROM harniqo.runner_assignments WHERE runner_id=reg.runner_id AND request_id=req;
    IF FOUND AND a.vm_launch IS NOT NULL THEN
        IF proofs<>'[]' AND NOT (a.vm_request_proofs @> proofs AND a.vm_request_proofs <@ proofs) THEN
            RAISE EXCEPTION 'request_id_conflict' USING ERRCODE='HQ409'; END IF;
        IF a.terminal_result IS NOT NULL THEN RAISE EXCEPTION 'assignment_terminal' USING ERRCODE='HQ410'; END IF;
        -- Replay the original, immutable ticket, including after expiry. This allows a
        -- scoped revoke/tombstone if the Supervisor died before recording the launch.
        RETURN harniqo.with_broker_lease(a,harniqo.runner_assignment_view(a),'assignment');
    END IF;
    SELECT coalesce(jsonb_agg(p-'vm_slot'),'[]'::jsonb) INTO approved FROM jsonb_array_elements(proofs) p
      LEFT JOIN harniqo.runner_routes rr ON rr.runtime_instance_id=(p->>'runtime_instance_id')::uuid
      LEFT JOIN harniqo.runner_vm_slots s ON s.route_id=rr.route_id
      WHERE (s.route_id IS NULL AND NOT (p ? 'vm_slot')) OR (s.runner_id=reg.runner_id AND s.issuer_id=ANY(issuers)
        AND p->'vm_slot'=jsonb_build_object('resource_id',s.resource_id,'template_id',s.template_id,'configuration_sha256',s.configuration_sha256));
    IF proofs<>'[]' AND approved='[]' THEN
        DELETE FROM harniqo.runner_offers WHERE runner_id=reg.runner_id;
        RETURN NULL;
    END IF;
    response:=harniqo.claim_runner_assignment_base(fp,epoch,build,policy,req,approved);
    IF response IS NULL THEN RETURN NULL; END IF;
    UPDATE harniqo.runner_assignments SET vm_request_proofs=proofs WHERE id=(response->>'id')::uuid AND vm_launch IS NOT NULL RETURNING * INTO a;
    IF NOT FOUND THEN RETURN response; END IF;
    RETURN harniqo.with_broker_lease(a,response,'assignment');
END $$;

ALTER FUNCTION harniqo.access_runner_assignment(text,uuid,text,text,uuid,jsonb,text,jsonb) RENAME TO access_runner_assignment_base;
REVOKE ALL ON FUNCTION harniqo.access_runner_assignment_base(text,uuid,text,text,uuid,jsonb,text,jsonb) FROM harniqo_runner_api;
CREATE FUNCTION harniqo.access_runner_assignment(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,action text,result jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a harniqo.runner_assignments%ROWTYPE; reg harniqo.runner_registrations%ROWTYPE; response jsonb;
BEGIN
    reg:=harniqo.lock_runner(fp,epoch,build,policy);
    SELECT * INTO a FROM harniqo.runner_assignments WHERE id=aid AND runner_id=reg.runner_id;
    IF a.vm_launch IS NOT NULL THEN
        PERFORM FROM harniqo.runs WHERE id=a.run_id FOR UPDATE;
        SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid FOR UPDATE;
        IF (action='complete' AND a.vm_stop IS NULL) OR (action IN ('input','renew','started') AND a.vm_stop IS NOT NULL) THEN
            RAISE EXCEPTION 'vm_stop_fence' USING ERRCODE='HQ409'; END IF;
    END IF;
    response:=harniqo.access_runner_assignment_base(fp,epoch,build,policy,aid,binding,action,result);
    IF action='renew' AND a.vm_launch IS NOT NULL THEN
        SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid;
        RETURN harniqo.with_broker_lease(a,response,'renewal');
    END IF;
    RETURN response;
END $$;

-- Only the trusted API calls this after verifying the Broker's stopped-purpose MAC.
-- The resulting proof is also bound to the exact persisted launch and recovery epoch.
CREATE FUNCTION harniqo.record_vm_stop(aid uuid,binding jsonb,issuer text,proof jsonb,abandon boolean) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE a harniqo.runner_assignments%ROWTYPE; r harniqo.runs%ROWTYPE; h harniqo.hermes_attempts%ROWTYPE; final_state text;
BEGIN
    SELECT run_id INTO r.id FROM harniqo.runner_assignments WHERE id=aid;
    SELECT * INTO STRICT r FROM harniqo.runs WHERE id=r.id FOR UPDATE;
    SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid FOR UPDATE;
    SELECT * INTO STRICT h FROM harniqo.hermes_attempts WHERE attempt_id=a.attempt_id;
    IF a.vm_launch IS NULL OR abandon IS NULL OR (SELECT issuer_id FROM harniqo.runner_vm_slots WHERE route_id=a.route_id) IS DISTINCT FROM issuer
      OR binding IS DISTINCT FROM jsonb_build_object('platform_epoch',h.platform_epoch,'lease_generation',h.lease_generation)
      OR proof-'generation'-'confirmed_at'-'signature'-'method' IS DISTINCT FROM a.vm_launch-'generation'-'issued_at'-'expires_at'
      OR coalesce(proof->>'method','') NOT IN ('libvirt_absent_after_confirmed_start','libvirt_absent_without_dispatch','libvirt_destroy_then_absent')
      OR coalesce(proof->>'signature','') !~ '^[0-9a-f]{64}$'
      OR jsonb_typeof(proof->'generation') IS DISTINCT FROM 'number' OR jsonb_typeof(proof->'confirmed_at') IS DISTINCT FROM 'number'
      OR (proof->>'confirmed_at')::bigint NOT BETWEEN (a.vm_launch->>'issued_at')::bigint-5 AND floor(extract(epoch FROM clock_timestamp()))::bigint+5
      OR (proof->>'generation')::bigint NOT BETWEEN (a.vm_launch->>'generation')::bigint AND (a.vm_current->>'generation')::bigint
      OR (a.vm_stop IS NOT NULL AND a.vm_stop<>proof) THEN RAISE EXCEPTION 'vm_stop_mismatch' USING ERRCODE='HQ409'; END IF;
    IF a.vm_stop IS NULL THEN UPDATE harniqo.runner_assignments SET vm_stop=proof WHERE id=aid; END IF;
    IF abandon AND a.terminal_result IS NULL THEN
        final_state:=CASE WHEN EXISTS(SELECT FROM harniqo.commands WHERE resource_id=r.id AND operation='request_stop')
          THEN 'cancelled' ELSE 'failed' END;
        UPDATE harniqo.runner_assignments SET terminal_result=jsonb_build_object('broker_stop',final_state) WHERE id=aid;
        PERFORM harniqo.runner_status(r.id,final_state,'');
    END IF;
    RETURN jsonb_build_object('run_id',r.id,'attempt_id',a.attempt_id);
END $$;
CREATE FUNCTION harniqo.runner_vm_stopped(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,issuer text,proof jsonb,abandon boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations%ROWTYPE;
BEGIN
    reg:=harniqo.lock_runner(fp,epoch,build,policy);
    IF NOT EXISTS(SELECT FROM harniqo.runner_assignments WHERE id=aid AND runner_id=reg.runner_id) THEN
        RAISE EXCEPTION 'unknown_runner_assignment' USING ERRCODE='42501'; END IF;
    RETURN harniqo.record_vm_stop(aid,binding,issuer,proof,abandon);
END $$;

REVOKE ALL ON harniqo.runner_vm_slots FROM PUBLIC,harniqo_worker,harniqo_control,harniqo_runner_api;
REVOKE ALL ON FUNCTION harniqo.allocate_vm_runner_lease(),harniqo.with_broker_lease(harniqo.runner_assignments,jsonb,text),
  harniqo.configure_vm_runner_route(uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,text,text,text,bigint),
  harniqo.claim_runner_assignment(text,uuid,text,text,uuid,jsonb,text[]),harniqo.access_runner_assignment(text,uuid,text,text,uuid,jsonb,text,jsonb),
  harniqo.record_vm_stop(uuid,jsonb,text,jsonb,boolean),harniqo.runner_vm_stopped(text,uuid,text,text,uuid,jsonb,text,jsonb,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.claim_runner_assignment(text,uuid,text,text,uuid,jsonb,text[]),
  harniqo.access_runner_assignment(text,uuid,text,text,uuid,jsonb,text,jsonb),
  harniqo.runner_vm_stopped(text,uuid,text,text,uuid,jsonb,text,jsonb,boolean) TO harniqo_runner_api;
