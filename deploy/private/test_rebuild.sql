-- Disposable restored database. Exercise the same member listing, grant and VM
-- claim functions used by the desktop and preparer, under their service roles.
UPDATE harniqo.runner_registrations SET fingerprint=encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),certificate_pem='synthetic',
  certificate_expires_at=clock_timestamp()+interval '1 hour',last_request=gen_random_uuid(),last_csr_hash=repeat('2',64)
  WHERE revoked_at IS NULL;
SELECT harniqo.register_vm_preparer(jsonb_build_object('runner_id',r.runner_id,'slots',1,
  'base_sha256',repeat('a',64),'base_manifest_sha256',repeat('b',64),'adapter_sha256',repeat('c',64),
  'image_digest','sha256:'||repeat('f',64),'issuer_id',s.issuer,'recovery_generation',s.generation))
  FROM harniqo.runner_registrations r JOIN harniqo_recovery.sites s ON s.epoch=r.platform_epoch WHERE r.revoked_at IS NULL;
DO $$
DECLARE t harniqo.run_targets; site harniqo_recovery.sites; r uuid:=gen_random_uuid();
BEGIN
  SELECT * INTO STRICT site FROM harniqo_recovery.sites WHERE activated_at IS NOT NULL ORDER BY generation DESC LIMIT 1;
  SELECT old.* INTO STRICT t FROM harniqo.run_targets old JOIN harniqo.recovery_roots h
    ON old.session_id=h.source_session_id WHERE h.platform_epoch=site.epoch AND h.replacement_session_id IS NULL;
  IF t.enabled OR NOT EXISTS(SELECT FROM harniqo.recovery_roots h
      WHERE h.source_session_id=t.session_id AND h.platform_epoch=site.epoch AND h.replacement_session_id IS NULL)
    THEN RAISE EXCEPTION 'incorrect isolated root'; END IF;
  PERFORM set_config('app.organization_id',t.organization_id::text,true),
          set_config('app.project_id',t.project_id::text,true),
          set_config('app.principal_id',t.principal_id::text,true),
          set_config('test.dep',t.deployment_id::text,true),set_config('test.revision',r::text,true),
          set_config('app.platform_epoch',site.epoch::text,true),set_config('test.epoch',site.epoch::text,true),set_config('test.target',t.execution_target_id::text,true);
  PERFORM set_config('test.generation',site.generation::text,true);
  IF site.generation=8 THEN
    PERFORM set_config('test.revision',t.deployment_revision_id::text,true);
    RETURN;
  END IF;
  UPDATE harniqo.project_memberships SET can_manage_deployments=true;
  INSERT INTO harniqo.deployment_configuration_options
    (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
    image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes)
    VALUES(t.organization_id,t.project_id,t.deployment_id,gen_random_uuid(),t.execution_target_id,
      gen_random_uuid(),gen_random_uuid(),'sha256:'||repeat('f',64),'fixture',gen_random_uuid(),
      gen_random_uuid(),t.budget_policy_id,1,1024,8192,60,4096);
  INSERT INTO harniqo.runtime_releases(id,manifest)
    SELECT o.option_id,jsonb_build_object('id',o.option_id,'profile','workspace_vm',
      'stage','preview','harness','hermes','integration_mode','managed_native',
      'harness_release_id',o.harness_release_id,'adapter_release_id',o.adapter_release_id,'image_digest',o.image_digest,
      'features','{"new_session":{"status":"supported"},"tool_approval":{"status":"supported"}}'::jsonb)
      FROM harniqo.deployment_configuration_options o;
INSERT INTO harniqo.deployment_preparation_hosts(login_role,organization_id,project_id,execution_target_id,platform_epoch)
  SELECT 'harniqo_provisioner',organization_id,project_id,execution_target_id,platform_epoch
    FROM harniqo.runner_registrations WHERE revoked_at IS NULL;
  INSERT INTO harniqo.deployment_configuration_state
    (organization_id,project_id,deployment_id,revision,draft_option_id)
    SELECT organization_id,project_id,deployment_id,1,option_id FROM harniqo.deployment_configuration_options;
  -- Synthetic model response scoped to the new grant. Keep all publication guards active.
  INSERT INTO harniqo.model_checks(organization_id,project_id,deployment_id,revision,option_id,requested_by,
      platform_epoch,execution_target_id,host_grant,runner_id,request_key,lease,completed_at,result)
    SELECT o.organization_id,o.project_id,o.deployment_id,1,o.option_id,t.principal_id,h.platform_epoch,
      h.execution_target_id,h.grant_id,v.runner_id,gen_random_uuid()::text,gen_random_uuid(),now(),'passed'
      FROM harniqo.deployment_configuration_options o
      JOIN harniqo.deployment_preparation_hosts h USING(organization_id,project_id,execution_target_id)
      JOIN harniqo.vm_preparation_hosts v USING(organization_id,project_id,execution_target_id,platform_epoch);
  INSERT INTO harniqo.deployment_configuration_revisions
    (organization_id,project_id,deployment_id,deployment_revision_id,configuration_revision_id,configuration_sha256,
      option_id,snapshot,published_by)
    SELECT organization_id,project_id,deployment_id,r,gen_random_uuid(),harniqo.configuration_digest(o),
      option_id,harniqo.configuration_option_snapshot(o),t.principal_id FROM harniqo.deployment_configuration_options o;
  UPDATE harniqo.deployment_configuration_state SET published_deployment_revision_id=r;
  DELETE FROM harniqo.deployment_preparation_hosts;
