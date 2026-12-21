-- Only immutable, reviewed metadata. Neither the URL nor an upstream token belongs here.
CREATE TABLE harniqo.mcp_installations (
  organization_id uuid NOT NULL, project_id uuid NOT NULL,
  installation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 COLLATE "C" ~ '^[0-9a-f]{64}$'),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest)='object'
    AND manifest ?& ARRAY['name','version','endpoint_ref','secret_ref','secret_version','route_sha256','protocol','tools','skills','manifest_sha256']
    AND manifest - ARRAY['name','version','endpoint_ref','secret_ref','secret_version','route_sha256','protocol','tools','skills','manifest_sha256']='{}'
    AND manifest->>'manifest_sha256'=manifest_sha256 AND manifest->>'protocol'='2025-11-25'
    AND jsonb_array_length(manifest->'tools') BETWEEN 1 AND 32 AND jsonb_array_length(manifest->'skills') BETWEEN 0 AND 8),
  verified_at timestamptz NOT NULL DEFAULT statement_timestamp(), verified_by name NOT NULL DEFAULT session_user,
  revoked_at timestamptz, revoked_by name, CHECK ((revoked_at IS NULL)=(revoked_by IS NULL)),
  PRIMARY KEY(organization_id,project_id,installation_id),
  UNIQUE(organization_id,project_id,manifest_sha256)
);
REVOKE ALL ON harniqo.mcp_installations FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_provisioner;

CREATE FUNCTION harniqo.check_mcp_installation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.manifest->'skills'<>'[]' THEN
      PERFORM harniqo.skill_documents(NEW.organization_id,NEW.project_id,NEW.manifest->'skills');
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' AND (to_jsonb(NEW)-'revoked_at'-'revoked_by')=(to_jsonb(OLD)-'revoked_at'-'revoked_by')
    AND NEW.revoked_at IS NOT NULL AND (OLD.revoked_at IS NULL OR NEW=OLD) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'immutable MCP installation';
END $$;
REVOKE ALL ON FUNCTION harniqo.check_mcp_installation() FROM PUBLIC;
CREATE TRIGGER immutable_mcp BEFORE INSERT OR UPDATE OR DELETE ON harniqo.mcp_installations
  FOR EACH ROW EXECUTE FUNCTION harniqo.check_mcp_installation();

CREATE FUNCTION harniqo.list_mcp_installations(proj uuid,after_id uuid,page_size integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  items jsonb;
BEGIN
  IF page_size IS NULL OR page_size NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  IF NOT EXISTS(SELECT FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
      AND can_read AND can_manage_deployments) THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  SELECT coalesce(jsonb_agg(manifest||jsonb_build_object('installation_id',installation_id,
    'verified_at',to_char(verified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'revoked_at',to_char(revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ORDER BY installation_id),'[]') INTO items
    FROM (SELECT installation_id,manifest,verified_at,revoked_at FROM harniqo.mcp_installations
      WHERE (organization_id,project_id)=(org,proj) AND (after_id IS NULL OR installation_id>after_id)
      ORDER BY installation_id LIMIT page_size+1) page;
  RETURN jsonb_build_object('installations',items-page_size,
    'next_cursor',CASE WHEN jsonb_array_length(items)>page_size THEN items->(page_size-1)->>'installation_id' END);
END $$;
REVOKE ALL ON FUNCTION harniqo.list_mcp_installations(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.list_mcp_installations(uuid,uuid,integer) TO harniqo_control;
