-- A comparison owns a separate execution target per candidate, never its
-- author's interactive session. Dedicated slots are single-use even on error.
CREATE TABLE harniqo.comparison_workspaces (
  session_id uuid PRIMARY KEY REFERENCES harniqo.run_targets(session_id),
  root_id uuid NOT NULL REFERENCES harniqo.run_targets(session_id),
  workspace_id uuid NOT NULL UNIQUE,
  release_id uuid NOT NULL REFERENCES harniqo.runtime_releases(id),
  comparison_id uuid REFERENCES harniqo.comparisons(id),
  CHECK (root_id<>session_id), UNIQUE(comparison_id,root_id)
);
CREATE INDEX free_comparison_workspace ON harniqo.comparison_workspaces(root_id,release_id)
  WHERE comparison_id IS NULL;
REVOKE ALL ON harniqo.comparison_workspaces FROM PUBLIC;

-- Only the migrator can register a newly provisioned, independent native service.
CREATE FUNCTION harniqo.add_comparison_worker(root uuid,release uuid,profile jsonb,p jsonb) RETURNS uuid
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; b harniqo.hermes_execution_bindings;
  sid uuid:=(p->>'sessionId')::uuid; wid uuid:=(p->>'workspaceId')::uuid;
  instance uuid:=(p->>'runtimeInstanceId')::uuid; snapshot uuid:=(p->>'inputSnapshotId')::uuid;
BEGIN
  SELECT r.* INTO t FROM harniqo.run_targets r
    JOIN harniqo.legacy_runtime_links l USING(session_id,deployment_revision_id)
    JOIN harniqo.comparison_profiles f USING(session_id,configuration_revision_id,release_id)
    JOIN harniqo.runtime_releases c ON c.id=l.release_id
    WHERE r.session_id=root AND r.enabled AND NOT r.is_branch AND c.id=release AND f.profile=$3
      AND c.retired_at IS NULL AND c.manifest->>'profile'='dedicated' AND c.manifest->>'integration_mode'='managed_native'
      AND (r.organization_id,r.project_id,r.principal_id,r.deployment_id,r.deployment_revision_id,
        r.configuration_revision_id,r.execution_target_id,r.budget_policy_id,r.harness,r.output_approval)=
        ((p->>'organizationId')::uuid,(p->>'projectId')::uuid,(p->>'principalId')::uuid,(p->>'deploymentId')::uuid,
        (p->>'deploymentRevisionId')::uuid,(p->>'configurationRevisionId')::uuid,(p->>'executionTargetId')::uuid,
        (p->>'budgetPolicyId')::uuid,coalesce(p->>'harness','hermes'),coalesce((p->>'outputApproval')::boolean,false))
    FOR SHARE OF r,l,c;
  IF NOT FOUND THEN RAISE EXCEPTION 'COMPARISON_SOURCE_MISMATCH'; END IF;
  SELECT * INTO b FROM harniqo.hermes_execution_bindings WHERE
    (organization_id,project_id,principal_id,execution_target_id,deployment_revision_id,workspace_id,harness_release_id,platform_epoch)=
    (t.organization_id,t.project_id,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id,
      (p->>'harnessReleaseId')::uuid,(p->>'platformEpoch')::uuid) AND enabled FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'COMPARISON_BINDING_MISMATCH'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(wid::text,79));
  IF EXISTS(SELECT FROM harniqo.comparison_workspaces w JOIN harniqo.run_targets r USING(session_id,workspace_id)
    JOIN harniqo.hermes_execution_bindings h USING(organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id)
    WHERE (w.session_id,w.root_id,w.workspace_id,w.release_id,h.runtime_instance_id,r.input_snapshot_id)=(sid,root,wid,release,instance,snapshot)
      AND r.opencode_session_id IS NOT DISTINCT FROM p->>'opencodeSessionId'
      AND r.octop_thread_id IS NOT DISTINCT FROM p->>'octopThreadId') THEN RETURN sid; END IF;
  IF EXISTS(SELECT FROM harniqo.run_targets WHERE workspace_id=wid OR session_id=sid OR input_snapshot_id=snapshot)
    OR EXISTS(SELECT FROM harniqo.input_snapshots WHERE id=snapshot)
    OR EXISTS(SELECT FROM harniqo.hermes_execution_bindings WHERE workspace_id=wid OR runtime_instance_id=instance)
    THEN RAISE EXCEPTION 'COMPARISON_SLOT_CONFLICT'; END IF;
  INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,
    deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,
    harness,output_approval,opencode_session_id,octop_thread_id,is_branch)
    VALUES(t.organization_id,t.project_id,t.principal_id,sid,wid,t.deployment_id,t.deployment_name,t.deployment_revision_id,
      t.configuration_revision_id,snapshot,t.budget_policy_id,t.execution_target_id,t.harness,t.output_approval,
      p->>'opencodeSessionId',p->>'octopThreadId',true);
  INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,workspace_id,execution_target_id,
    deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,enabled)
    VALUES(t.organization_id,t.project_id,t.principal_id,wid,t.execution_target_id,t.deployment_revision_id,
      instance,b.harness_release_id,b.platform_epoch,1,true);
  INSERT INTO harniqo.legacy_runtime_links VALUES(sid,t.deployment_revision_id,release);
  INSERT INTO harniqo.comparison_workspaces(session_id,root_id,workspace_id,release_id) VALUES(sid,root,wid,release);
  RETURN sid;
