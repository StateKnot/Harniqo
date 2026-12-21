-- A replacement can fail after publication, when cancelling would expose a
-- partially bound deployment. Keep admission paused across the handoff.
ALTER TABLE harniqo.deployment_rollouts
  ADD COLUMN recovery_of uuid REFERENCES harniqo.deployment_rollouts(id),
  ADD COLUMN resumed_from uuid REFERENCES harniqo.deployment_rollouts(id),
  ADD CHECK (recovery_of IS NULL OR recovery_of<>id AND rollback_id IS NOT NULL),
  ADD CHECK (resumed_from IS NULL OR resumed_from<>id AND target_id IS NOT NULL);

ALTER FUNCTION harniqo.rollout_status(uuid,uuid,uuid) RENAME TO rollout_snapshot;
REVOKE ALL ON FUNCTION harniqo.rollout_snapshot(uuid,uuid,uuid) FROM PUBLIC,harniqo_control;
CREATE FUNCTION harniqo.rollout_status(proj uuid,dep uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb:=harniqo.rollout_snapshot(proj,dep,epoch); links jsonb;
BEGIN
  IF result#>>'{job,id}' IS NULL THEN RETURN result; END IF;
  SELECT jsonb_strip_nulls(jsonb_build_object('recovery_of',recovery_of,'resumed_from',resumed_from))
    INTO STRICT links FROM harniqo.deployment_rollouts WHERE id=(result#>>'{job,id}')::uuid;
  RETURN jsonb_set(result,'{job}',(result->'job')||links);
END $$;
REVOKE ALL ON FUNCTION harniqo.rollout_status(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.rollout_status(uuid,uuid,uuid) TO harniqo_control;

-- A lease taken before recovery may not install the superseded revision.
-- The preparation host must still be able to report failures and clean up.
ALTER FUNCTION harniqo.preparation_denial(harniqo.deployment_preparations) RENAME TO check_preparation_scope;
CREATE FUNCTION harniqo.preparation_denial(p harniqo.deployment_preparations) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.deployment_rollouts j
    WHERE (j.organization_id,j.project_id,j.deployment_id,j.source_id)=
      (p.organization_id,p.project_id,p.deployment_id,p.deployment_revision_id)
      AND j.recovery_of IS NOT NULL AND j.state IN ('draining','awaiting_data'))
    THEN 'configuration_changed' ELSE harniqo.check_preparation_scope(p) END
$$;
REVOKE ALL ON FUNCTION harniqo.preparation_denial(harniqo.deployment_preparations) FROM PUBLIC;

ALTER FUNCTION harniqo.change_rollout(uuid,uuid,text,jsonb,uuid) RENAME TO transition_rollout;
REVOKE ALL ON FUNCTION harniqo.transition_rollout(uuid,uuid,text,jsonb,uuid) FROM PUBLIC,harniqo_control;
CREATE FUNCTION harniqo.change_rollout(proj uuid,dep uuid,k text,cmd jsonb,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; actor uuid:=current_setting('app.principal_id')::uuid;
  old_job harniqo.deployment_rollouts; next_job harniqo.deployment_rollouts; prior harniqo.rollout_commands;
  h harniqo.deployment_configuration_state; src harniqo.deployment_configuration_revisions;
  result jsonb; stats jsonb; conflict constant jsonb:='{"error":"REVISION_CONFLICT"}';
BEGIN
  IF cmd->>'action' NOT IN ('recover','cancel') THEN
    RETURN harniqo.transition_rollout(proj,dep,k,cmd,epoch);
  END IF;
  IF k IS NULL OR k !~ '^[A-Za-z0-9._:-]{16,128}$' OR epoch IS NULL THEN RETURN '{"error":"VALIDATION_FAILED"}'; END IF;
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
    AND can_read AND can_manage_deployments FOR SHARE;
  IF NOT FOUND THEN RETURN '{"error":"FORBIDDEN"}'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('rollout',org,proj,actor,k)::text,0));
  SELECT * INTO prior FROM harniqo.rollout_commands WHERE
    (organization_id,project_id,principal_id,command_key)=(org,proj,actor,k);
  IF FOUND THEN
    IF prior.request<>jsonb_build_array(dep,cmd) THEN RETURN '{"error":"IDEMPOTENCY_CONFLICT"}'; END IF;
    RETURN prior.receipt;
  END IF;
  PERFORM FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=(org,proj,dep)
    AND mode='draining' FOR UPDATE;
  IF NOT FOUND THEN RETURN conflict; END IF;
  SELECT * INTO old_job FROM harniqo.deployment_rollouts WHERE
    (organization_id,project_id,deployment_id,id,state)=(org,proj,dep,(cmd->>'job_id')::uuid,cmd->>'expected_state')
    AND state NOT IN ('cancelled','completed') FOR UPDATE;
  IF NOT FOUND THEN RETURN conflict; END IF;
  SELECT * INTO STRICT h FROM harniqo.deployment_configuration_state WHERE
    (organization_id,project_id,deployment_id)=(org,proj,dep);

  IF cmd->>'action'='cancel' THEN
    -- A cancelled recovery returns to preparation, never to open admission.
    -- A fresh operation ID fences late commands issued before the recovery.
    result:=harniqo.transition_rollout(proj,dep,k,cmd,epoch);
    IF result?'error' OR old_job.recovery_of IS NULL THEN RETURN result; END IF;
    UPDATE harniqo.deployment_configuration_state SET revision=revision+1,draft_option_id=NULL
      WHERE (organization_id,project_id,deployment_id,revision,published_deployment_revision_id)=
        (org,proj,dep,old_job.draft_revision,old_job.source_id);
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='RECOVERY_DRAFT_CHANGED'; END IF;
    INSERT INTO harniqo.deployment_rollouts(organization_id,project_id,deployment_id,requested_by,platform_epoch,
      source_id,draft_revision,option_id,digest,rollback_id,target_id,requires_data_check,state,recovery_of,resumed_from)
      SELECT org,proj,dep,actor,platform_epoch,source_id,draft_revision,option_id,digest,rollback_id,target_id,
        requires_data_check,'preparing',recovery_of,id
      FROM harniqo.deployment_rollouts WHERE (organization_id,project_id,deployment_id,id,target_id,state)=
        (org,proj,dep,old_job.recovery_of,old_job.source_id,'cancelled');
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='RECOVERY_PARENT_CHANGED'; END IF;
    RETURN result;
  END IF;

  IF old_job.state<>'preparing' OR h.published_deployment_revision_id IS DISTINCT FROM old_job.target_id
    OR old_job.source_id IS DISTINCT FROM (cmd->>'source_revision_id')::uuid
    OR old_job.target_id IS DISTINCT FROM (cmd->>'target_revision_id')::uuid
    OR old_job.platform_epoch<>epoch THEN RETURN conflict; END IF;
  stats:=harniqo.rollout_status(proj,dep,epoch)->'job';
  IF (stats->>'members')::int<=(stats->>'ready_members')::int THEN RETURN conflict; END IF;
  stats:=harniqo.deployment_lifecycle(proj,dep,epoch);
  IF (stats->>'active_runs')::int IS DISTINCT FROM 0 OR (stats->>'unreleased_attempts')::int IS DISTINCT FROM 0
    THEN RETURN '{"error":"DEPLOYMENT_DRAINING"}'; END IF;
  SELECT r.* INTO src FROM harniqo.deployment_configuration_revisions r
    JOIN harniqo.deployment_configuration_options o USING(organization_id,project_id,deployment_id,option_id)
    WHERE (r.organization_id,r.project_id,r.deployment_id,r.deployment_revision_id)=(org,proj,dep,old_job.source_id)
      AND o.enabled AND r.configuration_sha256=harniqo.configuration_digest(o)
      AND r.snapshot=harniqo.configuration_option_snapshot(o) FOR SHARE OF o;
  IF NOT FOUND THEN RETURN '{"error":"CONFIGURATION_UNAVAILABLE"}'; END IF;
  -- Failure in the draft or new job must also undo supersession.
  UPDATE harniqo.deployment_rollouts SET state='cancelled',changed_at=clock_timestamp() WHERE id=old_job.id;
  result:=harniqo.change_deployment_configuration(proj,dep,gen_random_uuid()::text,'draft',h.revision,src.option_id);
  IF result?'error' THEN RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='CONFIGURATION_UNAVAILABLE'; END IF;
  INSERT INTO harniqo.deployment_rollouts(organization_id,project_id,deployment_id,requested_by,platform_epoch,
    source_id,draft_revision,option_id,digest,rollback_id,requires_data_check,state,recovery_of)
    VALUES(org,proj,dep,actor,epoch,old_job.target_id,h.revision+1,src.option_id,src.configuration_sha256,
      src.deployment_revision_id,old_job.requires_data_check,'draining',old_job.id)
    RETURNING * INTO next_job;
  result:=harniqo.rollout_status(proj,dep,epoch);
  INSERT INTO harniqo.rollout_commands(organization_id,project_id,principal_id,command_key,job_id,request,receipt)
    VALUES(org,proj,actor,k,next_job.id,jsonb_build_array(dep,cmd),result);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION harniqo.change_rollout(uuid,uuid,text,jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.change_rollout(uuid,uuid,text,jsonb,uuid) TO harniqo_control;