END $$;
SET LOCAL ROLE harniqo_control;
DO $$
DECLARE proj uuid:=current_setting('app.project_id')::uuid; dep uuid:=current_setting('test.dep')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid; revision uuid:=current_setting('test.revision')::uuid;
  epoch uuid:=current_setting('test.epoch')::uuid;
BEGIN
  IF harniqo.first_preparation_members(proj,dep,NULL,10)#>>'{members,0,principal_id}' IS DISTINCT FROM actor::text
    THEN RAISE EXCEPTION 'lost member'; END IF;
  IF harniqo.grant_first_preparation(proj,dep,actor,revision,gen_random_uuid()::text,gen_random_uuid())->>'error'
      IS DISTINCT FROM 'REVISION_CONFLICT' THEN RAISE EXCEPTION 'accepted wrong epoch'; END IF;
  IF harniqo.grant_first_preparation(proj,dep,actor,revision,gen_random_uuid()::text,epoch)->>'error'
      IS DISTINCT FROM 'CONFIGURATION_UNAVAILABLE' THEN RAISE EXCEPTION 'accepted missing host'; END IF;
END $$;
RESET ROLE;
INSERT INTO harniqo.deployment_preparation_hosts(login_role,organization_id,project_id,execution_target_id,platform_epoch)
  SELECT 'harniqo_provisioner',organization_id,project_id,execution_target_id,platform_epoch
    FROM harniqo.runner_registrations WHERE revoked_at IS NULL;
UPDATE harniqo.project_memberships SET can_submit=false;
SET LOCAL ROLE harniqo_control;
DO $$
BEGIN
  IF harniqo.grant_first_preparation(current_setting('app.project_id')::uuid,current_setting('test.dep')::uuid,
    current_setting('app.principal_id')::uuid,current_setting('test.revision')::uuid,gen_random_uuid()::text,
    current_setting('test.epoch')::uuid)->>'error' IS DISTINCT FROM 'FORBIDDEN'
    THEN RAISE EXCEPTION 'revoked member was granted a workspace'; END IF;
END $$;
RESET ROLE;
UPDATE harniqo.project_memberships SET can_submit=true;
SET LOCAL ROLE harniqo_control;
DO $$
DECLARE proj uuid:=current_setting('app.project_id')::uuid; dep uuid:=current_setting('test.dep')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid; revision uuid:=current_setting('test.revision')::uuid;
  epoch uuid:=current_setting('test.epoch')::uuid; k text:=gen_random_uuid()::text; result jsonb;
BEGIN
  result:=harniqo.grant_first_preparation(proj,dep,actor,revision,k,epoch);
  IF result->>'state' IS DISTINCT FROM 'queued' OR
    harniqo.grant_first_preparation(proj,dep,actor,revision,k,epoch) IS DISTINCT FROM result OR
    harniqo.grant_first_preparation(proj,dep,actor,revision,gen_random_uuid()::text,epoch)->>'error'
      IS DISTINCT FROM 'REVISION_CONFLICT' OR
    harniqo.first_preparation_members(proj,dep,NULL,10)->'members' IS DISTINCT FROM '[]'::jsonb
    THEN RAISE EXCEPTION 'invalid rebuild or duplicate'; END IF;
END $$;
RESET ROLE;
SET LOCAL SESSION AUTHORIZATION harniqo_provisioner;
DO $$
DECLARE claim jsonb;
BEGIN
  claim:=harniqo.claim_preparation(current_setting('app.organization_id')::uuid,current_setting('app.project_id')::uuid,
    current_setting('test.target')::uuid,current_setting('test.epoch')::uuid);
  IF claim#>>'{vm,slot}' IS DISTINCT FROM '1' OR claim#>>'{vm,recovery_generation}' IS DISTINCT FROM current_setting('test.generation')
    THEN RAISE EXCEPTION 'fresh VM host did not claim the replacement'; END IF;
  IF current_setting('test.generation')='8' AND
    (claim#>>'{installation,procedure}' IS DISTINCT FROM 'restore'
     OR claim#>>'{installation,archive,sha256}' IS DISTINCT FROM repeat('c',64)
     OR claim#>>'{installation,workspace_id}' IS DISTINCT FROM claim#>>'{binding,workspaceId}'
     OR claim#>>'{installation,preparation_id}' IS DISTINCT FROM claim->>'preparation_id')
    THEN RAISE EXCEPTION 'missing installation receipt'; END IF;
END $$;
RESET SESSION AUTHORIZATION;
DO $$
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.recovery_roots h JOIN harniqo.run_targets old ON h.source_session_id=old.session_id
      JOIN harniqo.run_targets fresh ON h.replacement_session_id=fresh.session_id
      JOIN harniqo.deployment_preparations p ON p.session_id=fresh.session_id
      JOIN harniqo.runner_registrations r ON r.runner_id=p.vm_runner_id
      WHERE NOT old.enabled AND fresh.enabled AND fresh.workspace_id<>old.workspace_id AND EXISTS(SELECT FROM harniqo.runs WHERE state='failed')
        AND (h.installation IS NULL OR h.installation#>>'{archive,workspace_id}'=old.workspace_id::text)
        AND r.revoked_at IS NULL AND r.platform_epoch=h.platform_epoch AND p.state='preparing'
        AND NOT harniqo.hermes_execution_ready(fresh.organization_id,fresh.project_id,fresh.principal_id,
          fresh.execution_target_id,fresh.deployment_revision_id,fresh.workspace_id,h.platform_epoch))
    THEN RAISE EXCEPTION 'old execution revived or replacement prematurely ready'; END IF;
END $$;
