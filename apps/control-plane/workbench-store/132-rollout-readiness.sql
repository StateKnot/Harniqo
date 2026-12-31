-- A healthy instance can outlive the catalog entry or tools it was prepared
-- with. Recheck the pinned dependencies without taking locks on status reads.
CREATE FUNCTION harniqo.rollout_release(j harniqo.deployment_rollouts) RETURNS uuid
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT c.id FROM harniqo.deployment_configuration_revisions r
    JOIN harniqo.deployment_configuration_options o USING(organization_id,project_id,deployment_id,option_id)
    JOIN harniqo.deployment_admissions a USING(organization_id,project_id,deployment_id)
    JOIN harniqo.runtime_releases c ON c.retired_at IS NULL
      AND c.manifest->>'integration_mode'='managed_native' AND c.manifest->>'harness'='hermes'
      AND (c.manifest->>'harness_release_id',c.manifest->>'adapter_release_id',c.manifest->>'image_digest')=
          (r.snapshot->>'harness_release_id',r.snapshot->>'adapter_release_id',r.snapshot->>'image_digest')
      AND c.manifest->>'profile'=CASE WHEN EXISTS(SELECT FROM harniqo.vm_preparation_hosts h
        WHERE (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)=
          (j.organization_id,j.project_id,(r.snapshot->>'execution_target_id')::uuid,j.platform_epoch))
        THEN 'workspace_vm' ELSE 'dedicated' END
    WHERE (r.organization_id,r.project_id,r.deployment_id,r.deployment_revision_id,r.option_id,r.configuration_sha256)=
      (j.organization_id,j.project_id,j.deployment_id,j.target_id,j.option_id,j.digest) AND o.enabled
      AND (NOT j.requires_data_check OR EXISTS(SELECT FROM harniqo.rollout_data_checks d
        WHERE d.job_id=j.id AND d.subject#>>'{releases,target,id}'=c.id::text))
      AND harniqo.missing_features(c.manifest,a.required_features||ARRAY['new_session']
        ||CASE WHEN r.snapshot->>'memory_policy'='workspace' THEN ARRAY['workspace_memory'] ELSE '{}' END
        ||CASE WHEN r.snapshot ? 'mcp' THEN ARRAY['mcp_tools'] ELSE '{}' END
        ||ARRAY(SELECT f FROM unnest(ARRAY['files','tool_approval','clarification']) f
          WHERE r.snapshot ? 'tool_policy' AND f<>ALL(harniqo.disabled_tools(r.snapshot->'tool_policy'))),true)='{}'
      AND NOT EXISTS(SELECT FROM jsonb_array_elements(r.snapshot->'mcp') pin WHERE NOT EXISTS(
        SELECT FROM harniqo.mcp_installations i WHERE i.revoked_at IS NULL AND
          (i.organization_id,i.project_id,i.installation_id,i.manifest_sha256)=
          (j.organization_id,j.project_id,(pin->>'installation_id')::uuid,pin->>'manifest_sha256')))
$$;
REVOKE ALL ON FUNCTION harniqo.rollout_release(harniqo.deployment_rollouts) FROM PUBLIC;

-- Share the same preparation gate between lifecycle, rollout and binding
-- status. Leave existing runs and deployments outside the handoff untouched.
ALTER FUNCTION harniqo.ready_configuration_targets(uuid,uuid,uuid,uuid,uuid,text,uuid) RENAME TO bound_configuration_targets;
CREATE FUNCTION harniqo.ready_configuration_targets(org uuid,proj uuid,dep uuid,drev uuid,crev uuid,digest text,expected_epoch uuid DEFAULT NULL)
RETURNS SETOF harniqo.run_targets LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT t.* FROM harniqo.bound_configuration_targets(org,proj,dep,drev,crev,digest,expected_epoch) t
    WHERE NOT EXISTS(SELECT FROM harniqo.deployment_rollouts j
      WHERE (j.organization_id,j.project_id,j.deployment_id,j.target_id)=(org,proj,dep,drev)
        AND j.state='preparing' AND harniqo.rollout_release(j) IS NULL)
$$;
REVOKE ALL ON FUNCTION harniqo.ready_configuration_targets(uuid,uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC;

-- Close the race between reading member counts and committing completion.
CREATE FUNCTION harniqo.lock_rollout_dependencies() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE spec jsonb;
BEGIN
  SELECT r.snapshot INTO spec FROM harniqo.deployment_configuration_revisions r
    JOIN harniqo.deployment_configuration_options o USING(organization_id,project_id,deployment_id,option_id)
    JOIN harniqo.runtime_releases c ON c.id=harniqo.rollout_release(OLD)
    WHERE r.deployment_revision_id=OLD.target_id AND o.enabled AND c.retired_at IS NULL FOR SHARE OF c,o;
  IF NOT FOUND OR NOT harniqo.active_mcp_pins(OLD.organization_id,OLD.project_id,spec->'mcp',spec->'skills') THEN
    RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='ROLLOUT_CONFLICT';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.lock_rollout_dependencies() FROM PUBLIC;
CREATE TRIGGER require_rollout_dependencies BEFORE UPDATE OF state ON harniqo.deployment_rollouts
  FOR EACH ROW WHEN (OLD.state='preparing' AND NEW.state='completed')
  EXECUTE FUNCTION harniqo.lock_rollout_dependencies();

-- Report a blocked dependency even if there are no members to count.
CREATE OR REPLACE FUNCTION harniqo.rollout_status(proj uuid,dep uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb:=harniqo.rollout_snapshot(proj,dep,epoch); links jsonb; job uuid:=(result#>>'{job,id}')::uuid;
BEGIN
  IF job IS NULL THEN RETURN result; END IF;
  IF result#>>'{job,state}'='awaiting_data' AND result#>>'{job,data_checked}'='true'
    AND NOT EXISTS(SELECT FROM harniqo.rollout_data_checks d
      WHERE d.job_id=job AND d.subject=harniqo.rollout_data_subject(job)) THEN
    result:=jsonb_set(result,'{job,data_checked}','false');
  END IF;
  IF result#>>'{job,state}'='preparing' AND EXISTS(SELECT FROM harniqo.deployment_rollouts j
      WHERE j.id=job AND harniqo.rollout_release(j) IS NULL) THEN
    result:=jsonb_set(result,'{job,dependency_blocked}','true');
  END IF;
  SELECT jsonb_strip_nulls(jsonb_build_object('recovery_of',recovery_of,'resumed_from',resumed_from))
    INTO STRICT links FROM harniqo.deployment_rollouts WHERE id=job;
  RETURN jsonb_set(result,'{job}',(result->'job')||links);
END $$;

-- Preserve the original recovery checks, including the exact source and
-- target revisions. An invalid dependency also permits recovery at 0/0.
CREATE OR REPLACE FUNCTION harniqo.change_rollout(proj uuid,dep uuid,k text,cmd jsonb,epoch uuid) RETURNS jsonb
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
  IF NOT (stats ? 'dependency_blocked') AND (stats->>'members')::int<=(stats->>'ready_members')::int THEN RETURN conflict; END IF;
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
