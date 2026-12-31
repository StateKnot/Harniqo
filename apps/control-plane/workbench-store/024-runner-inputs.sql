-- Keep 020's lock order, registration, replay and capacity guards. Extend the
-- post-VM-filter claim routine to distinguish file-capable offers.
CREATE OR REPLACE FUNCTION harniqo.claim_runner_assignment_base(fp text,epoch uuid,build text,policy text,req uuid,proofs jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations%ROWTYPE; a harniqo.runner_assignments%ROWTYPE; r harniqo.runs%ROWTYPE;
    aid uuid; moment timestamptz; b harniqo.hermes_execution_bindings%ROWTYPE;
BEGIN
    reg:=harniqo.lock_runner(fp,epoch,build,policy);
    IF req IS NULL OR jsonb_typeof(proofs) IS DISTINCT FROM 'array' OR jsonb_array_length(proofs)>50
      OR EXISTS(SELECT FROM jsonb_array_elements(proofs) item WHERE jsonb_typeof(item)<>'object'
        OR NOT(item ?& ARRAY['runtime_instance_id','configuration_sha256']) OR item-'runtime_instance_id'-'configuration_sha256'-'file_protocol_version'<>'{}'::jsonb
        OR (item ? 'file_protocol_version' AND item->'file_protocol_version'<>'2'::jsonb)
        OR (item->>'runtime_instance_id') IS NULL OR (item->>'runtime_instance_id') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        OR (item->>'configuration_sha256') IS NULL OR (item->>'configuration_sha256') !~ '^[0-9a-f]{64}$')
      OR (SELECT count(DISTINCT item->>'runtime_instance_id') FROM jsonb_array_elements(proofs) item)<>jsonb_array_length(proofs)
      THEN RAISE EXCEPTION 'invalid_runner_offer' USING ERRCODE='22023'; END IF;
    SELECT * INTO a FROM harniqo.runner_assignments WHERE runner_id=reg.runner_id AND request_id=req;
    IF FOUND THEN
        IF proofs<>'[]'::jsonb AND NOT (a.offered_proofs @> proofs AND a.offered_proofs <@ proofs) THEN RAISE EXCEPTION 'request_id_conflict' USING ERRCODE='HQ409'; END IF;
        SELECT * INTO STRICT r FROM harniqo.runs WHERE id=a.run_id FOR UPDATE;
        IF r.ended_at IS NOT NULL THEN RAISE EXCEPTION 'assignment_terminal' USING ERRCODE='HQ410'; END IF;
        IF a.expires_at<=clock_timestamp() OR r.state IN ('stopping','reconciling') OR NOT harniqo.runner_execution_allowed(r)
          THEN RAISE EXCEPTION 'assignment_no_longer_executable' USING ERRCODE='HQ409'; END IF;
        RETURN harniqo.runner_assignment_view(a);
    END IF;
    IF proofs='[]'::jsonb THEN
        INSERT INTO harniqo.runner_closed_claims VALUES(reg.runner_id,req) ON CONFLICT DO NOTHING;
        RETURN NULL;
    END IF;
    IF EXISTS(SELECT FROM harniqo.runner_closed_claims WHERE runner_id=reg.runner_id AND request_id=req) THEN RETURN NULL; END IF;
    -- Accepted work and public readiness both use this short-lived, exact runtime/digest proof.
    INSERT INTO harniqo.runner_offers VALUES(reg.runner_id,build,policy,proofs,clock_timestamp()+interval '20 seconds')
      ON CONFLICT (runner_id) DO UPDATE SET proofs=excluded.proofs,build_id=excluded.build_id,policy_hash=excluded.policy_hash,offered_until=excluded.offered_until;
    -- Reflect the authenticated runtime's capability in the existing desktop
    -- catalog. Recheck the exact proof below when claiming a queued file Run.
    UPDATE harniqo.run_targets target SET accepts_files=(proof ? 'file_protocol_version')
      FROM jsonb_array_elements(proofs) proof
      JOIN harniqo.runner_routes route ON route.runtime_instance_id=(proof->>'runtime_instance_id')::uuid
      JOIN harniqo.hermes_execution_bindings exec ON exec.runtime_instance_id=route.runtime_instance_id
      WHERE target.session_id=route.session_id AND target.accepts_files<>(proof ? 'file_protocol_version')
        AND exec.expected_configuration_sha256=proof->>'configuration_sha256'
        AND (route.organization_id,route.project_id,route.execution_target_id,route.pool_id,route.platform_epoch)=
          (reg.organization_id,reg.project_id,reg.execution_target_id,reg.pool_id,epoch);
    IF reg.capacity <= (SELECT count(*) FROM harniqo.runner_assignments WHERE runner_id=reg.runner_id AND terminal_result IS NULL) THEN RETURN NULL; END IF;
    SELECT task.* INTO r FROM harniqo.runs task JOIN harniqo.runner_routes route ON route.route_id=task.runner_route_id
      WHERE (route.organization_id,route.project_id,route.execution_target_id,route.pool_id,route.platform_epoch)=
        (reg.organization_id,reg.project_id,reg.execution_target_id,reg.pool_id,epoch)
        AND proofs @> jsonb_build_array(jsonb_build_object('runtime_instance_id',route.runtime_instance_id,'configuration_sha256',task.configuration_sha256))
        AND (proofs @> jsonb_build_array(jsonb_build_object('runtime_instance_id',route.runtime_instance_id,'file_protocol_version',2))
          OR NOT EXISTS(SELECT FROM harniqo.input_snapshot_files WHERE snapshot_id=task.input_snapshot_id))
        AND task.state='accepted' AND task.active_attempt_id IS NULL AND harniqo.runner_execution_allowed(task)
        AND NOT EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.workspace_id=task.workspace_id AND h.released_at IS NULL)
      ORDER BY task.accepted_at,task.id LIMIT 1 FOR UPDATE OF task SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT binding.* INTO STRICT b FROM harniqo.hermes_execution_bindings binding JOIN harniqo.runner_routes route USING(runtime_instance_id)
      WHERE route.route_id=r.runner_route_id;
    INSERT INTO harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,execution_target_id,
      deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,native_session_id)
      VALUES(r.organization_id,r.project_id,r.principal_id,r.id,gen_random_uuid(),r.workspace_id,r.execution_target_id,
        r.deployment_revision_id,b.runtime_instance_id,b.harness_release_id,epoch,b.instance_generation,'harniqo_'||r.session_id)
      ON CONFLICT (workspace_id) WHERE released_at IS NULL DO NOTHING RETURNING attempt_id INTO aid;
    IF NOT FOUND THEN RETURN NULL; END IF;
    moment:=clock_timestamp();
    INSERT INTO harniqo.runner_assignments(runner_id,route_id,request_id,offered_proofs,run_id,attempt_id,issued_at,expires_at)
      VALUES(reg.runner_id,r.runner_route_id,req,proofs,r.id,aid,moment,least(reg.certificate_expires_at,moment+interval '30 seconds',
        moment+make_interval(secs=>(SELECT (v.snapshot->'limits'->>'wall_time_seconds')::integer
          FROM harniqo.deployment_configuration_revisions v WHERE v.deployment_revision_id=r.deployment_revision_id)))) RETURNING * INTO a;
    UPDATE harniqo.runs SET active_attempt_id=aid WHERE id=r.id;
    PERFORM harniqo.runner_status(r.id,'queued');
    PERFORM harniqo.runner_status(r.id,'provisioning');
    RETURN harniqo.runner_assignment_view(a);
