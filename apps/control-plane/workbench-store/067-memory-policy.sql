-- Null retains the previous snapshot and never grants the new persistent tool.
ALTER TABLE harniqo.deployment_configuration_options
  ADD COLUMN memory_policy text CHECK (memory_policy IN ('disabled','workspace')),
  ADD CHECK (memory_policy IS NULL OR tool_policy IS NOT NULL);
ALTER TABLE harniqo.project_configuration_templates ADD CHECK (NOT (snapshot ? 'memory_policy') OR
  (snapshot ? 'tool_policy' AND snapshot->'memory_policy' IN ('"disabled"'::jsonb,'"workspace"'::jsonb)));
ALTER TABLE harniqo.deployment_admissions DROP CONSTRAINT deployment_admissions_required_features_check,
  ADD CHECK (required_features <@ ARRAY['new_session','native_resume','tool_approval','clarification','files','strong_stop','usage','workspace_memory']);
ALTER TABLE harniqo.runs DROP CONSTRAINT runs_required_capabilities_check,
  ADD CHECK (required_capabilities <@ ARRAY['new_session','native_resume','tool_approval','clarification','files','strong_stop','usage','workspace_memory']);

CREATE OR REPLACE FUNCTION harniqo.configuration_option_snapshot(o harniqo.deployment_configuration_options) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $function$
    SELECT jsonb_build_object(
        'option_id',o.option_id,'execution_target_id',o.execution_target_id,'harness_release_id',o.harness_release_id,
        'adapter_release_id',o.adapter_release_id,'image_digest',o.image_digest,'model',o.model,
        'endpoint_ref',o.endpoint_ref,'secret_ref',o.secret_ref,'budget_policy_id',o.budget_policy_id,
        'limits',jsonb_build_object('vcpus',o.vcpus,'memory_mib',o.memory_mib,'disk_mib',o.disk_mib,
            'wall_time_seconds',o.wall_time_seconds,'max_output_bytes',o.max_output_bytes))
    || CASE WHEN o.tool_policy IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('tool_policy',o.tool_policy) END
    || CASE WHEN o.skills IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('skills',o.skills) END
    || CASE WHEN o.memory_policy IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('memory_policy',o.memory_policy) END
$function$;

CREATE OR REPLACE FUNCTION harniqo.configuration_digest(o harniqo.deployment_configuration_options) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $function$
    SELECT encode(sha256(convert_to(concat_ws(chr(10),
        CASE WHEN o.memory_policy IS NOT NULL THEN 'harniqo.configuration.v4'
             WHEN o.skills IS NOT NULL THEN 'harniqo.configuration.v3'
             WHEN o.tool_policy IS NULL THEN 'harniqo.configuration.v1' ELSE 'harniqo.configuration.v2' END,o.organization_id,o.project_id,
        o.deployment_id,o.option_id,o.execution_target_id,o.harness_release_id,o.adapter_release_id,o.image_digest,
        o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,o.vcpus,o.memory_mib,o.disk_mib,
        o.wall_time_seconds,o.max_output_bytes,
        o.tool_policy->>'read_inputs',o.tool_policy->>'write_output',o.tool_policy->>'clarify',
        (SELECT string_agg((r->>'name')||'@'||(r->>'version')||':'||(r->>'sha256'),chr(10) ORDER BY n)
         FROM jsonb_array_elements(o.skills) WITH ORDINALITY AS skill(r,n)),o.memory_policy),'UTF8')),'hex')
$function$;