END $$;
REVOKE ALL ON FUNCTION harniqo.add_comparison_worker(uuid,uuid,jsonb,jsonb) FROM PUBLIC;

CREATE FUNCTION harniqo.claim_comparison_workspace(pid uuid,cid uuid,root uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; actor uuid:=current_setting('app.principal_id')::uuid;
  t harniqo.run_targets; p harniqo.deployment_preparations; candidate jsonb; current_source jsonb;
  sid uuid; release uuid;
BEGIN
  SELECT c INTO candidate FROM harniqo.comparisons x
    JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    CROSS JOIN LATERAL jsonb_array_elements(x.plan->'candidates') c
    WHERE (x.organization_id,x.project_id,x.principal_id,x.id)=(org,pid,actor,cid)
      AND m.can_read AND m.can_submit AND x.plan->>'platform_epoch'=epoch::text AND c->>'session_id'=root::text
    FOR UPDATE OF x;
  IF NOT FOUND THEN RETURN '{"error":"NOT_FOUND"}'; END IF;
  SELECT session_id INTO sid FROM harniqo.comparison_workspaces WHERE comparison_id=cid AND root_id=root;
  IF FOUND THEN RETURN jsonb_build_object('session_id',sid); END IF;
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
        (candidate->>'harness_release_id')::uuid,epoch,1,true,candidate->>'configuration_sha256');
    INSERT INTO harniqo.comparison_workspaces VALUES(sid,root,p.workspace_id,release,cid);
  ELSE
    SELECT w.session_id INTO sid FROM harniqo.comparison_workspaces w
      JOIN harniqo.run_targets r USING(session_id,workspace_id)
      JOIN harniqo.legacy_runtime_links l USING(session_id,release_id,deployment_revision_id)
      JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,execution_target_id,deployment_revision_id,workspace_id)
      WHERE w.root_id=root AND w.release_id=release AND w.comparison_id IS NULL AND r.enabled AND b.enabled
        AND b.platform_epoch=epoch AND b.ready_until>statement_timestamp()
        AND NOT EXISTS(SELECT FROM harniqo.runs q WHERE q.session_id=w.session_id)
      ORDER BY w.session_id LIMIT 1 FOR UPDATE OF w SKIP LOCKED;
    IF NOT FOUND THEN RETURN '{"error":"ISOLATED_WORKSPACE_UNAVAILABLE"}'; END IF;
    UPDATE harniqo.comparison_workspaces SET comparison_id=cid WHERE session_id=sid;
  END IF;
  RETURN jsonb_build_object('session_id',sid);
END $$;
REVOKE ALL ON FUNCTION harniqo.claim_comparison_workspace(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.claim_comparison_workspace(uuid,uuid,uuid,uuid) TO harniqo_control;

CREATE FUNCTION harniqo.guard_comparison_workspace() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE cid uuid; frozen jsonb;
BEGIN
  SELECT comparison_id INTO cid FROM harniqo.comparison_workspaces WHERE session_id=NEW.session_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF cid IS NULL OR cid IS DISTINCT FROM nullif(current_setting('app.comparison_id',true),'')::uuid
    THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='COMPARISON_ONLY'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.session_id::text,1));
  SELECT plan->'draft' INTO frozen FROM harniqo.comparisons WHERE id=cid AND
    (organization_id,project_id,principal_id)=(NEW.organization_id,NEW.project_id,NEW.principal_id);
  IF frozen IS NULL OR NEW.prompt IS DISTINCT FROM frozen->>'prompt'
    OR ((frozen->>'input_snapshot_id') IS NOT NULL AND NEW.input_snapshot_id<>(frozen->>'input_snapshot_id')::uuid)
    OR ((frozen->>'input_snapshot_id') IS NULL AND EXISTS(SELECT FROM harniqo.input_snapshot_files WHERE snapshot_id=NEW.input_snapshot_id))
    OR EXISTS(SELECT FROM harniqo.runs WHERE session_id=NEW.session_id)
    THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='COMPARISON_INPUT_MISMATCH'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.guard_comparison_workspace() FROM PUBLIC;
CREATE TRIGGER comparison_only BEFORE INSERT ON harniqo.runs FOR EACH ROW EXECUTE FUNCTION harniqo.guard_comparison_workspace();
