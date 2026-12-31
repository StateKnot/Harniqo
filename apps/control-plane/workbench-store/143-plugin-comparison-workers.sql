-- Separate from legacy_runtime_links: a one-use plugin slot never grants
-- provisioning, routing or lifecycle authority over its external deployment.
CREATE TABLE harniqo.plugin_comparison_slots (
  session_id uuid PRIMARY KEY REFERENCES harniqo.comparison_workspaces(session_id) DEFERRABLE INITIALLY DEFERRED,
  root_id uuid NOT NULL REFERENCES harniqo.external_deployments(session_id),
  workspace_id uuid NOT NULL UNIQUE,
  release_id uuid NOT NULL REFERENCES harniqo.runtime_releases(id),
  root_origin_sha256 text NOT NULL CHECK(root_origin_sha256 ~ '^[0-9a-f]{64}$'),
  origin_sha256 text NOT NULL CHECK(origin_sha256 ~ '^[0-9a-f]{64}$'),
  manifest_sha256 text NOT NULL CHECK(manifest_sha256 ~ '^[0-9a-f]{64}$'),
  CHECK(root_id<>session_id AND root_origin_sha256<>origin_sha256)
);
CREATE INDEX plugin_slot_root ON harniqo.plugin_comparison_slots(root_id);
REVOKE ALL ON harniqo.plugin_comparison_slots FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_provisioner;

-- Only the operator can enroll a slot. Check the immutable deployment and the
-- effective comparison profile again, even on replay. A new Trial needs a new
-- session, workspace, service identity and instance, including after failure.
CREATE FUNCTION harniqo.add_plugin_worker(root uuid,release uuid,profile jsonb,p jsonb,proof jsonb) RETURNS uuid
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; b harniqo.hermes_execution_bindings;
  sid uuid:=(p->>'sessionId')::uuid; wid uuid:=(p->>'workspaceId')::uuid;
  instance uuid:=(p->>'runtimeInstanceId')::uuid; snapshot uuid:=(p->>'inputSnapshotId')::uuid;
  endpoint text:=proof->>'origin'; base text:=proof->>'rootOrigin'; digest text:=proof->>'manifest';
