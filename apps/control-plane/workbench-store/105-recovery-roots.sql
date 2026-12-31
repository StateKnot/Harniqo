-- Only offline isolation can mark an enabled root for explicit re-provisioning.
-- Neither the source session nor its old workspace is ever enabled again.
CREATE TABLE harniqo.recovery_roots (
  source_session_id uuid PRIMARY KEY REFERENCES harniqo.run_targets(session_id),
  platform_epoch uuid NOT NULL,
  installation jsonb,
  replacement_session_id uuid UNIQUE REFERENCES harniqo.run_targets(session_id),
  CHECK (replacement_session_id IS DISTINCT FROM source_session_id)
);
REVOKE ALL ON harniqo.recovery_roots FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_provisioner;

CREATE OR REPLACE FUNCTION harniqo.first_preparation_members(proj uuid,dep uuid,pos uuid,page_size int) RETURNS jsonb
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
      AND (NOT EXISTS(SELECT FROM harniqo.run_targets t WHERE
        (t.organization_id,t.project_id,t.deployment_id,t.principal_id)=(org,proj,dep,a.principal_id))
        OR EXISTS(SELECT FROM harniqo.recovery_roots h JOIN harniqo.run_targets t ON h.source_session_id=t.session_id
          WHERE (t.organization_id,t.project_id,t.deployment_id,t.principal_id)=(org,proj,dep,a.principal_id)
          AND NOT t.is_branch AND NOT t.enabled AND h.replacement_session_id IS NULL
          AND NOT EXISTS(SELECT FROM harniqo.run_targets current_root
            WHERE (current_root.organization_id,current_root.project_id,current_root.deployment_id,current_root.principal_id)
              =(org,proj,dep,a.principal_id) AND current_root.enabled AND NOT current_root.is_branch)))
      ORDER BY principal_id LIMIT page_size+1) m;
  IF jsonb_array_length(items)>page_size THEN items:=items-page_size; next_id:=items->-1->>'principal_id'; END IF;
  RETURN jsonb_build_object('members',items,'next_cursor',next_id);
END $$;

