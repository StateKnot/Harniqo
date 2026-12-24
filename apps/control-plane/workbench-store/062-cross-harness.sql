-- A managed target provisions a child. A dedicated target can receive
-- exactly one cross-Harness handoff on its unused, independently bound session.
CREATE FUNCTION harniqo.handoff_mode(sid uuid, epoch uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE
    WHEN EXISTS(SELECT FROM harniqo.deployment_preparations g WHERE g.session_id=t.session_id
      AND g.state='ready' AND g.platform_epoch=epoch AND NOT g.is_branch) THEN 'managed'
    WHEN NOT EXISTS(SELECT FROM harniqo.legacy_runtime_links l WHERE l.session_id=t.session_id
      AND l.deployment_revision_id=t.deployment_revision_id) THEN 'unavailable'
    WHEN EXISTS(SELECT FROM harniqo.runs r WHERE r.session_id=t.session_id) THEN 'unavailable'
    WHEN EXISTS(SELECT FROM harniqo.session_branches b WHERE b.session_id=t.session_id) THEN 'reserved'
    WHEN EXISTS(SELECT FROM harniqo.run_targets other WHERE other.workspace_id=t.workspace_id
      AND other.session_id<>t.session_id) THEN 'unavailable'
    ELSE 'fresh' END
  FROM harniqo.run_targets t JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
  WHERE t.session_id=sid AND NOT t.is_branch AND t.enabled AND m.can_read
    AND t.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
    AND t.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
$$;
REVOKE ALL ON FUNCTION harniqo.handoff_mode(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.handoff_mode(uuid,uuid) TO harniqo_control;

CREATE OR REPLACE FUNCTION harniqo.create_session_branch(proj uuid,root uuid,epoch uuid,k text,request jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  t harniqo.run_targets; p harniqo.deployment_preparations; old harniqo.session_branches;
  origin harniqo.runs; rev harniqo.deployment_configuration_revisions;
  sid uuid:=gen_random_uuid(); snapshot_id uuid; dep uuid; admission text;
  dedicated boolean:=request->'reserve_fresh'='true'::jsonb;
  capabilities jsonb;
  files jsonb:=request->'file_ids'; file_count int;
BEGIN
  IF epoch IS NULL OR k IS NULL OR k !~ '^[A-Za-z0-9._:-]{16,128}$'
    OR jsonb_typeof(request) IS DISTINCT FROM 'object'
    OR request-ARRAY['source_run_id','include_prompt','summary','file_ids','reserve_fresh']<>'{}'
    OR (request?'reserve_fresh' AND NOT dedicated)
    OR jsonb_typeof(request->'include_prompt') IS DISTINCT FROM 'boolean'
    OR jsonb_typeof(request->'summary') IS DISTINCT FROM 'string' OR length(request->>'summary')>8192
    OR jsonb_typeof(files) IS DISTINCT FROM 'array' OR jsonb_array_length(files)>16
    THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
    AND can_read AND can_submit FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('branch',org,proj,actor,k)::text,0));
  SELECT * INTO old FROM harniqo.session_branches WHERE (organization_id,project_id,principal_id,request_key)=(org,proj,actor,k);
  IF FOUND THEN
    IF old.target_session_id IS DISTINCT FROM root OR old.request_body IS DISTINCT FROM request
      THEN RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT'); END IF;
    RETURN jsonb_build_object('session_id',old.session_id)
      || CASE WHEN old.session_id=root THEN '{"reserved_fresh":true}'::jsonb ELSE '{}'::jsonb END;
  END IF;
  SELECT * INTO origin FROM harniqo.runs WHERE (organization_id,project_id,principal_id,id)=
    (org,proj,actor,(request->>'source_run_id')::uuid);
  IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  IF origin.ended_at IS NULL THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
  SELECT deployment_id INTO dep FROM harniqo.run_targets
    WHERE (organization_id,project_id,principal_id,session_id)=(org,proj,actor,root) AND NOT is_branch;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  SELECT mode INTO admission FROM harniqo.deployment_admissions WHERE
    (organization_id,project_id,deployment_id)=(org,proj,dep) FOR UPDATE;
  IF admission IS DISTINCT FROM 'accepting' THEN RETURN jsonb_build_object('error','DEPLOYMENT_DRAINING'); END IF;
  SELECT * INTO t FROM harniqo.run_targets WHERE session_id=root AND enabled FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
  IF dedicated THEN
    -- An unused dedicated workspace is already provisioned. Claim it only
    -- with explicit consent and the same lock as first Run admission.
    PERFORM pg_advisory_xact_lock(hashtextextended(root::text,1));
    IF NOT EXISTS(SELECT FROM harniqo.run_targets src WHERE src.session_id=origin.session_id
      AND src.harness<>t.harness AND src.workspace_id<>t.workspace_id)
      OR harniqo.handoff_mode(root,epoch) IS DISTINCT FROM 'fresh'
      THEN RETURN jsonb_build_object('error','CAPABILITY_UNSUPPORTED'); END IF;
    capabilities:=harniqo.session_capabilities(proj,root,CASE WHEN jsonb_array_length(files)>0
      THEN ARRAY['files'] ELSE ARRAY[]::text[] END);
    IF capabilities->'missing' IS DISTINCT FROM '[]'::jsonb
      THEN RETURN jsonb_build_object('error','CAPABILITY_UNSUPPORTED'); END IF;
    sid:=root;
  ELSE
    -- Managed branches continue to allocate a separate target and workspace.
    IF harniqo.handoff_mode(root,epoch) IS DISTINCT FROM 'managed'
      THEN RETURN jsonb_build_object('error','CAPABILITY_UNSUPPORTED'); END IF;
    SELECT r.* INTO rev FROM harniqo.deployment_configuration_state s
      JOIN harniqo.deployment_configuration_revisions r ON r.deployment_revision_id=s.published_deployment_revision_id
      WHERE (s.organization_id,s.project_id,s.deployment_id,r.deployment_revision_id)=(org,proj,dep,t.deployment_revision_id);
    IF NOT FOUND THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
  END IF;
  IF harniqo.hermes_execution_ready(org,proj,actor,t.execution_target_id,t.deployment_revision_id,t.workspace_id,epoch) IS DISTINCT FROM true
    THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
  IF jsonb_array_length(files)>0 THEN
    IF NOT t.accepts_files THEN RETURN jsonb_build_object('error','CAPABILITY_UNSUPPORTED'); END IF;
    SELECT count(DISTINCT f.file_id) INTO file_count FROM jsonb_array_elements_text(files) i
      JOIN harniqo.input_snapshot_files f ON f.file_id=i.value::uuid
      JOIN harniqo.workbench_uploads u ON (u.organization_id,u.project_id,u.principal_id,u.id)=
        (f.organization_id,f.project_id,f.principal_id,f.file_id)
      WHERE (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(org,proj,actor,origin.input_snapshot_id)
        AND u.state='ready';
    IF file_count<>jsonb_array_length(files) THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
    snapshot_id:=gen_random_uuid();
    INSERT INTO harniqo.input_snapshots(organization_id,project_id,principal_id,id) VALUES(org,proj,actor,snapshot_id);
    INSERT INTO harniqo.input_snapshot_files(organization_id,project_id,principal_id,snapshot_id,file_id,ordinal)
      SELECT org,proj,actor,snapshot_id,i.value::uuid,i.ordinality-1 FROM jsonb_array_elements_text(files) WITH ORDINALITY i;
  END IF;
  IF NOT coalesce(dedicated,false) THEN
    INSERT INTO harniqo.deployment_preparations(organization_id,project_id,deployment_id,deployment_revision_id,
      principal_id,requested_by,execution_target_id,platform_epoch,source_session_id,session_id,is_branch)
      VALUES(org,proj,dep,t.deployment_revision_id,actor,actor,t.execution_target_id,epoch,sid,sid,true) RETURNING * INTO p;
    INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,deployment_name,
      deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,is_branch)
      VALUES(org,proj,actor,sid,p.workspace_id,dep,t.deployment_name,t.deployment_revision_id,t.configuration_revision_id,
        p.input_snapshot_id,t.budget_policy_id,t.execution_target_id,true);
    INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,workspace_id,execution_target_id,
      deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,expected_configuration_sha256,enabled)
      VALUES(org,proj,actor,p.workspace_id,t.execution_target_id,t.deployment_revision_id,p.runtime_instance_id,
        (rev.snapshot->>'harness_release_id')::uuid,epoch,1,rev.configuration_sha256,true);
  END IF;
  INSERT INTO harniqo.session_branches(organization_id,project_id,principal_id,session_id,target_session_id,source_run_id,
    include_prompt,summary,transfer_snapshot_id,request_key,request_body)
    VALUES(org,proj,actor,sid,root,origin.id,(request->>'include_prompt')::boolean,request->>'summary',snapshot_id,k,request);
  RETURN jsonb_build_object('session_id',sid)
    || CASE WHEN sid=root THEN '{"reserved_fresh":true}'::jsonb ELSE '{}'::jsonb END;
END $$;

-- A stale window must not start an unrelated first turn on a freshly
-- reserved session. Later normal turns must not replay the handoff receipt.
CREATE FUNCTION harniqo.guard_handoff_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE expected uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.session_id::text,1));
  SELECT b.source_run_id INTO expected FROM harniqo.session_branches b
    WHERE b.session_id=NEW.session_id AND b.target_session_id=b.session_id
      AND NOT EXISTS (SELECT FROM harniqo.runs r WHERE r.session_id=NEW.session_id);
  IF expected IS DISTINCT FROM nullif(current_setting('app.handoff_source_run_id',true),'')::uuid
    THEN RAISE EXCEPTION 'stale_handoff' USING ERRCODE='HQ062'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.guard_handoff_start() FROM PUBLIC;
CREATE TRIGGER guard_handoff_start BEFORE INSERT ON harniqo.runs
  FOR EACH ROW EXECUTE FUNCTION harniqo.guard_handoff_start();
