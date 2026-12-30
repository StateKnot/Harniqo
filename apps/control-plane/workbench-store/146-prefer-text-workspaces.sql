CREATE OR REPLACE FUNCTION harniqo.allocate_execution_workspace(pid uuid,cid uuid,root uuid,epoch uuid,eid uuid,n integer,candidate jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; actor uuid:=current_setting('app.principal_id')::uuid;
  t harniqo.run_targets; p harniqo.deployment_preparations; current_source jsonb;
  sid uuid; release uuid; needs_files boolean; task jsonb;
BEGIN
  current_source:=harniqo.comparison_source(pid,root,epoch);
  IF current_source->'candidate' IS DISTINCT FROM candidate THEN RETURN '{"error":"REVISION_CONFLICT"}'; END IF;
  release:=(candidate->>'release_id')::uuid;
  SELECT * INTO STRICT t FROM harniqo.run_targets WHERE session_id=root;
  IF harniqo.handoff_mode(root,epoch)='managed' THEN
    sid:=gen_random_uuid();
    INSERT INTO harniqo.deployment_preparations(organization_id,project_id,deployment_id,deployment_revision_id,
      principal_id,requested_by,execution_target_id,platform_epoch,source_session_id,session_id,is_branch)
      VALUES(org,pid,t.deployment_id,t.deployment_revision_id,actor,actor,t.execution_target_id,epoch,sid,sid,true)
      RETURNING * INTO p;
    INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,deployment_name,
      deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,is_branch)
      VALUES(org,pid,actor,sid,p.workspace_id,t.deployment_id,t.deployment_name,t.deployment_revision_id,
        t.configuration_revision_id,p.input_snapshot_id,t.budget_policy_id,t.execution_target_id,true);
    INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,workspace_id,execution_target_id,
      deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,expected_configuration_sha256,enabled)
      VALUES(org,pid,actor,p.workspace_id,t.execution_target_id,t.deployment_revision_id,p.runtime_instance_id,
        (candidate->>'harness_release_id')::uuid,epoch,1,candidate->>'configuration_sha256',true);
    INSERT INTO harniqo.comparison_workspaces VALUES(sid,root,p.workspace_id,release,cid,eid,n);
  ELSE
    IF cid IS NOT NULL THEN
      SELECT jsonb_array_length(x.plan->'files')>0 INTO STRICT needs_files
        FROM harniqo.comparisons x WHERE x.id=cid;
    ELSE
      SELECT e.manifest->'tasks'->(trial.task-1) INTO STRICT task
        FROM harniqo.trials trial JOIN harniqo.experiment_manifests e ON e.id=trial.experiment_id
        WHERE trial.experiment_id=eid AND trial.ordinal=n;
      needs_files:=(task->>'files')::integer>0 OR task->>'verifier' IN ('artifact_sha256','file','code');
    END IF;
    needs_files:=needs_files OR (candidate->'required_capabilities' ? 'files');
    SELECT w.session_id INTO sid FROM harniqo.comparison_workspaces w
      JOIN harniqo.run_targets r USING(session_id,workspace_id)
      LEFT JOIN harniqo.legacy_runtime_links l USING(session_id,release_id,deployment_revision_id)
      LEFT JOIN harniqo.plugin_comparison_slots s USING(session_id,workspace_id,root_id,release_id)
      JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,execution_target_id,deployment_revision_id,workspace_id)
      WHERE w.root_id=root AND w.release_id=release AND w.comparison_id IS NULL AND w.experiment_id IS NULL AND r.enabled AND b.enabled
        AND b.platform_epoch=epoch AND b.ready_until>statement_timestamp()
        AND (NOT needs_files OR r.accepts_files)
        AND (l.session_id IS NOT NULL OR (s.session_id IS NOT NULL AND NOT needs_files
          AND r.harness=t.harness AND r.is_branch AND candidate->>'integration_mode'='external_native'
          AND candidate->>'stage'='preview'))
        AND NOT EXISTS(SELECT FROM harniqo.runs q WHERE q.session_id=w.session_id)
      -- Preserve the one-use file-capable pool for work that cannot run elsewhere.
      ORDER BY r.accepts_files, w.session_id LIMIT 1 FOR UPDATE OF w SKIP LOCKED;
    IF NOT FOUND THEN RETURN '{"error":"ISOLATED_WORKSPACE_UNAVAILABLE"}'; END IF;
    UPDATE harniqo.comparison_workspaces SET comparison_id=cid,experiment_id=eid,trial_ordinal=n WHERE session_id=sid;
  END IF;
  RETURN jsonb_build_object('session_id',sid);
END $$;