-- Reserve one real personal session with the exact preparation's identity.
-- Until the host proves it ready, ready_configuration_targets excludes it.
CREATE OR REPLACE FUNCTION harniqo.grant_first_preparation(proj uuid,dep uuid,p_subject uuid,published uuid,request_key text,epoch uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  prior harniqo.deployment_preparation_commands; p harniqo.deployment_preparations;
  r harniqo.deployment_configuration_revisions; label text; sid uuid:=gen_random_uuid(); recovered uuid; transfer jsonb;
  params jsonb:=jsonb_build_array(dep,'grant',p_subject,published,NULL); result jsonb;
BEGIN
  IF p_subject IS NULL OR published IS NULL OR epoch IS NULL OR request_key IS NULL OR request_key !~ '^[A-Za-z0-9._:-]{16,128}$'
    THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
    AND can_read AND can_manage_deployments FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('managed_preparation',org,proj,actor,request_key)::text,0));
  SELECT n.display_name INTO label FROM harniqo.deployment_admissions a
    JOIN harniqo.deployment_directory_names n USING(organization_id,project_id,deployment_id)
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(org,proj,dep) FOR UPDATE OF a;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,p_subject)
    AND can_read AND can_submit FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  PERFORM FROM harniqo.external_identities WHERE (organization_id,principal_id)=(org,p_subject) AND enabled FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  SELECT * INTO prior FROM harniqo.deployment_preparation_commands
    WHERE (organization_id,project_id,actor_id,command_key)=(org,proj,actor,request_key);
  IF FOUND THEN
    IF params<>prior.request THEN RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT'); END IF;
    IF NOT EXISTS(SELECT FROM harniqo.deployment_preparations existing
      WHERE existing.preparation_id=prior.preparation_id AND existing.platform_epoch=epoch)
      THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
    RETURN prior.receipt;
  END IF;
  -- The deployment row serializes competing grants. Ordinary disabled targets,
  -- branches, and consumed or foreign recovery records cannot authorize a new root.
  IF EXISTS(SELECT FROM harniqo.run_targets WHERE (organization_id,project_id,deployment_id,principal_id)=(org,proj,dep,p_subject)) THEN
    SELECT t.session_id,h.installation INTO recovered,transfer FROM harniqo.recovery_roots h
      JOIN harniqo.run_targets t ON h.source_session_id=t.session_id
      WHERE (t.organization_id,t.project_id,t.deployment_id,t.principal_id)=(org,proj,dep,p_subject)
        AND NOT t.enabled AND NOT t.is_branch AND h.platform_epoch=epoch AND h.replacement_session_id IS NULL
      FOR UPDATE OF h;
    IF recovered IS NULL OR EXISTS(SELECT FROM harniqo.run_targets WHERE
      (organization_id,project_id,deployment_id,principal_id)=(org,proj,dep,p_subject) AND enabled AND NOT is_branch)
      THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
  END IF;
  SELECT v.* INTO r FROM harniqo.deployment_configuration_state s
    JOIN harniqo.deployment_configuration_revisions v ON v.deployment_revision_id=s.published_deployment_revision_id
    JOIN harniqo.deployment_configuration_options o ON (o.organization_id,o.project_id,o.deployment_id,o.option_id)=
      (v.organization_id,v.project_id,v.deployment_id,v.option_id)
    JOIN harniqo.workbench_project_budgets b ON (b.organization_id,b.project_id,b.budget_policy_id)=
      (o.organization_id,o.project_id,o.budget_policy_id)
    WHERE (s.organization_id,s.project_id,s.deployment_id,v.deployment_revision_id)=(org,proj,dep,published)
      AND o.enabled FOR SHARE OF o,b;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
  IF recovered IS NOT NULL THEN
    PERFORM FROM harniqo.deployment_preparation_hosts h
      WHERE (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)=
        (org,proj,(r.snapshot->>'execution_target_id')::uuid,epoch)
        AND h.login_role='harniqo_provisioner' FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
  END IF;
  IF transfer IS NOT NULL THEN
    -- A site recovery restores the same published configuration onto a new VM.
    -- A version change must go through the normal migration procedure afterwards.
    IF (transfer->>'source_revision_id',transfer->>'target_sha256',transfer->>'principal_id')
      IS DISTINCT FROM (published::text,r.configuration_sha256,p_subject::text) OR NOT EXISTS(
        SELECT FROM harniqo.vm_preparation_hosts v JOIN harniqo.runner_registrations reg USING(runner_id)
          WHERE (v.organization_id,v.project_id,v.execution_target_id,v.platform_epoch)=
            (org,proj,(r.snapshot->>'execution_target_id')::uuid,epoch) AND reg.revoked_at IS NULL
          AND reg.certificate_expires_at>clock_timestamp() AND v.pins->>'image_digest'=r.snapshot->>'image_digest')
      THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
  END IF;
  INSERT INTO harniqo.deployment_preparations (organization_id,project_id,deployment_id,deployment_revision_id,principal_id,
    requested_by,execution_target_id,platform_epoch,source_session_id,session_id)
    VALUES(org,proj,dep,published,p_subject,actor,(r.snapshot->>'execution_target_id')::uuid,epoch,sid,sid) RETURNING * INTO p;
  IF transfer IS NOT NULL THEN
    IF p.vm_runner_id IS NULL OR p.installation IS NOT NULL THEN
      RAISE EXCEPTION 'conflicting recovery placement' USING ERRCODE='HQ409';
    END IF;
    UPDATE harniqo.deployment_preparations SET installation=transfer||
      jsonb_build_object('preparation_id',p.preparation_id,'workspace_id',p.workspace_id)
      WHERE preparation_id=p.preparation_id RETURNING * INTO p;
  END IF;
  INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,deployment_name,
    deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id)
    VALUES(org,proj,p_subject,sid,p.workspace_id,dep,label,published,r.configuration_revision_id,p.input_snapshot_id,
      (r.snapshot->>'budget_policy_id')::uuid,p.execution_target_id);
  INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,workspace_id,execution_target_id,
    deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,expected_configuration_sha256,enabled)
    VALUES(org,proj,p_subject,p.workspace_id,p.execution_target_id,published,p.runtime_instance_id,
      (r.snapshot->>'harness_release_id')::uuid,epoch,1,r.configuration_sha256,true);
  IF recovered IS NOT NULL THEN
    UPDATE harniqo.recovery_roots SET replacement_session_id=sid WHERE source_session_id=recovered;
  END IF;
  result:=harniqo.preparation_view(p,epoch);
  INSERT INTO harniqo.deployment_preparation_commands VALUES(org,proj,actor,request_key,p.preparation_id,params,result,statement_timestamp());
  RETURN result;
END $$;
