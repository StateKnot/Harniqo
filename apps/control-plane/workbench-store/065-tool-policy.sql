-- Absent policies retain the byte-for-byte v1 snapshot and digest of existing deployments.
ALTER TABLE harniqo.deployment_configuration_options ADD COLUMN tool_policy jsonb
  CHECK (tool_policy IS NULL OR (jsonb_typeof(tool_policy)='object'
    AND tool_policy ?& ARRAY['read_inputs','write_output','clarify']
    AND tool_policy - ARRAY['read_inputs','write_output','clarify']='{}'::jsonb
    AND jsonb_typeof(tool_policy->'read_inputs')='boolean'
    AND jsonb_typeof(tool_policy->'clarify')='boolean'
    AND tool_policy->'write_output' IN ('"disabled"'::jsonb,'"approval"'::jsonb)));

CREATE FUNCTION harniqo.disabled_tools(policy jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN policy->>'read_inputs'='false' THEN 'files' END,
    CASE WHEN policy->>'write_output'='disabled' THEN 'tool_approval' END,
    CASE WHEN policy->>'clarify'='false' THEN 'clarification' END],NULL)
$$;
REVOKE ALL ON FUNCTION harniqo.disabled_tools(jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION harniqo.configuration_option_snapshot(o harniqo.deployment_configuration_options) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $function$
    SELECT jsonb_build_object(
        'option_id',o.option_id,'execution_target_id',o.execution_target_id,'harness_release_id',o.harness_release_id,
        'adapter_release_id',o.adapter_release_id,'image_digest',o.image_digest,'model',o.model,
        'endpoint_ref',o.endpoint_ref,'secret_ref',o.secret_ref,'budget_policy_id',o.budget_policy_id,
        'limits',jsonb_build_object('vcpus',o.vcpus,'memory_mib',o.memory_mib,'disk_mib',o.disk_mib,
            'wall_time_seconds',o.wall_time_seconds,'max_output_bytes',o.max_output_bytes))
    || CASE WHEN o.tool_policy IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('tool_policy',o.tool_policy) END
$function$;

CREATE OR REPLACE FUNCTION harniqo.configuration_digest(o harniqo.deployment_configuration_options) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $function$
    SELECT encode(sha256(convert_to(concat_ws(chr(10),
        CASE WHEN o.tool_policy IS NULL THEN 'harniqo.configuration.v1' ELSE 'harniqo.configuration.v2' END,o.organization_id,o.project_id,
        o.deployment_id,o.option_id,o.execution_target_id,o.harness_release_id,o.adapter_release_id,o.image_digest,
        o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,o.vcpus,o.memory_mib,o.disk_mib,
        o.wall_time_seconds,o.max_output_bytes,
        o.tool_policy->>'read_inputs',o.tool_policy->>'write_output',o.tool_policy->>'clarify'),'UTF8')),'hex')
$function$;

CREATE OR REPLACE FUNCTION harniqo.import_deployment_template(t harniqo.project_configuration_templates,dep uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE o harniqo.deployment_configuration_options;
BEGIN
  o:=jsonb_populate_record(NULL::harniqo.deployment_configuration_options,t.snapshot || (t.snapshot->'limits'));
  INSERT INTO harniqo.deployment_configuration_options AS existing
    (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
     image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes,tool_policy,project_template_id)
    VALUES(t.organization_id,t.project_id,dep,t.option_id,o.execution_target_id,o.harness_release_id,o.adapter_release_id,
      o.image_digest,o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,o.vcpus,o.memory_mib,o.disk_mib,o.wall_time_seconds,o.max_output_bytes,o.tool_policy,t.option_id)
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
DECLARE t harniqo.run_targets; required text[]; doc jsonb; expected_profile text; policy jsonb;
BEGIN
  SELECT rt.* INTO t FROM harniqo.run_targets rt JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE rt.organization_id=current_setting('app.organization_id')::uuid AND rt.principal_id=current_setting('app.principal_id')::uuid
      AND rt.project_id=pid AND rt.session_id=sid AND m.can_read;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT a.required_features INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(t.organization_id,pid,t.deployment_id) FOR SHARE;
  IF t.output_approval THEN required:=required||ARRAY['tool_approval']; END IF;
  IF t.output_approval AND t.harness='octop' THEN required:=required||ARRAY['files']; END IF;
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
  IF t.harness IN ('openclaw','opencode','octop') AND NOT t.output_approval AND 'tool_approval'=ANY(required) THEN
    RETURN jsonb_build_object('deployment_revision_id',t.deployment_revision_id,'release',doc,
      'required_capabilities',required,'missing',ARRAY(SELECT DISTINCT f FROM unnest(
        harniqo.missing_features(doc,required,t.accepts_files)||ARRAY['tool_approval']) f ORDER BY f));
  END IF;
  RETURN jsonb_build_object('deployment_revision_id',t.deployment_revision_id,'release',doc,
    'required_capabilities',required,'missing',ARRAY(SELECT DISTINCT f FROM unnest(
      harniqo.missing_features(doc,required,t.accepts_files)||harniqo.disabled_tools(policy)) f
      WHERE f=ANY(required) ORDER BY f))
    || CASE WHEN policy IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('disabled_by_policy',harniqo.disabled_tools(policy)) END;
END $$;

-- A later heartbeat cannot advertise input access forbidden by the pinned revision.
CREATE FUNCTION harniqo.enforce_input_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NEW.accepts_files AND EXISTS (SELECT FROM harniqo.deployment_configuration_revisions r
    WHERE r.deployment_revision_id=NEW.deployment_revision_id AND r.snapshot->'tool_policy'->>'read_inputs'='false')
  THEN NEW.accepts_files:=false; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.enforce_input_policy() FROM PUBLIC;
CREATE TRIGGER enforce_input_policy BEFORE INSERT OR UPDATE OF accepts_files,deployment_revision_id ON harniqo.run_targets
  FOR EACH ROW EXECUTE FUNCTION harniqo.enforce_input_policy();
