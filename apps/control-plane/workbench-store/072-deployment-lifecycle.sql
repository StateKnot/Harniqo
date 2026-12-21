-- An external service is reachable only through its own identity-bound
-- connector. Registration never acquires host or VM lifecycle authority.
CREATE TABLE harniqo.external_deployments (
  organization_id uuid NOT NULL,project_id uuid NOT NULL,deployment_id uuid NOT NULL,
  session_id uuid NOT NULL UNIQUE REFERENCES harniqo.run_targets(session_id),
  deployment_revision_id uuid NOT NULL,release_id uuid NOT NULL REFERENCES harniqo.runtime_releases(id),
  registered_by name NOT NULL DEFAULT session_user,registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,project_id,deployment_id),
  FOREIGN KEY(organization_id,project_id,deployment_id) REFERENCES harniqo.deployment_admissions
);
REVOKE ALL ON harniqo.external_deployments FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_provisioner;

CREATE FUNCTION harniqo.check_external_deployment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'immutable external connection'; END IF;
  PERFORM FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=
    (NEW.organization_id,NEW.project_id,NEW.deployment_id) FOR UPDATE;
  PERFORM FROM harniqo.run_targets t
    JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id)
    JOIN harniqo.runtime_releases c ON c.id=NEW.release_id AND c.retired_at IS NULL
    WHERE (t.organization_id,t.project_id,t.deployment_id,t.session_id,t.deployment_revision_id)=
      (NEW.organization_id,NEW.project_id,NEW.deployment_id,NEW.session_id,NEW.deployment_revision_id)
      AND t.enabled AND b.enabled AND c.manifest->>'integration_mode'='external_native'
      AND c.manifest->>'profile'='external' AND c.manifest->>'harness'=t.harness
      AND c.manifest->>'harness_release_id'=b.harness_release_id::text
      AND c.manifest->>'stop_guarantee' IN ('logical_turn','request_acknowledged','none')
      AND harniqo.missing_features(c.manifest,ARRAY['new_session'],false)='{}'
      AND NOT EXISTS(SELECT FROM harniqo.run_targets x WHERE (x.organization_id,x.project_id,x.deployment_id)=
        (t.organization_id,t.project_id,t.deployment_id) AND x.session_id<>t.session_id)
      AND NOT EXISTS(SELECT FROM harniqo.deployment_configuration_options o WHERE
        (o.organization_id,o.project_id,o.deployment_id)=(t.organization_id,t.project_id,t.deployment_id))
      AND NOT EXISTS(SELECT FROM harniqo.legacy_runtime_links WHERE session_id=t.session_id)
      AND NOT EXISTS(SELECT FROM harniqo.runner_routes WHERE session_id=t.session_id)
      AND NOT EXISTS(SELECT FROM harniqo.runs WHERE session_id=t.session_id)
    FOR SHARE OF c,b,t;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='EXTERNAL_CONNECTION_UNAVAILABLE'; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION harniqo.prevent_external_management() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid; proj uuid; dep uuid;
BEGIN
  IF TG_TABLE_NAME='run_targets' AND TG_OP='UPDATE' THEN
    IF (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.session_id,NEW.workspace_id,NEW.deployment_id,
        NEW.deployment_revision_id,NEW.configuration_revision_id,NEW.execution_target_id) IS DISTINCT FROM
       (OLD.organization_id,OLD.project_id,OLD.principal_id,OLD.session_id,OLD.workspace_id,OLD.deployment_id,
        OLD.deployment_revision_id,OLD.configuration_revision_id,OLD.execution_target_id)
       AND EXISTS(SELECT FROM harniqo.external_deployments WHERE session_id=OLD.session_id)
      THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='EXTERNAL_CONNECTION_PINNED'; END IF;
  END IF;
  IF TG_TABLE_NAME IN ('legacy_runtime_links','runner_routes') THEN
    SELECT organization_id,project_id,deployment_id INTO org,proj,dep FROM harniqo.run_targets WHERE session_id=NEW.session_id;
  ELSE org:=NEW.organization_id; proj:=NEW.project_id; dep:=NEW.deployment_id; END IF;
  PERFORM FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=(org,proj,dep) FOR SHARE;
  IF TG_TABLE_NAME='run_targets' THEN
    IF EXISTS(SELECT FROM harniqo.external_deployments WHERE (organization_id,project_id,deployment_id)=(org,proj,dep)
      AND (session_id,deployment_revision_id)=(NEW.session_id,NEW.deployment_revision_id)) THEN RETURN NEW; END IF;
  END IF;
  IF EXISTS(SELECT FROM harniqo.external_deployments WHERE (organization_id,project_id,deployment_id)=(org,proj,dep))
    THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='EXTERNAL_CONNECTION_ONLY'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.check_external_deployment(),harniqo.prevent_external_management() FROM PUBLIC;