BEGIN
  IF endpoint IS NULL OR base IS NULL OR digest IS NULL OR endpoint=base
    OR profile->>'memory_policy' IS DISTINCT FROM 'disabled'
    OR profile->'tool_policy' IS DISTINCT FROM '{"read_inputs":false,"write_output":"disabled","clarify":false}'::jsonb
    OR p ?| ARRAY['outputApproval','opencodeSessionId','octopThreadId']
    THEN RAISE EXCEPTION 'PLUGIN_ISOLATION_REQUIRED'; END IF;
  SELECT r.* INTO t FROM harniqo.run_targets r
    JOIN harniqo.external_deployments x USING(organization_id,project_id,deployment_id,session_id,deployment_revision_id)
    JOIN harniqo.comparison_profiles f USING(session_id,configuration_revision_id,release_id)
    JOIN harniqo.runtime_releases c ON c.id=x.release_id
    WHERE r.session_id=root AND r.enabled AND NOT r.is_branch AND c.id=release AND f.profile=$3
      AND NOT r.output_approval AND NOT r.accepts_files AND r.harness LIKE 'plugin-%'
      AND c.retired_at IS NULL AND c.manifest->>'harness'=r.harness
      AND harniqo.missing_features(c.manifest,ARRAY['new_session'],false)='{}'
      AND (r.organization_id,r.project_id,r.principal_id,r.deployment_id,r.deployment_revision_id,
        r.configuration_revision_id,r.execution_target_id,r.budget_policy_id,r.harness)=
        ((p->>'organizationId')::uuid,(p->>'projectId')::uuid,(p->>'principalId')::uuid,(p->>'deploymentId')::uuid,
        (p->>'deploymentRevisionId')::uuid,(p->>'configurationRevisionId')::uuid,(p->>'executionTargetId')::uuid,
        (p->>'budgetPolicyId')::uuid,p->>'harness')
    FOR UPDATE OF r FOR SHARE OF x,c,f;
  IF NOT FOUND THEN RAISE EXCEPTION 'COMPARISON_SOURCE_MISMATCH'; END IF;
  SELECT * INTO b FROM harniqo.hermes_execution_bindings WHERE
    (organization_id,project_id,principal_id,execution_target_id,deployment_revision_id,workspace_id,harness_release_id,platform_epoch)=
    (t.organization_id,t.project_id,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id,
      (p->>'harnessReleaseId')::uuid,(p->>'platformEpoch')::uuid) AND enabled FOR SHARE;
  IF NOT FOUND OR b.runtime_instance_id IS DISTINCT FROM (proof->>'rootInstance')::uuid
     OR t.workspace_id IS DISTINCT FROM (proof->>'rootWorkspace')::uuid
    THEN RAISE EXCEPTION 'COMPARISON_BINDING_MISMATCH'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(wid::text,79));
  IF EXISTS(SELECT FROM harniqo.plugin_comparison_slots s
    JOIN harniqo.run_targets r USING(session_id,workspace_id)
    JOIN harniqo.hermes_execution_bindings h USING(organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id)
    WHERE (s.session_id,s.root_id,s.workspace_id,s.release_id,h.runtime_instance_id,r.input_snapshot_id)=(sid,root,wid,release,instance,snapshot)
      AND (s.root_origin_sha256,s.origin_sha256,s.manifest_sha256)=(base,endpoint,digest)) THEN RETURN sid; END IF;
  -- Serialize service allocation across roots without storing credentials or URLs.
  LOCK TABLE harniqo.plugin_comparison_slots IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS(SELECT FROM harniqo.plugin_comparison_slots s JOIN harniqo.hermes_execution_bindings h USING(workspace_id)
      WHERE (s.root_id=root AND (s.root_origin_sha256<>base OR s.manifest_sha256<>digest))
        OR s.root_origin_sha256=endpoint
        OR (s.root_id<>root AND s.root_origin_sha256=base)
        OR (h.enabled AND s.origin_sha256 IN (base,endpoint)))
    OR EXISTS(SELECT FROM harniqo.run_targets WHERE workspace_id=wid OR session_id=sid OR input_snapshot_id=snapshot)
    OR EXISTS(SELECT FROM harniqo.input_snapshots WHERE id=snapshot)
    OR EXISTS(SELECT FROM harniqo.hermes_execution_bindings WHERE workspace_id=wid OR runtime_instance_id=instance)
    THEN RAISE EXCEPTION 'COMPARISON_SLOT_CONFLICT'; END IF;
  INSERT INTO harniqo.plugin_comparison_slots VALUES(sid,root,wid,release,base,endpoint,digest);
  INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,
    deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,
    harness,is_branch)
    VALUES(t.organization_id,t.project_id,t.principal_id,sid,wid,t.deployment_id,t.deployment_name,t.deployment_revision_id,
      t.configuration_revision_id,snapshot,t.budget_policy_id,t.execution_target_id,t.harness,true);
  INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,workspace_id,execution_target_id,
    deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,enabled)
    VALUES(t.organization_id,t.project_id,t.principal_id,wid,t.execution_target_id,t.deployment_revision_id,
      instance,b.harness_release_id,b.platform_epoch,1,true);
  INSERT INTO harniqo.comparison_workspaces(session_id,root_id,workspace_id,release_id) VALUES(sid,root,wid,release);
  RETURN sid;
