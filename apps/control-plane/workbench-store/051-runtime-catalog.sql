-- Global, non-secret, operator-verified manifests. Only the migrator can
-- import or retire a declaration. Never replace the evidence of an old Run.
CREATE TABLE harniqo.runtime_releases (
  id uuid PRIMARY KEY, manifest jsonb NOT NULL, retired_at timestamptz,
  CHECK (manifest->>'id'=id::text)
);
CREATE UNIQUE INDEX active_runtime_version ON harniqo.runtime_releases
  ((manifest->>'harness_release_id'),(manifest->>'adapter_release_id'),(manifest->>'image_digest'),
   (manifest->>'integration_mode'),(manifest->>'profile')) WHERE retired_at IS NULL;
CREATE TABLE harniqo.legacy_runtime_links (
  session_id uuid PRIMARY KEY REFERENCES harniqo.run_targets(session_id),
  deployment_revision_id uuid NOT NULL, release_id uuid NOT NULL REFERENCES harniqo.runtime_releases
);
ALTER TABLE harniqo.deployment_admissions ADD COLUMN required_features text[] NOT NULL DEFAULT '{}'
  CHECK (required_features <@ ARRAY['new_session','native_resume','tool_approval','clarification','files','strong_stop','usage']);
ALTER TABLE harniqo.runs DROP CONSTRAINT runs_required_capabilities_check,
  ADD CHECK (required_capabilities <@ ARRAY['new_session','native_resume','tool_approval','clarification','files','strong_stop','usage']),
  ADD COLUMN runtime_release_id uuid REFERENCES harniqo.runtime_releases;
REVOKE ALL ON harniqo.runtime_releases,harniqo.legacy_runtime_links FROM PUBLIC;
GRANT SELECT ON harniqo.runtime_releases TO harniqo_control;

-- Only an installed adapter may admit work. Other releases are browsable.
CREATE FUNCTION harniqo.missing_features(doc jsonb,features text[],files_enabled boolean) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT ARRAY(SELECT DISTINCT f FROM unnest(features) f WHERE
    doc IS NULL OR doc->>'harness' IS DISTINCT FROM 'hermes'
    OR doc->>'integration_mode' IS DISTINCT FROM 'managed_native'
    OR doc->>'stage' NOT IN ('stable','preview')
    OR doc->'features'->(CASE WHEN f='strong_stop' THEN 'reliable_stop' ELSE f END)->>'status' IS DISTINCT FROM 'supported'
    OR (f='strong_stop' AND doc->>'stop_guarantee' NOT IN ('process_tree','workspace_vm'))
    OR (f='files' AND NOT files_enabled) ORDER BY f)
$$;

CREATE FUNCTION harniqo.check_release_publish() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE required text[]; expected_profile text;
BEGIN
  SELECT a.required_features||ARRAY['new_session'] INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(NEW.organization_id,NEW.project_id,NEW.deployment_id);
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.vm_preparation_hosts h WHERE
    (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)=
    (NEW.organization_id,NEW.project_id,(NEW.snapshot->>'execution_target_id')::uuid,
     nullif(current_setting('app.platform_epoch',true),'')::uuid)) THEN 'workspace_vm' ELSE 'dedicated' END INTO expected_profile;
  PERFORM 1 FROM harniqo.runtime_releases c WHERE retired_at IS NULL
    AND c.manifest->>'profile'=expected_profile
    AND (c.manifest->>'harness_release_id',c.manifest->>'adapter_release_id',c.manifest->>'image_digest')=
        (NEW.snapshot->>'harness_release_id',NEW.snapshot->>'adapter_release_id',NEW.snapshot->>'image_digest')
    AND harniqo.missing_features(c.manifest,required,true)='{}' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='CAPABILITY_UNSUPPORTED'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_release_publish BEFORE INSERT ON harniqo.deployment_configuration_revisions
  FOR EACH ROW EXECUTE FUNCTION harniqo.check_release_publish();

