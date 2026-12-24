-- Explicit provisioning does not require a preexisting personal Run target.
ALTER TABLE harniqo.deployment_directory_names
  DROP CONSTRAINT deployment_directory_names_name_origin_check,
  DROP CONSTRAINT deployment_directory_names_check,
  ADD CHECK (name_origin IN ('matching_targets','provisioned_target','deployment_id','project_manager')),
  ADD CHECK ((name_origin IN ('deployment_id','project_manager')) = (source_session_id IS NULL));

CREATE TABLE harniqo.deployment_creation_commands (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, actor_id uuid NOT NULL,
  command_key text NOT NULL, deployment_id uuid NOT NULL, display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (organization_id,project_id,actor_id,command_key),
  UNIQUE (organization_id,project_id,deployment_id),
  FOREIGN KEY (organization_id,project_id,deployment_id)
    REFERENCES harniqo.deployment_directory_names (organization_id,project_id,deployment_id)
);

-- An operator may share an approved configuration with new managed deployments
-- in one project. Existing deployment-only approvals never become templates.
CREATE TABLE harniqo.project_configuration_templates (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, option_id uuid NOT NULL,
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot)='object' AND snapshot->>'option_id'=option_id::text),
  enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY(organization_id,project_id,option_id)
);
ALTER TABLE harniqo.deployment_configuration_options ADD COLUMN project_template_id uuid,
  ADD CHECK (project_template_id IS NULL OR project_template_id=option_id),
  ADD FOREIGN KEY (organization_id,project_id,project_template_id)
    REFERENCES harniqo.project_configuration_templates (organization_id,project_id,option_id);
REVOKE ALL ON harniqo.deployment_creation_commands,harniqo.project_configuration_templates FROM PUBLIC;

CREATE FUNCTION harniqo.import_deployment_template(t harniqo.project_configuration_templates,dep uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE o harniqo.deployment_configuration_options;
BEGIN
  o:=jsonb_populate_record(NULL::harniqo.deployment_configuration_options,t.snapshot || (t.snapshot->'limits'));
  INSERT INTO harniqo.deployment_configuration_options AS existing
    (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
     image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes,project_template_id)
    VALUES(t.organization_id,t.project_id,dep,t.option_id,o.execution_target_id,o.harness_release_id,o.adapter_release_id,
      o.image_digest,o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,o.vcpus,o.memory_mib,o.disk_mib,o.wall_time_seconds,o.max_output_bytes,t.option_id)
    ON CONFLICT (organization_id,project_id,deployment_id,option_id) DO UPDATE SET enabled=true
      WHERE existing.project_template_id=t.option_id
        AND harniqo.configuration_option_snapshot(existing)=t.snapshot;
  IF NOT FOUND THEN RAISE EXCEPTION 'conflicting deployment option'; END IF;
END $$;
REVOKE ALL ON FUNCTION harniqo.import_deployment_template(harniqo.project_configuration_templates,uuid) FROM PUBLIC;

CREATE FUNCTION harniqo.create_project_deployment(proj uuid,label text,request_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  prior harniqo.deployment_creation_commands; t harniqo.project_configuration_templates;
  dep uuid:=gen_random_uuid();
BEGIN
  IF request_key IS NULL OR request_key !~ '^[A-Za-z0-9._:-]{16,128}$'
      OR label IS NULL OR char_length(label) NOT BETWEEN 1 AND 128 OR btrim(label)<>label OR label ~ '[[:cntrl:]]'
      THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
      AND can_read AND can_manage_deployments FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  -- The project template importer takes this same lock before changing the set.
  PERFORM pg_advisory_xact_lock(hashtextextended('managed_deployment:'||org::text||':'||proj::text,0));
  SELECT * INTO prior FROM harniqo.deployment_creation_commands
    WHERE (organization_id,project_id,actor_id,command_key)=(org,proj,actor,request_key);
  IF FOUND THEN
    IF prior.display_name<>label THEN RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT'); END IF;
    RETURN jsonb_build_object('deployment_id',prior.deployment_id,'name',label);
  END IF;
  IF EXISTS(SELECT FROM harniqo.deployment_directory_names WHERE
    (organization_id,project_id)=(org,proj) AND lower(display_name)=lower(label)) THEN
    RETURN jsonb_build_object('error','REVISION_CONFLICT');
  END IF;
  INSERT INTO harniqo.deployment_admissions(organization_id,project_id,deployment_id) VALUES(org,proj,dep);
  INSERT INTO harniqo.deployment_directory_names(organization_id,project_id,deployment_id,display_name,name_origin)
    VALUES(org,proj,dep,label,'project_manager');
  INSERT INTO harniqo.deployment_creation_commands(organization_id,project_id,actor_id,command_key,deployment_id,display_name)
    VALUES(org,proj,actor,request_key,dep,label);
  FOR t IN SELECT * FROM harniqo.project_configuration_templates WHERE (organization_id,project_id)=(org,proj) AND enabled LOOP
    PERFORM harniqo.import_deployment_template(t,dep);
  END LOOP;
  RETURN jsonb_build_object('deployment_id',dep,'name',label);
END $$;

CREATE FUNCTION harniqo.first_preparation_members(proj uuid,dep uuid,pos uuid,page_size int) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  err text:=harniqo.configuration_read_access(proj,dep); items jsonb; next_id text;
BEGIN
  IF err IS NOT NULL THEN RETURN jsonb_build_object('error',err); END IF;
  IF page_size IS NULL OR page_size NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.principal_id),'[]') INTO items FROM (
    SELECT principal_id FROM harniqo.project_memberships a WHERE (organization_id,project_id)=(org,proj)
      AND can_read AND can_submit AND (pos IS NULL OR principal_id>pos)
      AND EXISTS(SELECT FROM harniqo.external_identities e WHERE
        (e.organization_id,e.principal_id)=(org,a.principal_id) AND e.enabled)
      AND NOT EXISTS(SELECT FROM harniqo.run_targets t WHERE
        (t.organization_id,t.project_id,t.deployment_id,t.principal_id)=(org,proj,dep,a.principal_id))
      ORDER BY principal_id LIMIT page_size+1) m;
  IF jsonb_array_length(items)>page_size THEN items:=items-page_size; next_id:=items->-1->>'principal_id'; END IF;
  RETURN jsonb_build_object('members',items,'next_cursor',next_id);
