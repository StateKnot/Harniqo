-- A Trial retains its original Run, reservation, gateway counters and stop command.
-- At most one replacement is possible. The legacy worker may only insert first attempts.
ALTER TABLE harniqo.hermes_attempts DROP CONSTRAINT hermes_attempts_pkey,
  ADD COLUMN retry_of uuid,
  ADD COLUMN retry_reason text,
  ADD PRIMARY KEY (organization_id,project_id,principal_id,run_id,attempt_id),
  ADD FOREIGN KEY (organization_id,project_id,principal_id,run_id,retry_of)
    REFERENCES harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id),
  ADD CHECK ((retry_of IS NULL)=(retry_reason IS NULL) AND retry_of IS DISTINCT FROM attempt_id
    AND retry_reason IN ('not_dispatched','never_authorized'));
CREATE UNIQUE INDEX trial_attempt_slots ON harniqo.hermes_attempts(run_id,(retry_of IS NULL));
CREATE UNIQUE INDEX one_active_attempt ON harniqo.hermes_attempts(run_id) WHERE released_at IS NULL;
REVOKE INSERT ON harniqo.hermes_attempts FROM harniqo_worker;
GRANT INSERT(organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,execution_target_id,
  deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,native_session_id)
  ON harniqo.hermes_attempts TO harniqo_worker;
ALTER TABLE harniqo.runner_assignments DROP CONSTRAINT runner_assignments_run_id_key;
CREATE UNIQUE INDEX one_active_assignment ON harniqo.runner_assignments(run_id) WHERE terminal_result IS NULL;