CREATE FUNCTION harniqo.session_capabilities(pid uuid,sid uuid,requested text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; required text[]; doc jsonb; expected_profile text;
BEGIN
  SELECT rt.* INTO t FROM harniqo.run_targets rt JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE rt.organization_id=current_setting('app.organization_id')::uuid AND rt.principal_id=current_setting('app.principal_id')::uuid
      AND rt.project_id=pid AND rt.session_id=sid AND m.can_read;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT a.required_features INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(t.organization_id,pid,t.deployment_id) FOR SHARE;
  required:=ARRAY(SELECT DISTINCT f FROM unnest(required||requested||ARRAY['new_session']) f ORDER BY f);
  expected_profile:=CASE WHEN EXISTS(SELECT FROM harniqo.runner_routes rr JOIN harniqo.runner_vm_slots v USING(route_id)
      WHERE rr.session_id=sid AND v.workspace_id=t.workspace_id) THEN 'workspace_vm' ELSE 'dedicated' END;
  SELECT c.manifest INTO doc FROM harniqo.hermes_execution_bindings b
    LEFT JOIN harniqo.deployment_configuration_revisions r ON
      (r.organization_id,r.project_id,r.deployment_id,r.deployment_revision_id,r.configuration_revision_id)=
      (t.organization_id,pid,t.deployment_id,t.deployment_revision_id,t.configuration_revision_id)
    LEFT JOIN harniqo.legacy_runtime_links l ON (l.session_id,l.deployment_revision_id)=(sid,t.deployment_revision_id)
    JOIN harniqo.runtime_releases c ON c.retired_at IS NULL AND c.manifest->>'profile'=expected_profile
      AND c.manifest->>'integration_mode'='managed_native' AND c.manifest->>'harness_release_id'=b.harness_release_id::text
      AND CASE WHEN r.deployment_revision_id IS NULL THEN c.id=l.release_id ELSE
        (c.manifest->>'harness_release_id',c.manifest->>'adapter_release_id',c.manifest->>'image_digest')=
        (r.snapshot->>'harness_release_id',r.snapshot->>'adapter_release_id',r.snapshot->>'image_digest') END
    WHERE (b.organization_id,b.project_id,b.principal_id,b.execution_target_id,b.deployment_revision_id,b.workspace_id)=
      (t.organization_id,pid,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id) FOR SHARE OF c;
  RETURN jsonb_build_object('deployment_revision_id',t.deployment_revision_id,'release',doc,
    'required_capabilities',required,'missing',harniqo.missing_features(doc,required,t.accepts_files));
END $$;

CREATE FUNCTION harniqo.pin_runtime_release() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE needs text[]:=NEW.required_capabilities; resolved jsonb;
BEGIN
  IF EXISTS (SELECT FROM harniqo.input_snapshot_files f WHERE
    (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.input_snapshot_id))
    THEN needs:=needs||ARRAY['files']; END IF;
  resolved:=harniqo.session_capabilities(NEW.project_id,NEW.session_id,needs);
  IF resolved->'missing' IS DISTINCT FROM '[]'::jsonb OR resolved->'release'->>'id' IS NULL THEN
    RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='CAPABILITY_UNSUPPORTED';
  END IF;
  NEW.runtime_release_id:=(resolved->'release'->>'id')::uuid;
  NEW.required_capabilities:=ARRAY(SELECT jsonb_array_elements_text(resolved->'required_capabilities'));
  RETURN NEW;
END $$;
-- Run after configuration and transport selection, before queue allocation.
CREATE TRIGGER verify_runtime BEFORE INSERT ON harniqo.runs FOR EACH ROW
  WHEN (NEW.ended_at IS NULL) EXECUTE FUNCTION harniqo.pin_runtime_release();
REVOKE ALL ON FUNCTION harniqo.check_release_publish(),harniqo.pin_runtime_release(),
  harniqo.missing_features(jsonb,text[],boolean),harniqo.session_capabilities(uuid,uuid,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.session_capabilities(uuid,uuid,text[]) TO harniqo_control;
