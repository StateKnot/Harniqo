-- Only committed effects enter the directory. Raw rows, subjects, session
-- identifiers, client-supplied keys, provider settings and manifests stay out.
CREATE TABLE harniqo.access_changes (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  database_actor name NOT NULL DEFAULT session_user,
  actor_id uuid, kind text NOT NULL, target_id uuid NOT NULL,
  previous jsonb, current_value jsonb,
  CHECK (previous IS DISTINCT FROM current_value)
);
CREATE INDEX access_change_scope ON harniqo.access_changes(organization_id, project_id, seq DESC);
REVOKE ALL ON harniqo.access_changes FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api,harniqo_provisioner;
ALTER TABLE harniqo.access_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.access_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.access_changes TO CURRENT_USER USING (true);
CREATE TRIGGER preserve_access_changes BEFORE UPDATE OR DELETE ON harniqo.access_changes
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();

CREATE FUNCTION harniqo.change_values(row_data jsonb, fields text[]) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_object_agg(CASE WHEN field='revoked_at' THEN 'revoked' ELSE field END,
    CASE WHEN field='revoked_at' THEN to_jsonb(row_data->>field IS NOT NULL) ELSE row_data->field END)
  FROM unnest(fields) field
  WHERE field='revoked_at' OR row_data->>field IS NOT NULL
$$;
REVOKE ALL ON FUNCTION harniqo.change_values(jsonb,text[]) FROM PUBLIC;

CREATE FUNCTION harniqo.capture_access_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  prior jsonb := CASE WHEN TG_OP<>'INSERT' THEN to_jsonb(OLD) END;
  fresh jsonb := CASE WHEN TG_OP<>'DELETE' THEN to_jsonb(NEW) END;
  fields text[] := TG_ARGV[2:TG_NARGS-1];
  a jsonb := harniqo.change_values(prior,fields);
  b jsonb := harniqo.change_values(fresh,fields);
  old_org uuid := (prior->>'organization_id')::uuid;
  org uuid := (fresh->>'organization_id')::uuid;
  old_pid uuid := (prior->>'project_id')::uuid;
  pid uuid := (fresh->>'project_id')::uuid;
  old_target uuid := CASE WHEN TG_ARGV[1]='scope' THEN coalesce(old_pid,old_org) ELSE (prior->>TG_ARGV[1])::uuid END;
  target uuid := CASE WHEN TG_ARGV[1]='scope' THEN coalesce(pid,org) ELSE (fresh->>TG_ARGV[1])::uuid END;
  actor uuid;
BEGIN
  -- A provisioning or operator session may set app.principal_id to select
  -- the subject of work. It must never impersonate that member in the audit.
  IF session_user='harniqo_control' THEN
    actor:=nullif(current_setting('app.principal_id',true),'')::uuid;
  END IF;
  IF TG_OP='UPDATE' AND ((old_org,old_pid,old_target) IS DISTINCT FROM (org,pid,target)
      OR (TG_ARGV[0]='identity' AND (prior->'issuer',prior->'subject') IS DISTINCT FROM (fresh->'issuer',fresh->'subject'))) THEN
    INSERT INTO harniqo.access_changes(organization_id,project_id,actor_id,kind,target_id,previous)
      VALUES(old_org,old_pid,actor,TG_ARGV[0],old_target,a);
    a:=NULL;
  END IF;
  IF a IS DISTINCT FROM b THEN
    INSERT INTO harniqo.access_changes(organization_id,project_id,actor_id,kind,target_id,previous,current_value)
      VALUES(CASE WHEN TG_OP='DELETE' THEN old_org ELSE org END,
             CASE WHEN TG_OP='DELETE' THEN old_pid ELSE pid END,actor,TG_ARGV[0],
             CASE WHEN TG_OP='DELETE' THEN old_target ELSE target END,a,b);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION harniqo.capture_access_change() FROM PUBLIC;

CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.external_identities
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('identity','principal_id','enabled');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.team_members
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('organization_role','principal_id','authority');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.project_memberships
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('project_access','principal_id','can_read','can_submit','can_manage_deployments','can_approve');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.team_invitations
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('invitation','id','recipient','roles','state');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.deployment_configuration_state
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('deployment','deployment_id','revision','draft_option_id','published_deployment_revision_id');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.deployment_admissions
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('admission','deployment_id','mode','revision');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.deployment_configuration_options
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('option','option_id','deployment_id','enabled');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.project_configuration_templates
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('template','option_id','enabled');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.deployment_rollouts
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('rollout','id','deployment_id','option_id','state');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.mcp_installations
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('mcp_installation','installation_id','revoked_at');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.mcp_member_grants
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('mcp_grant','grant_id','principal_id','installation_id','deployment_revision_id','revoked_at');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.model_secrets
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('model_credential','secret_ref','revoked_at');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.mcp_secret_versions
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('mcp_credential','secret_ref','secret_version','revoked_at');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.budget_administrators
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('budget_access','principal_id','enabled');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.retention_grants
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('retention_access','principal_id','enabled');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.quota_history
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('quota','scope','revision');
CREATE TRIGGER audit_effect AFTER INSERT OR UPDATE OR DELETE ON harniqo.retention_history
  FOR EACH ROW EXECUTE FUNCTION harniqo.capture_access_change('retention','scope','revision');

-- NULL is the organization directory alone. No union of projects.
CREATE FUNCTION harniqo.read_changes(pid uuid, cursor_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid;
  boundary bigint;
  result jsonb;
BEGIN
  IF NOT harniqo.team_can_manage(org,pid,actor) AND NOT (
    pid IS NOT NULL AND NOT EXISTS(SELECT FROM harniqo.teams WHERE organization_id=org)
    AND EXISTS(SELECT FROM harniqo.external_identities WHERE organization_id=org AND principal_id=actor AND enabled)
    AND EXISTS(SELECT FROM harniqo.project_memberships WHERE organization_id=org AND project_id=pid
      AND principal_id=actor AND can_read AND can_manage_deployments AND can_submit AND can_approve)
  ) THEN RAISE EXCEPTION 'audit_denied' USING ERRCODE='HQ403'; END IF;
  IF cursor_id IS NOT NULL THEN
    SELECT seq INTO boundary FROM harniqo.access_changes WHERE organization_id=org
      AND project_id IS NOT DISTINCT FROM pid AND id=cursor_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'audit_cursor' USING ERRCODE='HQ400'; END IF;
  END IF;
  WITH entries AS (
    SELECT seq,id,jsonb_build_object('id',id,'actor_id',actor_id,
      'source',CASE WHEN actor_id IS NOT NULL THEN 'member'
        WHEN database_actor IN ('harniqo_control','harniqo_worker','harniqo_provisioner','harniqo_runner_api') THEN 'service'
        ELSE 'operator' END,
      'kind',kind,'target_id',target_id,'before',previous,'after',current_value,
      'recorded_at',to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) AS item
    FROM harniqo.access_changes WHERE organization_id=org
      AND (CASE WHEN pid IS NULL THEN project_id IS NULL ELSE project_id=pid END)
      AND (boundary IS NULL OR seq<boundary)
    ORDER BY seq DESC LIMIT 26
  )
  SELECT jsonb_build_object('organization_id',org,'principal_id',actor,'project_id',pid,
    'items',coalesce((SELECT jsonb_agg(item ORDER BY seq DESC) FROM
      (SELECT * FROM entries ORDER BY seq DESC LIMIT 25) visible),'[]'::jsonb),
    'next',CASE WHEN count(*)>25 THEN (array_agg(id ORDER BY seq DESC))[25] END)
  INTO result FROM entries;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION harniqo.read_changes(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.read_changes(uuid,uuid) TO harniqo_control;