END $$;

CREATE OR REPLACE FUNCTION harniqo.claim_runner_assignment(fp text,epoch uuid,build text,policy text,req uuid,proofs jsonb,issuers text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations%ROWTYPE; a harniqo.runner_assignments%ROWTYPE; approved jsonb; response jsonb;
BEGIN
    reg:=harniqo.lock_runner(fp,epoch,build,policy);
    IF jsonb_typeof(proofs) IS DISTINCT FROM 'array' OR jsonb_array_length(proofs)>50 OR req IS NULL
      OR EXISTS(SELECT FROM jsonb_array_elements(proofs) p WHERE jsonb_typeof(p)<>'object'
        OR NOT (p ?& ARRAY['runtime_instance_id','configuration_sha256'])
        OR p-'vm_slot'-'file_protocol_version'-'runtime_instance_id'-'configuration_sha256'<>'{}'::jsonb
        OR (p ? 'file_protocol_version' AND p->'file_protocol_version'<>'2'::jsonb)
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

CREATE OR REPLACE FUNCTION harniqo.pin_runner_transport() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE route harniqo.runner_routes%ROWTYPE;
BEGIN
    SELECT * INTO route FROM harniqo.runner_routes WHERE session_id=NEW.session_id;
    NEW.runner_route_id:=route.route_id;
    IF route.route_id IS NOT NULL AND (route.platform_epoch IS DISTINCT FROM nullif(current_setting('app.platform_epoch',true),'')::uuid
      OR (EXISTS(SELECT FROM harniqo.input_snapshot_files f WHERE f.snapshot_id=NEW.input_snapshot_id)
        AND NOT EXISTS(SELECT FROM harniqo.runner_offers f CROSS JOIN LATERAL harniqo.available_runner_capacity(
          route.organization_id,route.project_id,route.execution_target_id,route.pool_id,route.platform_epoch,f.policy_hash) r
          JOIN harniqo.runner_registrations reg ON reg.runner_id=r.runner_id
          JOIN harniqo.hermes_execution_bindings exec ON exec.runtime_instance_id=route.runtime_instance_id
          WHERE f.runner_id=r.runner_id AND f.build_id=reg.build_id AND f.offered_until>statement_timestamp()
          AND f.proofs @> jsonb_build_array(jsonb_build_object('runtime_instance_id',route.runtime_instance_id,
            'configuration_sha256',exec.expected_configuration_sha256,'file_protocol_version',2))
          AND r.capacity>(SELECT count(*) FROM harniqo.runner_assignments a WHERE a.runner_id=r.runner_id AND a.terminal_result IS NULL)))) THEN
        RAISE EXCEPTION 'runner_route_unavailable' USING ERRCODE='HQ017';
    END IF;
    RETURN NEW;
END $$;

-- Reuse the exact mTLS/epoch/lease/input gate for each read, including stream
-- rechecks. Only the trusted API sees the registered storage key.
CREATE FUNCTION harniqo.runner_input_snapshot(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,file_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE payload jsonb; files jsonb; selected jsonb;
BEGIN
  payload:=harniqo.access_runner_assignment(fp,epoch,build,policy,aid,binding,'input',NULL);
  IF EXISTS(SELECT FROM harniqo.runner_assignments a WHERE a.id=aid
      AND (a.vm_current->>'expires_at')::bigint<=extract(epoch FROM clock_timestamp())) THEN
    RAISE EXCEPTION 'vm_expired' USING ERRCODE='HQ409';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('uploadId',u.id,'filename',u.filename,
    'byteSize',u.size_bytes,'mediaType',u.media_type,'sha256',u.sha256,
    'key',CASE WHEN u.state='ready' THEN u.object_key END) ORDER BY f.ordinal),'[]') INTO files
  FROM harniqo.input_snapshot_files f JOIN harniqo.workbench_uploads u
    ON (u.organization_id,u.project_id,u.principal_id,u.id)=(f.organization_id,f.project_id,f.principal_id,f.file_id)
  WHERE (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=
    ((payload#>>'{assignment,organizationId}')::uuid,(payload#>>'{assignment,projectId}')::uuid,
     (payload#>>'{assignment,principalId}')::uuid,(payload->>'input_snapshot_id')::uuid);
  IF EXISTS(SELECT FROM jsonb_array_elements(files) item WHERE item->>'key' IS NULL)
    THEN RAISE EXCEPTION 'file_unavailable' USING ERRCODE='HQ409'; END IF;
  IF file_id IS NOT NULL THEN
    SELECT item INTO selected FROM jsonb_array_elements(files) item WHERE (item->>'uploadId')::uuid=file_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'file_outside_assignment' USING ERRCODE='42501'; END IF;
    RETURN selected;
  END IF;
  IF files='[]'::jsonb THEN RETURN payload; END IF;
  RETURN payload || jsonb_build_object('files',(SELECT jsonb_agg(item-'key' ORDER BY ord)
    FROM jsonb_array_elements(files) WITH ORDINALITY f(item,ord)));
END $$;
REVOKE ALL ON FUNCTION harniqo.runner_input_snapshot(text,uuid,text,text,uuid,jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.runner_input_snapshot(text,uuid,text,text,uuid,jsonb,uuid) TO harniqo_runner_api;
