-- Only public inputs cross this boundary. No native Session, workspace files,
-- runtime credentials, writable layer or model state are shared with the child.
CREATE TABLE harniqo.session_branches (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  session_id uuid PRIMARY KEY REFERENCES harniqo.run_targets(session_id),
  target_session_id uuid NOT NULL REFERENCES harniqo.run_targets(session_id),
  source_run_id uuid NOT NULL, include_prompt boolean NOT NULL, summary text NOT NULL CHECK(length(summary)<=8192),
  transfer_snapshot_id uuid, request_key text NOT NULL, request_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (organization_id,project_id,principal_id,request_key),
  FOREIGN KEY (organization_id,project_id,principal_id,source_run_id)
    REFERENCES harniqo.runs(organization_id,project_id,principal_id,id),
  FOREIGN KEY (organization_id,project_id,principal_id,transfer_snapshot_id)
    REFERENCES harniqo.input_snapshots(organization_id,project_id,principal_id,id)
);
ALTER TABLE harniqo.session_branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.session_branches FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.session_branches TO CURRENT_USER USING (true);
CREATE POLICY branch_reader ON harniqo.session_branches FOR SELECT TO harniqo_control USING (
  organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
  AND principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
  AND EXISTS(SELECT FROM harniqo.project_memberships m WHERE
    (m.organization_id,m.project_id,m.principal_id)=(session_branches.organization_id,session_branches.project_id,session_branches.principal_id)
    AND m.can_read));
GRANT SELECT ON harniqo.session_branches TO harniqo_control;
CREATE INDEX personal_branches ON harniqo.run_targets(organization_id,project_id,principal_id,deployment_id,session_id) WHERE is_branch;

CREATE FUNCTION harniqo.branch_preparation(sid uuid, epoch uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT harniqo.preparation_view(p,epoch) FROM harniqo.deployment_preparations p
    JOIN harniqo.project_memberships m USING (organization_id,project_id,principal_id)
    WHERE p.is_branch AND p.session_id=sid AND m.can_read
      AND p.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND p.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
$$;

CREATE FUNCTION harniqo.create_session_branch(proj uuid,root uuid,epoch uuid,k text,request jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  t harniqo.run_targets; p harniqo.deployment_preparations; old harniqo.session_branches;
  origin harniqo.runs; rev harniqo.deployment_configuration_revisions;
  sid uuid:=gen_random_uuid(); snapshot_id uuid; dep uuid; admission text;
  files jsonb:=request->'file_ids'; file_count int;
BEGIN
  IF epoch IS NULL OR k IS NULL OR k !~ '^[A-Za-z0-9._:-]{16,128}$'
    OR jsonb_typeof(request) IS DISTINCT FROM 'object'
    OR request-ARRAY['source_run_id','include_prompt','summary','file_ids']<>'{}'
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
    RETURN jsonb_build_object('session_id',old.session_id);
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
  -- Only a live managed personal grant can create another isolated workspace.
  IF NOT EXISTS(SELECT FROM harniqo.deployment_preparations g WHERE g.session_id=root AND g.state='ready'
      AND g.platform_epoch=epoch AND NOT g.is_branch)
    THEN RETURN jsonb_build_object('error','CAPABILITY_UNSUPPORTED'); END IF;
  SELECT r.* INTO rev FROM harniqo.deployment_configuration_state s
    JOIN harniqo.deployment_configuration_revisions r ON r.deployment_revision_id=s.published_deployment_revision_id
    WHERE (s.organization_id,s.project_id,s.deployment_id,r.deployment_revision_id)=(org,proj,dep,t.deployment_revision_id);
  IF NOT FOUND OR NOT harniqo.hermes_execution_ready(org,proj,actor,t.execution_target_id,t.deployment_revision_id,t.workspace_id,epoch)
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
  INSERT INTO harniqo.session_branches(organization_id,project_id,principal_id,session_id,target_session_id,source_run_id,
    include_prompt,summary,transfer_snapshot_id,request_key,request_body)
    VALUES(org,proj,actor,sid,root,origin.id,(request->>'include_prompt')::boolean,request->>'summary',snapshot_id,k,request);
  RETURN jsonb_build_object('session_id',sid);
END $$;
REVOKE ALL ON FUNCTION harniqo.create_session_branch(uuid,uuid,uuid,text,jsonb),harniqo.branch_preparation(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.create_session_branch(uuid,uuid,uuid,text,jsonb),harniqo.branch_preparation(uuid,uuid) TO harniqo_control;