-- Called only under the Run lock after recording a definitive, fenced outcome.
-- Create the replacement in the same transaction as the release. Replaying a
-- stop receipt or restarting the coordinator cannot consume another slot.
CREATE FUNCTION harniqo.retry_trial_prestart(rid uuid,previous uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE why text; replacement uuid:=gen_random_uuid(); prior text;
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.trial_jobs WHERE run_id=rid) THEN RETURN false; END IF;
  -- Gateway admission rechecks the assignment under this same lock. A concurrent
  -- reservation must be visible here or observe the retirement and fail closed.
  PERFORM FROM harniqo.run_model_budgets WHERE run_id=rid FOR UPDATE;
  SELECT r.state,CASE
      WHEN a.vm_launch IS NOT NULL AND a.vm_stop->>'method'='libvirt_absent_without_dispatch'
        AND a.terminal_result='{"broker_stop":"failed"}'::jsonb THEN 'not_dispatched'
      WHEN a.vm_launch IS NULL AND h.start_authorized_at IS NULL AND a.expires_at<=clock_timestamp()
        AND a.terminal_result='{"control_plane":"never_authorized"}'::jsonb THEN 'never_authorized'
    END INTO prior,why
    FROM harniqo.runs r
    JOIN harniqo.trial_jobs j ON (j.organization_id,j.project_id,j.principal_id,j.run_id,j.session_id,j.snapshot_id)
      =(r.organization_id,r.project_id,r.principal_id,r.id,r.session_id,r.input_snapshot_id)
    JOIN harniqo.experiment_manifests e ON e.id=j.experiment_id AND e.author_id=j.principal_id
    JOIN harniqo.hermes_attempts h ON h.run_id=r.id AND h.attempt_id=r.active_attempt_id
    JOIN harniqo.runner_assignments a ON a.attempt_id=h.attempt_id AND a.run_id=r.id AND a.route_id=r.runner_route_id
    JOIN harniqo.runner_routes route ON route.route_id=a.route_id AND route.platform_epoch=h.platform_epoch
    WHERE r.id=rid AND h.attempt_id=previous AND h.retry_of IS NULL AND h.released_at IS NULL
      AND r.state IN ('provisioning','reconciling') AND r.started_at IS NULL AND r.ended_at IS NULL
      AND r.native_session IS NULL AND h.native_run_id IS NULL AND h.native_source_seq=0
      AND a.artifact_manifest IS NULL AND a.vm_interruption IS NULL
      AND e.manifest#>'{draft,retry_undispatched}'='true'::jsonb
      AND e.manifest->>'platform_epoch'=h.platform_epoch::text AND j.issue IS NULL
      AND (SELECT body->>'action' FROM harniqo.experiment_commands WHERE experiment_id=e.id
        ORDER BY revision DESC LIMIT 1) IN ('start','resume','pause')
      AND harniqo.runner_execution_allowed(r)
      AND NOT EXISTS(SELECT FROM harniqo.commands WHERE resource_id=r.id AND operation='request_stop')
      AND NOT EXISTS(SELECT FROM harniqo.run_model_budgets WHERE run_id=r.id
        AND (authorized_requests>0 OR authorized_tool_steps>0 OR last_denial IS NOT NULL))
      AND NOT EXISTS(SELECT FROM harniqo.attempt_model_usage WHERE attempt_id=h.attempt_id);
  IF why IS NULL THEN RETURN false; END IF;
  IF prior<>'reconciling' THEN PERFORM harniqo.runner_status(rid,'reconciling'); END IF;
  UPDATE harniqo.hermes_attempts SET released_at=clock_timestamp() WHERE attempt_id=previous;
  INSERT INTO harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,
    execution_target_id,deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,
    instance_generation,native_session_id,retry_of,retry_reason)
    SELECT organization_id,project_id,principal_id,run_id,replacement,workspace_id,execution_target_id,
      deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,
      native_session_id,previous,why FROM harniqo.hermes_attempts WHERE attempt_id=previous;
  UPDATE harniqo.runs SET active_attempt_id=replacement WHERE id=rid;
  PERFORM harniqo.runner_status(rid,'queued');
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION harniqo.retry_trial_prestart(uuid,uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION harniqo.runner_status(rid uuid,new_state text, terminal_text text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior text; r harniqo.runs%ROWTYPE;
BEGIN
    SELECT state INTO STRICT prior FROM harniqo.runs WHERE id=rid FOR UPDATE;
    UPDATE harniqo.runs SET state=new_state, revision=revision+1,last_seq=last_seq+1,
      ended_at=CASE WHEN terminal_text IS NOT NULL THEN clock_timestamp() END,output_text=terminal_text,
      continuation_refusal=CASE WHEN new_state='failed' THEN
        (SELECT terminal_result->>'continuation_refusal' FROM harniqo.runner_assignments WHERE run_id=rid AND attempt_id=harniqo.runs.active_attempt_id) END,
      active_attempt_id=CASE WHEN terminal_text IS NULL THEN active_attempt_id END
      WHERE id=rid RETURNING * INTO STRICT r;
    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
      VALUES(r.organization_id,r.project_id,r.principal_id,gen_random_uuid(),r.id,r.last_seq,clock_timestamp(),jsonb_build_object(
        'type','run.status_changed','payload',jsonb_build_object('previous_state',prior,'state',new_state,'run_revision',r.revision)
          || jsonb_strip_nulls(jsonb_build_object('reason',r.continuation_refusal))));
    IF terminal_text IS NOT NULL THEN
        UPDATE harniqo.workbench_budget_reservations SET finalized_at=clock_timestamp() WHERE run_id=rid AND finalized_at IS NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'missing_run_reservation'; END IF;
        UPDATE harniqo.commands SET state='applied' WHERE resource_id=rid AND operation IN ('submit_run','request_stop') AND state='accepted';
        UPDATE harniqo.hermes_attempts SET released_at=clock_timestamp() WHERE run_id=rid AND released_at IS NULL;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION harniqo.run_execution_reference(p_run uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('attempt_id',h.attempt_id,'native_run_id',h.native_run_id))
    FROM harniqo.runs r
    JOIN harniqo.hermes_attempts h
      ON (h.organization_id,h.project_id,h.principal_id,h.run_id,h.workspace_id,h.deployment_revision_id)
       = (r.organization_id,r.project_id,r.principal_id,r.id,r.workspace_id,r.deployment_revision_id)
    JOIN harniqo.project_memberships m
      ON (m.organization_id,m.project_id,m.principal_id)=(r.organization_id,r.project_id,r.principal_id)
    WHERE r.id=p_run AND m.can_read
      AND r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND r.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
      AND (r.active_attempt_id IS NULL OR r.active_attempt_id=h.attempt_id)
      AND (h.native_run_id IS NULL OR r.native_session @> jsonb_build_object(
        'native_id',h.native_session_id,'runtime_instance_id',h.runtime_instance_id,
        'instance_generation',h.instance_generation,'harness_release_id',h.harness_release_id,'workspace_id',h.workspace_id))
    ORDER BY h.lease_generation DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION harniqo.record_vm_stop(aid uuid,binding jsonb,issuer text,proof jsonb,abandon boolean) RETURNS jsonb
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
        IF final_state<>'failed' OR NOT harniqo.retry_trial_prestart(r.id,a.attempt_id) THEN
            PERFORM harniqo.runner_status(r.id,final_state,'');
        END IF;
    END IF;
    RETURN jsonb_build_object('run_id',r.id,'attempt_id',a.attempt_id);
END $$;

CREATE OR REPLACE FUNCTION harniqo.reconcile_runner_assignments(epoch uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE task harniqo.runs%ROWTYPE; item harniqo.runner_assignments%ROWTYPE; started timestamptz; total integer:=0;
BEGIN
  FOR task IN SELECT r.* FROM harniqo.runs r JOIN harniqo.runner_routes route ON route.route_id=r.runner_route_id
    LEFT JOIN harniqo.runner_assignments a ON a.attempt_id=r.active_attempt_id LEFT JOIN harniqo.runner_registrations reg ON reg.runner_id=a.runner_id
    WHERE r.ended_at IS NULL AND r.state<>'reconciling' AND (r.state='stopping' OR route.platform_epoch<>epoch
      OR NOT harniqo.runner_execution_allowed(r) OR a.expires_at<=clock_timestamp() OR reg.revoked_at IS NOT NULL)
    ORDER BY r.accepted_at,r.id LIMIT 100 FOR UPDATE OF r SKIP LOCKED LOOP
      SELECT * INTO item FROM harniqo.runner_assignments WHERE attempt_id=task.active_attempt_id FOR UPDATE;
      SELECT start_authorized_at INTO started FROM harniqo.hermes_attempts WHERE attempt_id=item.attempt_id;
      IF started IS NULL THEN
          IF item.id IS NOT NULL THEN UPDATE harniqo.runner_assignments SET terminal_result='{"control_plane":"never_authorized"}'::jsonb WHERE id=item.id; END IF;
          IF item.id IS NOT NULL AND task.state<>'stopping' AND epoch=
            (SELECT platform_epoch FROM harniqo.runner_routes WHERE route_id=task.runner_route_id) THEN
              IF harniqo.retry_trial_prestart(task.id,item.attempt_id) THEN
                  total:=total+1;
                  CONTINUE;
              END IF;
          END IF;
          PERFORM harniqo.runner_status(task.id,CASE WHEN task.state='stopping' THEN 'cancelled' ELSE 'failed' END,'');
      ELSE
          PERFORM harniqo.runner_status(task.id,'reconciling');
      END IF;
      total:=total+1;
  END LOOP;
  RETURN total;
END $$;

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
        IF r.ended_at IS NOT NULL OR r.active_attempt_id IS DISTINCT FROM a.attempt_id OR a.terminal_result IS NOT NULL THEN RAISE EXCEPTION 'assignment_terminal' USING ERRCODE='HQ410'; END IF;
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
        AND harniqo.runner_execution_allowed(task)
        AND ((task.state='accepted' AND task.active_attempt_id IS NULL
          AND NOT EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.workspace_id=task.workspace_id AND h.released_at IS NULL))
          OR (task.state='queued' AND EXISTS(
            SELECT FROM harniqo.hermes_attempts h JOIN harniqo.hermes_execution_bindings pin USING(runtime_instance_id)
            WHERE h.attempt_id=task.active_attempt_id AND h.run_id=task.id AND h.retry_of IS NOT NULL
              AND h.released_at IS NULL AND h.start_authorized_at IS NULL AND h.platform_epoch=epoch
              AND h.runtime_instance_id=route.runtime_instance_id AND h.instance_generation=pin.instance_generation
              AND h.harness_release_id=pin.harness_release_id)
            AND NOT EXISTS(SELECT FROM harniqo.commands WHERE resource_id=task.id AND operation='request_stop')))
      ORDER BY task.accepted_at,task.id LIMIT 1 FOR UPDATE OF task SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT binding.* INTO STRICT b FROM harniqo.hermes_execution_bindings binding JOIN harniqo.runner_routes route USING(runtime_instance_id)
      WHERE route.route_id=r.runner_route_id;
    IF r.state='queued' THEN
        aid:=r.active_attempt_id;
    ELSE
        INSERT INTO harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,execution_target_id,
          deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,native_session_id)
          VALUES(r.organization_id,r.project_id,r.principal_id,r.id,gen_random_uuid(),r.workspace_id,r.execution_target_id,
            r.deployment_revision_id,b.runtime_instance_id,b.harness_release_id,epoch,b.instance_generation,'harniqo_'||r.session_id)
          ON CONFLICT (workspace_id) WHERE released_at IS NULL DO NOTHING RETURNING attempt_id INTO aid;
        IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;
    moment:=clock_timestamp();
    INSERT INTO harniqo.runner_assignments(runner_id,route_id,request_id,offered_proofs,run_id,attempt_id,issued_at,expires_at)
      VALUES(reg.runner_id,r.runner_route_id,req,proofs,r.id,aid,moment,least(reg.certificate_expires_at,moment+interval '30 seconds',
        moment+make_interval(secs=>(SELECT (v.snapshot->'limits'->>'wall_time_seconds')::integer
          FROM harniqo.deployment_configuration_revisions v WHERE v.deployment_revision_id=r.deployment_revision_id)))) RETURNING * INTO a;
    IF r.state='accepted' THEN
        UPDATE harniqo.runs SET active_attempt_id=aid WHERE id=r.id;
        PERFORM harniqo.runner_status(r.id,'queued');
    END IF;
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
        PERFORM FROM harniqo.runs WHERE id=a.run_id AND active_attempt_id=a.attempt_id FOR UPDATE;
        IF NOT FOUND OR a.terminal_result IS NOT NULL THEN RAISE EXCEPTION 'assignment_terminal' USING ERRCODE='HQ410'; END IF;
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

CREATE OR REPLACE FUNCTION harniqo.experiment_execution(pid uuid,eid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('experiment_id',e.id,'sha256',e.manifest->>'sha256',
    'can_control',m.can_submit AND e.author_id=m.principal_id,'revision',coalesce(c.revision,0),
    'state',CASE WHEN c.revision IS NULL THEN 'planned'
      WHEN c.action='cancel' THEN CASE WHEN q.active THEN 'cancelling' ELSE 'cancelled' END
      WHEN NOT q.active THEN 'finished' WHEN c.action='pause' THEN 'paused' ELSE 'running' END,
    'items',q.items)
  FROM harniqo.experiment_manifests e JOIN harniqo.project_memberships m USING(organization_id,project_id)
    LEFT JOIN LATERAL (SELECT revision,body->>'action' AS action FROM harniqo.experiment_commands
      WHERE experiment_id=e.id ORDER BY revision DESC LIMIT 1) c ON true
    CROSS JOIN LATERAL (
      WITH capacity AS MATERIALIZED (SELECT * FROM harniqo.trial_capacity(e.id)),
        occupied AS MATERIALIZED (SELECT harniqo.trial_full(e.id) AS full)
      SELECT bool_or(j.ordinal IS NOT NULL AND j.issue IS NULL AND r.ended_at IS NULL) AS active,
        jsonb_agg(jsonb_build_object('ordinal',t.ordinal,'session_id',j.session_id,'run_id',j.run_id,
          'attempt_id',r.active_attempt_id,'state',coalesce(r.state,CASE
            WHEN cardinality(t.issues)>0 THEN 'incompatible' WHEN j.issue='CANCELLED' THEN 'cancelled'
            WHEN j.issue IS NOT NULL THEN 'failed' WHEN j.session_id IS NOT NULL OR j.claim IS NOT NULL THEN 'preparing' ELSE 'pending' END),
          'issue',coalesce(t.issues[1],nullif(j.issue,'CANCELLED'),
            CASE WHEN j.issue IS NULL AND j.run_id IS NULL AND j.ordinal IS NOT NULL THEN
              CASE WHEN c.action='pause' THEN 'PAUSED'
                WHEN j.session_id IS NULL AND j.claim IS NULL AND occupied.full THEN 'EXPERIMENT_CONCURRENCY'
                ELSE coalesce(capacity.waiting,j.waiting) END END))
          || CASE WHEN h.retry_of IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('retry',jsonb_build_object(
            'first_attempt_id',h.retry_of,'reason',h.retry_reason,'attempt_id',h.attempt_id,
            'first_environment_ms',(extract(epoch FROM u.released_at-u.allocated_at)*1000)::bigint)) END
          ORDER BY t.ordinal) AS items
      FROM harniqo.trials t LEFT JOIN harniqo.trial_jobs j USING(experiment_id,ordinal)
      CROSS JOIN occupied LEFT JOIN capacity ON capacity.candidate=t.candidate
      LEFT JOIN harniqo.runs r ON r.id=j.run_id
      LEFT JOIN harniqo.hermes_attempts h ON h.run_id=r.id AND h.retry_of IS NOT NULL
      LEFT JOIN harniqo.attempt_environment_usage u ON u.attempt_id=h.retry_of
      WHERE t.experiment_id=e.id
    ) q
  WHERE (e.organization_id,e.project_id,e.id)=(current_setting('app.organization_id')::uuid,pid,eid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
$$;
