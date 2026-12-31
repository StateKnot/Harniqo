ALTER TABLE harniqo.run_targets DROP CONSTRAINT approval_harness,
  ADD CONSTRAINT approval_harness CHECK (NOT output_approval OR harness IN ('openclaw','opencode','octop')),
  ADD CONSTRAINT octop_file_profile CHECK (harness<>'octop' OR NOT accepts_files OR output_approval);

CREATE OR REPLACE FUNCTION harniqo.missing_features(doc jsonb,features text[],files_enabled boolean) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT ARRAY(SELECT DISTINCT f FROM unnest(features) f WHERE
    doc IS NULL OR coalesce(doc->>'harness','') NOT IN ('hermes','openclaw','opencode','octop')
    OR (doc->>'harness'='openclaw' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '2026.10.8'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad'
      OR f IN ('clarification','strong_stop')))
    OR (doc->>'harness'='octop' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '1.0.3b1'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:8dbb51439f4ff7597352035e30e7d0099e3ba6e143fd538c9a2f4a4cd0f932c7'
      OR f NOT IN ('new_session','native_resume','files','tool_approval')))
    OR (doc->>'harness'='opencode' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '1.19.5'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c'
      OR f NOT IN ('new_session','native_resume','usage','tool_approval','files')))
    OR doc->>'integration_mode' IS DISTINCT FROM 'managed_native'
    OR doc->>'stage' NOT IN ('stable','preview')
    OR doc->'features'->(CASE WHEN f='strong_stop' THEN 'reliable_stop' ELSE f END)->>'status' IS DISTINCT FROM 'supported'
    OR (f='strong_stop' AND doc->>'stop_guarantee' NOT IN ('process_tree','workspace_vm'))
    OR (f='files' AND NOT files_enabled) ORDER BY f)
$$;

CREATE OR REPLACE FUNCTION harniqo.session_capabilities(pid uuid,sid uuid,requested text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; required text[]; doc jsonb; expected_profile text;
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
  SELECT c.manifest INTO doc FROM harniqo.hermes_execution_bindings b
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
    'required_capabilities',required,'missing',harniqo.missing_features(doc,required,t.accepts_files));
END $$;
