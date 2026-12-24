-- Keep the managed resolver from 069 (renamed in 072) and its restricted grants.
-- A pre-bound target can disable approvals even without a configuration snapshot.
-- Show this restriction before a member requests the optional capability.
CREATE OR REPLACE FUNCTION harniqo.managed_session_capabilities(pid uuid,sid uuid,requested text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; required text[]; doc jsonb; expected_profile text; policy jsonb; memory_mode text; pins jsonb; skills jsonb; disabled text[];
BEGIN
  SELECT rt.* INTO t FROM harniqo.run_targets rt JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE rt.organization_id=current_setting('app.organization_id')::uuid AND rt.principal_id=current_setting('app.principal_id')::uuid
      AND rt.project_id=pid AND rt.session_id=sid AND m.can_read;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT a.required_features INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(t.organization_id,pid,t.deployment_id) FOR SHARE;
  IF t.output_approval THEN required:=required||ARRAY['tool_approval']; END IF;
  IF t.output_approval AND t.harness='octop' THEN required:=required||ARRAY['files']; END IF;
  SELECT snapshot->>'memory_policy',snapshot->'mcp',snapshot->'skills' INTO memory_mode,pins,skills FROM harniqo.deployment_configuration_revisions
    WHERE (organization_id,project_id,deployment_id,deployment_revision_id,configuration_revision_id)=
      (t.organization_id,pid,t.deployment_id,t.deployment_revision_id,t.configuration_revision_id);
  IF pins IS NOT NULL THEN required:=required||ARRAY['mcp_tools']; END IF;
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
  IF pins IS NULL OR expected_profile<>'workspace_vm' OR NOT harniqo.active_mcp_pins(t.organization_id,pid,pins,skills) THEN
    disabled:=disabled||ARRAY['mcp_tools'];
  END IF;
  IF memory_mode IS DISTINCT FROM 'workspace' THEN disabled:=disabled||ARRAY['workspace_memory']; END IF;
  IF t.harness IN ('openclaw','opencode','octop') AND NOT t.output_approval THEN
    disabled:=disabled||ARRAY['tool_approval'];
  END IF;
  RETURN jsonb_build_object('deployment_revision_id',t.deployment_revision_id,'release',doc,
    'required_capabilities',required,'missing',ARRAY(SELECT DISTINCT f FROM unnest(
      harniqo.missing_features(doc,required,t.accepts_files)||disabled) f WHERE f=ANY(required) ORDER BY f))
    || CASE WHEN policy IS NULL AND NOT ('tool_approval'=ANY(disabled)) THEN '{}'::jsonb
            ELSE jsonb_build_object('disabled_by_policy',disabled) END
    || CASE WHEN pins IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('mcp',pins) END
    || CASE WHEN memory_mode IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('memory_policy',memory_mode) END;
END $$;