CREATE TRIGGER protect_external BEFORE INSERT OR UPDATE OR DELETE ON harniqo.external_deployments
  FOR EACH ROW EXECUTE FUNCTION harniqo.check_external_deployment();
CREATE TRIGGER managed_options_only BEFORE INSERT OR UPDATE ON harniqo.deployment_configuration_options
  FOR EACH ROW EXECUTE FUNCTION harniqo.prevent_external_management();
CREATE TRIGGER managed_route_only BEFORE INSERT OR UPDATE OF session_id ON harniqo.runner_routes
  FOR EACH ROW EXECUTE FUNCTION harniqo.prevent_external_management();
CREATE TRIGGER managed_link_only BEFORE INSERT OR UPDATE ON harniqo.legacy_runtime_links
  FOR EACH ROW EXECUTE FUNCTION harniqo.prevent_external_management();
CREATE TRIGGER separate_external_session BEFORE INSERT OR UPDATE OF organization_id,project_id,principal_id,
  session_id,workspace_id,deployment_id,deployment_revision_id,configuration_revision_id,execution_target_id ON harniqo.run_targets
  FOR EACH ROW EXECUTE FUNCTION harniqo.prevent_external_management();

-- Preserve the installed adapter's exact native version and feature checks.
-- A provider-owned service cannot promise host termination or VM-only tools.
CREATE OR REPLACE FUNCTION harniqo.missing_features(doc jsonb,features text[],files_enabled boolean) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT ARRAY(SELECT DISTINCT f FROM unnest(features) f WHERE
    doc IS NULL OR coalesce(doc->>'harness','') NOT IN ('hermes','openclaw','opencode','octop')
    OR (doc->>'harness'='openclaw' AND (
      coalesce(doc->>'profile','') NOT IN ('dedicated','external') OR doc->>'harness_version' IS DISTINCT FROM '2026.10.8'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad'
      OR f IN ('clarification','strong_stop')))
    OR (doc->>'harness'='octop' AND (
      coalesce(doc->>'profile','') NOT IN ('dedicated','external') OR doc->>'harness_version' IS DISTINCT FROM '1.0.3b1'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:8dbb51439f4ff7597352035e30e7d0099e3ba6e143fd538c9a2f4a4cd0f932c7'
      OR f NOT IN ('new_session','native_resume','files','tool_approval','usage')))
    OR (doc->>'harness'='opencode' AND (
      coalesce(doc->>'profile','') NOT IN ('dedicated','external') OR doc->>'harness_version' IS DISTINCT FROM '1.19.5'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c'
      OR f NOT IN ('new_session','native_resume','usage','tool_approval','files')))
    OR NOT coalesce(((doc->>'integration_mode'='managed_native' AND doc->>'profile' IN ('dedicated','workspace_vm'))
      OR (doc->>'integration_mode'='external_native' AND doc->>'profile'='external'
        AND f NOT IN ('strong_stop','workspace_memory','mcp_tools'))),false)
    OR doc->>'stage' NOT IN ('stable','preview')
    OR doc->'features'->(CASE WHEN f='strong_stop' THEN 'reliable_stop' ELSE f END)->>'status' IS DISTINCT FROM 'supported'
    OR (f='strong_stop' AND doc->>'stop_guarantee' NOT IN ('process_tree','workspace_vm'))
    OR (f='files' AND NOT files_enabled) ORDER BY f)
$$;