END $$;
REVOKE ALL ON FUNCTION harniqo.add_plugin_worker(uuid,uuid,jsonb,jsonb,jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION harniqo.prevent_external_management() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid; proj uuid; dep uuid;
BEGIN
  IF TG_TABLE_NAME='run_targets' AND TG_OP='UPDATE' THEN
    IF (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.session_id,NEW.workspace_id,NEW.deployment_id,
        NEW.deployment_revision_id,NEW.configuration_revision_id,NEW.execution_target_id) IS DISTINCT FROM
       (OLD.organization_id,OLD.project_id,OLD.principal_id,OLD.session_id,OLD.workspace_id,OLD.deployment_id,
        OLD.deployment_revision_id,OLD.configuration_revision_id,OLD.execution_target_id)
       AND (EXISTS(SELECT FROM harniqo.external_deployments WHERE session_id=OLD.session_id)
         OR EXISTS(SELECT FROM harniqo.plugin_comparison_slots WHERE session_id=OLD.session_id))
      THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='EXTERNAL_CONNECTION_PINNED'; END IF;
  END IF;
  IF TG_TABLE_NAME IN ('legacy_runtime_links','runner_routes') THEN
    SELECT organization_id,project_id,deployment_id INTO org,proj,dep FROM harniqo.run_targets WHERE session_id=NEW.session_id;
  ELSE org:=NEW.organization_id; proj:=NEW.project_id; dep:=NEW.deployment_id; END IF;
  PERFORM FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=(org,proj,dep) FOR SHARE;
  IF TG_TABLE_NAME='run_targets' THEN
    IF TG_OP='INSERT' AND NEW.is_branch AND NOT NEW.output_approval AND NOT NEW.accepts_files AND EXISTS(
      SELECT FROM harniqo.plugin_comparison_slots s
        JOIN harniqo.run_targets r ON r.session_id=s.root_id
        WHERE s.session_id=NEW.session_id AND s.workspace_id=NEW.workspace_id
          AND (r.organization_id,r.project_id,r.principal_id,r.deployment_id,r.deployment_revision_id,
            r.configuration_revision_id,r.execution_target_id,r.budget_policy_id,r.harness)=
            (org,proj,NEW.principal_id,dep,NEW.deployment_revision_id,NEW.configuration_revision_id,
             NEW.execution_target_id,NEW.budget_policy_id,NEW.harness)) THEN RETURN NEW; END IF;
    IF EXISTS(SELECT FROM harniqo.external_deployments WHERE (organization_id,project_id,deployment_id)=(org,proj,dep)
      AND (session_id,deployment_revision_id)=(NEW.session_id,NEW.deployment_revision_id)) THEN RETURN NEW; END IF;
  END IF;
  IF EXISTS(SELECT FROM harniqo.external_deployments WHERE (organization_id,project_id,deployment_id)=(org,proj,dep))
    THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='EXTERNAL_CONNECTION_ONLY'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION harniqo.session_capabilities(pid uuid,sid uuid,requested text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; x harniqo.external_deployments; doc jsonb; required text[]; disabled text[];
BEGIN
  SELECT * INTO x FROM harniqo.external_deployments WHERE session_id=coalesce(
    (SELECT s.root_id FROM harniqo.plugin_comparison_slots s WHERE s.session_id=sid),sid);
  IF NOT FOUND THEN RETURN harniqo.managed_session_capabilities(pid,sid,requested); END IF;
  SELECT rt.* INTO t FROM harniqo.run_targets rt JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE rt.organization_id=current_setting('app.organization_id')::uuid AND rt.principal_id=current_setting('app.principal_id')::uuid
      AND rt.project_id=pid AND rt.session_id=sid AND rt.deployment_id=x.deployment_id
      AND rt.deployment_revision_id=x.deployment_revision_id AND m.can_read;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT a.required_features INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(t.organization_id,pid,t.deployment_id) FOR SHARE;
  IF t.output_approval THEN required:=required||ARRAY['tool_approval']; END IF;
  IF t.output_approval AND t.harness='octop' THEN required:=required||ARRAY['files']; END IF;
  required:=ARRAY(SELECT DISTINCT f FROM unnest(required||requested||ARRAY['new_session']) f ORDER BY f);
  disabled:=ARRAY['workspace_memory','mcp_tools'];
  IF t.harness IN ('openclaw','opencode','octop') AND NOT t.output_approval THEN
    disabled:=disabled||ARRAY['tool_approval'];
  END IF;
  SELECT c.manifest INTO doc FROM harniqo.runtime_releases c JOIN harniqo.hermes_execution_bindings b
    ON c.manifest->>'harness_release_id'=b.harness_release_id::text
    WHERE c.id=x.release_id AND c.retired_at IS NULL AND c.manifest->>'harness'=t.harness
      AND (b.organization_id,b.project_id,b.principal_id,b.execution_target_id,b.deployment_revision_id,b.workspace_id)=
      (t.organization_id,pid,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id) FOR SHARE OF c;
  RETURN jsonb_build_object('deployment_revision_id',t.deployment_revision_id,'release',doc,'disabled_by_policy',disabled,
    'required_capabilities',required,'missing',ARRAY(SELECT DISTINCT f FROM unnest(
      harniqo.missing_features(doc,required,t.accepts_files)||disabled) f WHERE f=ANY(required) ORDER BY f));
END $$;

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
      ORDER BY w.session_id LIMIT 1 FOR UPDATE OF w SKIP LOCKED;
    IF NOT FOUND THEN RETURN '{"error":"ISOLATED_WORKSPACE_UNAVAILABLE"}'; END IF;
    UPDATE harniqo.comparison_workspaces SET comparison_id=cid,experiment_id=eid,trial_ordinal=n WHERE session_id=sid;
  END IF;
  RETURN jsonb_build_object('session_id',sid);
END $$;