END $$;

-- Reserve one real personal session with the exact preparation's identity.
-- Until the host proves it ready, ready_configuration_targets excludes it.
CREATE FUNCTION harniqo.grant_first_preparation(proj uuid,dep uuid,p_subject uuid,published uuid,request_key text,epoch uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  prior harniqo.deployment_preparation_commands; p harniqo.deployment_preparations;
  r harniqo.deployment_configuration_revisions; label text; sid uuid:=gen_random_uuid();
  params jsonb:=jsonb_build_array(dep,'grant',p_subject,published,NULL); result jsonb;
BEGIN
  IF p_subject IS NULL OR published IS NULL OR epoch IS NULL OR request_key IS NULL OR request_key !~ '^[A-Za-z0-9._:-]{16,128}$'
    THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
    AND can_read AND can_manage_deployments FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('managed_preparation',org,proj,actor,request_key)::text,0));
  SELECT * INTO prior FROM harniqo.deployment_preparation_commands
    WHERE (organization_id,project_id,actor_id,command_key)=(org,proj,actor,request_key);
  IF FOUND THEN
    IF params<>prior.request THEN RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT'); END IF;
    RETURN prior.receipt;
  END IF;
  SELECT n.display_name INTO label FROM harniqo.deployment_admissions a
    JOIN harniqo.deployment_directory_names n USING(organization_id,project_id,deployment_id)
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(org,proj,dep) FOR UPDATE OF a;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,p_subject)
    AND can_read AND can_submit FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  PERFORM FROM harniqo.external_identities WHERE (organization_id,principal_id)=(org,p_subject) AND enabled FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  IF EXISTS(SELECT FROM harniqo.run_targets WHERE (organization_id,project_id,deployment_id,principal_id)=(org,proj,dep,p_subject))
    THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
  SELECT v.* INTO r FROM harniqo.deployment_configuration_state s
    JOIN harniqo.deployment_configuration_revisions v ON v.deployment_revision_id=s.published_deployment_revision_id
    JOIN harniqo.deployment_configuration_options o ON (o.organization_id,o.project_id,o.deployment_id,o.option_id)=
      (v.organization_id,v.project_id,v.deployment_id,v.option_id)
    JOIN harniqo.workbench_project_budgets b ON (b.organization_id,b.project_id,b.budget_policy_id)=
      (o.organization_id,o.project_id,o.budget_policy_id)
    WHERE (s.organization_id,s.project_id,s.deployment_id,v.deployment_revision_id)=(org,proj,dep,published)
      AND o.enabled FOR SHARE OF o,b;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
  INSERT INTO harniqo.deployment_preparations (organization_id,project_id,deployment_id,deployment_revision_id,principal_id,
    requested_by,execution_target_id,platform_epoch,source_session_id,session_id)
    VALUES(org,proj,dep,published,p_subject,actor,(r.snapshot->>'execution_target_id')::uuid,epoch,sid,sid) RETURNING * INTO p;
  INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,deployment_name,
    deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id)
    VALUES(org,proj,p_subject,sid,p.workspace_id,dep,label,published,r.configuration_revision_id,p.input_snapshot_id,
      (r.snapshot->>'budget_policy_id')::uuid,p.execution_target_id);
  INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,workspace_id,execution_target_id,
    deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,expected_configuration_sha256,enabled)
    VALUES(org,proj,p_subject,p.workspace_id,p.execution_target_id,published,p.runtime_instance_id,
      (r.snapshot->>'harness_release_id')::uuid,epoch,1,r.configuration_sha256,true);
  result:=harniqo.preparation_view(p,epoch);
  INSERT INTO harniqo.deployment_preparation_commands VALUES(org,proj,actor,request_key,p.preparation_id,params,result,statement_timestamp());
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION harniqo.create_project_deployment(uuid,text,text),harniqo.first_preparation_members(uuid,uuid,uuid,int),
  harniqo.grant_first_preparation(uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.create_project_deployment(uuid,text,text),harniqo.first_preparation_members(uuid,uuid,uuid,int),
  harniqo.grant_first_preparation(uuid,uuid,uuid,uuid,text,uuid) TO harniqo_control;
