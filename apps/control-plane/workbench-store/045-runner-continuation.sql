CREATE OR REPLACE FUNCTION harniqo.runner_status(rid uuid,new_state text, terminal_text text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior text; r harniqo.runs%ROWTYPE;
BEGIN
    SELECT state INTO STRICT prior FROM harniqo.runs WHERE id=rid FOR UPDATE;
    UPDATE harniqo.runs SET state=new_state, revision=revision+1,last_seq=last_seq+1,
      ended_at=CASE WHEN terminal_text IS NOT NULL THEN clock_timestamp() END,output_text=terminal_text,
      continuation_refusal=CASE WHEN new_state='failed' THEN
        (SELECT terminal_result->>'continuation_refusal' FROM harniqo.runner_assignments WHERE run_id=rid) END,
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

-- A continuation can fail before Hermes assigns a native Run ID. The mTLS
-- Runner reports retirement of the exact assignment. A VM also requires its
-- independent, previously verified Broker stop record.
CREATE FUNCTION harniqo.refuse_runner_continuation(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,result jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations; a harniqo.runner_assignments; r harniqo.runs; h harniqo.hermes_attempts;
BEGIN
  reg:=harniqo.lock_runner(fp,epoch,build,policy);
  SELECT * INTO a FROM harniqo.runner_assignments WHERE id=aid AND runner_id=reg.runner_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_runner_assignment' USING ERRCODE='42501'; END IF;
  SELECT * INTO STRICT r FROM harniqo.runs WHERE id=a.run_id FOR UPDATE;
  SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid FOR UPDATE;
  SELECT * INTO STRICT h FROM harniqo.hermes_attempts WHERE attempt_id=a.attempt_id AND run_id=r.id FOR UPDATE;
  IF h.platform_epoch<>epoch OR binding IS DISTINCT FROM jsonb_build_object('platform_epoch',epoch,'lease_generation',h.lease_generation)
    OR result IS DISTINCT FROM jsonb_build_object('state','failed','continuation_refusal','native_session_unavailable',
      'native_session_id',h.native_session_id,'stop_proof',jsonb_build_object('resource_identity',a.resource_identity,
        'runtime_instance_id',h.runtime_instance_id,'attempt_id',a.attempt_id,'writer_exited',true))
    THEN RAISE EXCEPTION 'invalid_resume_observation' USING ERRCODE='HQ409'; END IF;
  IF a.terminal_result IS NOT NULL THEN
    IF a.terminal_result=result AND r.continuation_refusal='native_session_unavailable' THEN
      RETURN jsonb_build_object('state',r.state,'run_id',r.id);
    END IF;
    RAISE EXCEPTION 'assignment_terminal' USING ERRCODE='HQ410';
  END IF;
  IF (a.vm_launch IS NOT NULL AND (a.vm_stop IS NULL OR a.vm_stop->>'method'='libvirt_absent_without_dispatch'))
    OR r.active_attempt_id IS DISTINCT FROM a.attempt_id OR r.state NOT IN ('provisioning','stopping','reconciling')
    OR r.native_session IS NOT NULL OR r.started_at IS NOT NULL OR h.native_run_id IS NOT NULL
    OR h.start_authorized_at IS NULL OR h.released_at IS NOT NULL OR h.native_source_seq<>0
    OR a.artifact_manifest IS NOT NULL OR a.vm_interruption IS NOT NULL
    OR NOT EXISTS(SELECT FROM harniqo.runs old WHERE old.session_id=r.session_id AND old.id<>r.id
      AND old.native_session @> jsonb_build_object('native_id',h.native_session_id,'runtime_instance_id',h.runtime_instance_id,
        'instance_generation',h.instance_generation,'harness_release_id',h.harness_release_id,'workspace_id',h.workspace_id))
    THEN RAISE EXCEPTION 'resume_refusal_conflict' USING ERRCODE='HQ409'; END IF;
  UPDATE harniqo.runner_assignments SET terminal_result=result WHERE id=aid;
  PERFORM harniqo.runner_status(r.id,'failed','');
  RETURN jsonb_build_object('state','failed','run_id',r.id);
END $$;
REVOKE ALL ON FUNCTION harniqo.refuse_runner_continuation(text,uuid,text,text,uuid,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.refuse_runner_continuation(text,uuid,text,text,uuid,jsonb,jsonb) TO harniqo_runner_api;