CREATE OR REPLACE FUNCTION harniqo.import_deployment_template(t harniqo.project_configuration_templates,dep uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE o harniqo.deployment_configuration_options;
BEGIN
  o:=jsonb_populate_record(NULL::harniqo.deployment_configuration_options,t.snapshot || (t.snapshot->'limits'));
  INSERT INTO harniqo.deployment_configuration_options AS existing
    (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
     image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes,tool_policy,skills,memory_policy,project_template_id)
    VALUES(t.organization_id,t.project_id,dep,t.option_id,o.execution_target_id,o.harness_release_id,o.adapter_release_id,
      o.image_digest,o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,o.vcpus,o.memory_mib,o.disk_mib,o.wall_time_seconds,o.max_output_bytes,o.tool_policy,o.skills,o.memory_policy,t.option_id)
    ON CONFLICT (organization_id,project_id,deployment_id,option_id) DO UPDATE SET enabled=true
      WHERE existing.project_template_id=t.option_id
        AND harniqo.configuration_option_snapshot(existing)=t.snapshot;
  IF NOT FOUND THEN RAISE EXCEPTION 'conflicting deployment option'; END IF;
END $$;

CREATE OR REPLACE FUNCTION harniqo.check_release_publish() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE required text[]; expected_profile text;
BEGIN
  SELECT a.required_features||ARRAY['new_session'] INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(NEW.organization_id,NEW.project_id,NEW.deployment_id);
  IF NEW.snapshot->>'memory_policy'='workspace' THEN
    required:=required||ARRAY['workspace_memory'];
  ELSIF 'workspace_memory'=ANY(required) THEN
    RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='CAPABILITY_UNSUPPORTED';
  END IF;
  IF NEW.snapshot ? 'tool_policy' THEN
    IF required && harniqo.disabled_tools(NEW.snapshot->'tool_policy') THEN
      RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='CAPABILITY_UNSUPPORTED';
    END IF;
    required:=required||ARRAY(SELECT f FROM unnest(ARRAY['files','tool_approval','clarification']) f
      WHERE f <> ALL(harniqo.disabled_tools(NEW.snapshot->'tool_policy')));
  END IF;
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.vm_preparation_hosts h WHERE
    (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)=
    (NEW.organization_id,NEW.project_id,(NEW.snapshot->>'execution_target_id')::uuid,
     nullif(current_setting('app.platform_epoch',true),'')::uuid)) THEN 'workspace_vm' ELSE 'dedicated' END INTO expected_profile;
  PERFORM 1 FROM harniqo.runtime_releases c WHERE retired_at IS NULL
    AND c.manifest->>'profile'=expected_profile AND c.manifest->>'harness'='hermes'
    AND (c.manifest->>'harness_release_id',c.manifest->>'adapter_release_id',c.manifest->>'image_digest')=
        (NEW.snapshot->>'harness_release_id',NEW.snapshot->>'adapter_release_id',NEW.snapshot->>'image_digest')
    AND harniqo.missing_features(c.manifest,required,true)='{}' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='CAPABILITY_UNSUPPORTED'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION harniqo.session_capabilities(pid uuid,sid uuid,requested text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; required text[]; doc jsonb; expected_profile text; policy jsonb; memory_mode text; disabled text[];
BEGIN
  SELECT rt.* INTO t FROM harniqo.run_targets rt JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE rt.organization_id=current_setting('app.organization_id')::uuid AND rt.principal_id=current_setting('app.principal_id')::uuid
      AND rt.project_id=pid AND rt.session_id=sid AND m.can_read;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT a.required_features INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(t.organization_id,pid,t.deployment_id) FOR SHARE;
  IF t.output_approval THEN required:=required||ARRAY['tool_approval']; END IF;
  IF t.output_approval AND t.harness='octop' THEN required:=required||ARRAY['files']; END IF;
  SELECT snapshot->>'memory_policy' INTO memory_mode FROM harniqo.deployment_configuration_revisions
    WHERE (organization_id,project_id,deployment_id,deployment_revision_id,configuration_revision_id)=
      (t.organization_id,pid,t.deployment_id,t.deployment_revision_id,t.configuration_revision_id);
  IF memory_mode='workspace' THEN required:=required||ARRAY['workspace_memory']; END IF;
  required:=ARRAY(SELECT DISTINCT f FROM unnest(required||requested||ARRAY['new_session']) f ORDER BY f);
  expected_profile:=CASE WHEN EXISTS(SELECT FROM harniqo.runner_routes rr JOIN harniqo.runner_vm_slots v USING(route_id)
      WHERE rr.session_id=sid AND v.workspace_id=t.workspace_id) THEN 'workspace_vm' ELSE 'dedicated' END;
  SELECT c.manifest,r.snapshot->'tool_policy' INTO doc,policy FROM harniqo.hermes_execution_bindings b
    LEFT JOIN harniqo.deployment_configuration_revisions r ON
      (r.organization_id,r.project_id,r.deployment_id,r.deployment_revision_id,r.configuration_revision_id)=
      (t.organization_id,pid,t.deployment_id,t.deployment_revision_id,t.configuration_revision_id)
    LEFT JOIN harniqo.legacy_runtime_links l ON (l.session_id,l.deployment_revision_id)=(sid,t.deployment_revision_id)
    JOIN harniqo.runtime_releases c ON c.retired_at IS NULL AND c.manifest->>'profile'=expected_profile
      AND c.manifest->>'harness'=t.harness AND (t.harness='hermes' OR r.deployment_revision_id IS NULL)
      AND c.manifest->>'integration_mode'='managed_native' AND c.manifest->>'harness_release_id'=b.harness_release_id::text
      AND CASE WHEN r.deployment_revision_id IS NULL THEN c.id=l.release_id ELSE
        (c.manifest->>'harness_release_id',c.manifest->>'adapter_release_id',c.manifest->>'image_digest')=
        (r.snapshot->>'harness_release_id',r.snapshot->>'adapter_release_id',r.snapshot->>'image_digest') END
    WHERE (b.organization_id,b.project_id,b.principal_id,b.execution_target_id,b.deployment_revision_id,b.workspace_id)=
      (t.organization_id,pid,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id) FOR SHARE OF c;
  disabled:=harniqo.disabled_tools(policy);
  IF memory_mode IS DISTINCT FROM 'workspace' THEN disabled:=disabled||ARRAY['workspace_memory']; END IF;
  IF t.harness IN ('openclaw','opencode','octop') AND NOT t.output_approval THEN
    disabled:=disabled||ARRAY['tool_approval'];
  END IF;
  RETURN jsonb_build_object('deployment_revision_id',t.deployment_revision_id,'release',doc,
    'required_capabilities',required,'missing',ARRAY(SELECT DISTINCT f FROM unnest(
      harniqo.missing_features(doc,required,t.accepts_files)||disabled) f WHERE f=ANY(required) ORDER BY f))
    || CASE WHEN policy IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('disabled_by_policy',disabled) END
    || CASE WHEN memory_mode IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('memory_policy',memory_mode) END;
END $$;