ALTER FUNCTION harniqo.session_capabilities(uuid,uuid,text[]) RENAME TO managed_session_capabilities;
CREATE FUNCTION harniqo.session_capabilities(pid uuid,sid uuid,requested text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; x harniqo.external_deployments; doc jsonb; required text[]; disabled text[];
BEGIN
  SELECT * INTO x FROM harniqo.external_deployments WHERE session_id=sid;
  IF NOT FOUND THEN RETURN harniqo.managed_session_capabilities(pid,sid,requested); END IF;
  SELECT rt.* INTO t FROM harniqo.run_targets rt JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE rt.organization_id=current_setting('app.organization_id')::uuid AND rt.principal_id=current_setting('app.principal_id')::uuid
      AND rt.project_id=pid AND rt.session_id=sid AND rt.deployment_id=x.deployment_id
      AND rt.deployment_revision_id=x.deployment_revision_id AND m.can_read;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT a.required_features INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(t.organization_id,pid,t.deployment_id) FOR SHARE;
  IF t.output_approval THEN required:=required||ARRAY['tool_approval']; END IF;
  IF t.output_approval AND t.harness='octop' THEN required:=required||ARRAY['files']; END IF;
  required:=ARRAY(SELECT DISTINCT f FROM unnest(required||requested||ARRAY['new_session']) f ORDER BY f);
  disabled:=ARRAY['workspace_memory','mcp_tools'];
  IF t.harness IN ('openclaw','opencode','octop') AND NOT t.output_approval THEN
    disabled:=disabled||ARRAY['tool_approval'];
  END IF;
  SELECT c.manifest INTO doc FROM harniqo.runtime_releases c JOIN harniqo.hermes_execution_bindings b
    ON c.manifest->>'harness_release_id'=b.harness_release_id::text
    WHERE c.id=x.release_id AND c.retired_at IS NULL AND c.manifest->>'harness'=t.harness
      AND (b.organization_id,b.project_id,b.principal_id,b.execution_target_id,b.deployment_revision_id,b.workspace_id)=
      (t.organization_id,pid,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id) FOR SHARE OF c;
  RETURN jsonb_build_object('deployment_revision_id',t.deployment_revision_id,'release',doc,'disabled_by_policy',disabled,
    'required_capabilities',required,'missing',ARRAY(SELECT DISTINCT f FROM unnest(
      harniqo.missing_features(doc,required,t.accepts_files)||disabled) f WHERE f=ANY(required) ORDER BY f));
END $$;
REVOKE ALL ON FUNCTION harniqo.session_capabilities(uuid,uuid,text[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION harniqo.managed_session_capabilities(uuid,uuid,text[]) FROM harniqo_control;
GRANT EXECUTE ON FUNCTION harniqo.session_capabilities(uuid,uuid,text[]) TO harniqo_control;

-- Manager-only, one statement snapshot. Do not enumerate other members'
-- identities, sessions, workspaces, credentials or Run payloads.
CREATE FUNCTION harniqo.deployment_lifecycle(proj uuid,dep uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid;
  result jsonb;
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
    AND can_read AND can_manage_deployments) THEN RETURN '{"error":"FORBIDDEN"}'; END IF;
  WITH targets AS MATERIALIZED (
    SELECT t.session_id,t.enabled,t.deployment_revision_id,t.harness,b.ready_until,b.platform_epoch,b.enabled AS bound,b.harness_release_id,
      l.release_id FROM harniqo.run_targets t
      LEFT JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id)
      LEFT JOIN harniqo.legacy_runtime_links l USING(session_id,deployment_revision_id)
      WHERE (t.organization_id,t.project_id,t.deployment_id)=(org,proj,dep)
  )
  SELECT jsonb_build_object('deployment_id',dep,'kind',CASE WHEN x.session_id IS NULL THEN 'managed' ELSE 'external' END,
    'mode',a.mode,'revision',a.revision,
    'deployment_revision_id',coalesce(x.deployment_revision_id,s.published_deployment_revision_id),
    'external_release_id',x.release_id,
    'active_runs',(SELECT count(*) FROM harniqo.runs r JOIN targets t USING(session_id) WHERE r.ended_at IS NULL),
    'unreleased_attempts',(SELECT count(*) FROM harniqo.hermes_attempts h JOIN harniqo.runs r ON r.id=h.run_id
       JOIN targets t USING(session_id) WHERE h.released_at IS NULL),
    'enabled_targets',(SELECT count(*) FROM targets WHERE enabled),
    'ready_targets',CASE WHEN v.deployment_revision_id IS NOT NULL THEN
       (SELECT count(*) FROM harniqo.ready_configuration_targets(org,proj,dep,v.deployment_revision_id,
         v.configuration_revision_id,v.configuration_sha256,epoch))
      ELSE (SELECT count(*) FROM targets t JOIN harniqo.runtime_releases c ON c.id=coalesce(x.release_id,t.release_id)
        WHERE t.enabled AND t.bound AND t.platform_epoch=epoch AND t.ready_until>statement_timestamp()
          AND c.retired_at IS NULL AND c.manifest->>'stage'<>'incompatible'
          AND c.manifest->>'harness'=t.harness AND c.manifest->>'harness_release_id'=t.harness_release_id::text) END,
    'checked_at',to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
    INTO result FROM harniqo.deployment_admissions a
      LEFT JOIN harniqo.external_deployments x USING(organization_id,project_id,deployment_id)
      LEFT JOIN harniqo.deployment_configuration_state s USING(organization_id,project_id,deployment_id)
      LEFT JOIN harniqo.deployment_configuration_revisions v ON v.deployment_revision_id=s.published_deployment_revision_id
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(org,proj,dep);
  RETURN coalesce(result,'{"error":"NOT_FOUND"}');
END $$;
REVOKE ALL ON FUNCTION harniqo.deployment_lifecycle(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.deployment_lifecycle(uuid,uuid,uuid) TO harniqo_control;

CREATE FUNCTION harniqo.is_external_deployment(proj uuid,dep uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT FROM harniqo.external_deployments x JOIN harniqo.project_memberships m USING(organization_id,project_id)
    WHERE (x.organization_id,x.project_id,x.deployment_id,m.principal_id)=
      (current_setting('app.organization_id')::uuid,proj,dep,current_setting('app.principal_id')::uuid)
      AND m.can_read AND m.can_manage_deployments)
$$;
REVOKE ALL ON FUNCTION harniqo.is_external_deployment(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.is_external_deployment(uuid,uuid) TO harniqo_control;
