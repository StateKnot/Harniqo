-- An installation is a reviewed tool set. Several sets can share one
-- credential version, including sets provisioned after the initial install.
CREATE TABLE harniqo.mcp_secret_versions (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, secret_ref uuid NOT NULL,
  secret_version bigint NOT NULL CHECK (secret_version BETWEEN 1 AND 9007199254740991),
  revoked_at timestamptz, revoked_by uuid, request_key text, expected_revision text, source_installation uuid,
  PRIMARY KEY (organization_id,project_id,secret_ref,secret_version),
  UNIQUE (organization_id,project_id,revoked_by,request_key),
  CHECK (num_nonnulls(revoked_at,revoked_by,request_key,expected_revision,source_installation) IN (0,5))
);
REVOKE ALL ON harniqo.mcp_secret_versions FROM PUBLIC;
ALTER TABLE harniqo.mcp_secret_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.mcp_secret_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.mcp_secret_versions TO CURRENT_USER USING (true);

INSERT INTO harniqo.mcp_secret_versions(organization_id,project_id,secret_ref,secret_version)
  SELECT DISTINCT organization_id,project_id,(manifest->>'secret_ref')::uuid,(manifest->>'secret_version')::bigint
  FROM harniqo.mcp_installations;
CREATE INDEX mcp_version_bindings ON harniqo.mcp_installations
  (organization_id,project_id,((manifest->>'secret_ref')::uuid),((manifest->>'secret_version')::bigint));

CREATE FUNCTION harniqo.bind_mcp_secret_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  -- Share the revoker's row lock even on a retry with a different manifest.
  INSERT INTO harniqo.mcp_secret_versions AS s(organization_id,project_id,secret_ref,secret_version)
    VALUES(NEW.organization_id,NEW.project_id,(NEW.manifest->>'secret_ref')::uuid,(NEW.manifest->>'secret_version')::bigint)
    ON CONFLICT (organization_id,project_id,secret_ref,secret_version) DO UPDATE SET secret_ref=excluded.secret_ref
      WHERE s.revoked_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='HQ123',MESSAGE='MCP_SECRET_REVOKED'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.bind_mcp_secret_version() FROM PUBLIC;
CREATE TRIGGER bind_mcp_secret_version BEFORE INSERT ON harniqo.mcp_installations
  FOR EACH ROW EXECUTE FUNCTION harniqo.bind_mcp_secret_version();

-- Include options which still pin an individually retired installation.
-- Only counts and an opaque revision leave the database.
CREATE FUNCTION harniqo.mcp_secret_links(s harniqo.mcp_secret_versions)
RETURNS TABLE(kind text,id uuid,dep uuid)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  WITH pins AS MATERIALIZED (
    SELECT installation_id,revoked_at FROM harniqo.mcp_installations
    WHERE (organization_id,project_id,(manifest->>'secret_ref')::uuid,(manifest->>'secret_version')::bigint)=
      (s.organization_id,s.project_id,s.secret_ref,s.secret_version)
  )
  SELECT 'installation',installation_id,NULL::uuid FROM pins WHERE revoked_at IS NULL
  UNION ALL
  SELECT 'grant',grant_id,NULL::uuid FROM harniqo.mcp_member_grants g JOIN pins USING(installation_id)
    WHERE (g.organization_id,g.project_id)=(s.organization_id,s.project_id) AND g.revoked_at IS NULL
  UNION ALL
  SELECT 'option',option_id,deployment_id FROM harniqo.deployment_configuration_options
    WHERE (organization_id,project_id)=(s.organization_id,s.project_id) AND enabled AND mcp IS NOT NULL
      AND EXISTS (SELECT FROM jsonb_array_elements(mcp) p JOIN pins ON installation_id=(p->>'installation_id')::uuid)
  UNION ALL
  SELECT 'template',option_id,NULL::uuid FROM harniqo.project_configuration_templates
    WHERE (organization_id,project_id)=(s.organization_id,s.project_id) AND enabled AND snapshot ? 'mcp'
      AND EXISTS (SELECT FROM jsonb_array_elements(snapshot->'mcp') p JOIN pins ON installation_id=(p->>'installation_id')::uuid)
$$;

CREATE FUNCTION harniqo.mcp_secret_info(s harniqo.mcp_secret_versions) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('secret_ref',s.secret_ref,'secret_version',s.secret_version,'revoked',s.revoked_at IS NOT NULL,
    'installations',count(*) FILTER (WHERE kind='installation'),'grants',count(*) FILTER (WHERE kind='grant'),
    'options',count(*) FILTER (WHERE kind='option'),'templates',count(*) FILTER (WHERE kind='template'),
    'deployments',count(DISTINCT dep),
    'revision',encode(sha256(convert_to(jsonb_build_array(s.organization_id,s.project_id,s.secret_ref,s.secret_version,
      s.revoked_at IS NOT NULL,jsonb_agg(jsonb_build_array(kind,id,dep) ORDER BY kind,id,dep))::text,'UTF8')),'hex'))
    FROM harniqo.mcp_secret_links(s)
$$;
REVOKE ALL ON FUNCTION harniqo.mcp_secret_links(harniqo.mcp_secret_versions),
  harniqo.mcp_secret_info(harniqo.mcp_secret_versions) FROM PUBLIC;

CREATE FUNCTION harniqo.manage_mcp_secret(proj uuid,installation uuid,k text,expected text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  s harniqo.mcp_secret_versions;
  ref uuid; ver bigint;
BEGIN
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
    AND can_read AND can_manage_deployments FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  SELECT (manifest->>'secret_ref')::uuid,(manifest->>'secret_version')::bigint INTO ref,ver
    FROM harniqo.mcp_installations WHERE (organization_id,project_id,installation_id)=(org,proj,installation);
  IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  IF k IS NULL AND expected IS NULL THEN
    RETURN (SELECT harniqo.mcp_secret_info(v) FROM harniqo.mcp_secret_versions v
      WHERE (organization_id,project_id,secret_ref,secret_version)=(org,proj,ref,ver));
  END IF;
  IF k IS NULL OR k !~ '^[A-Za-z0-9._:-]{16,128}$' OR expected IS NULL OR expected !~ '^[a-f0-9]{64}$'
    THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('mcp_secret',org,proj,actor,k)::text,0));
  SELECT * INTO s FROM harniqo.mcp_secret_versions WHERE (organization_id,project_id,revoked_by,request_key)=(org,proj,actor,k);
  IF FOUND THEN
    IF (s.source_installation,s.expected_revision) IS DISTINCT FROM (installation,expected)
      THEN RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT'); END IF;
    RETURN harniqo.mcp_secret_info(s);
  END IF;
  SELECT * INTO STRICT s FROM harniqo.mcp_secret_versions
    WHERE (organization_id,project_id,secret_ref,secret_version)=(org,proj,ref,ver) FOR UPDATE;
  -- New pins and consent exchanges require a shared lock on their installation.
  PERFORM FROM harniqo.mcp_installations WHERE
    (organization_id,project_id,(manifest->>'secret_ref')::uuid,(manifest->>'secret_version')::bigint)=(org,proj,ref,ver)
    ORDER BY installation_id FOR UPDATE;
  IF s.revoked_at IS NOT NULL OR harniqo.mcp_secret_info(s)->>'revision'<>expected
    THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
  UPDATE harniqo.mcp_secret_versions SET revoked_at=clock_timestamp(),revoked_by=actor,
    request_key=k,expected_revision=expected,source_installation=installation
    WHERE (organization_id,project_id,secret_ref,secret_version)=(org,proj,ref,ver) RETURNING * INTO s;
  -- The existing withdrawal trigger expires pending exchanges, invalidates
  -- member grants and schedules durable cleanup against the original route.
  WITH links AS MATERIALIZED (SELECT * FROM harniqo.mcp_secret_links(s)),
  templates AS (
    UPDATE harniqo.project_configuration_templates t SET enabled=false FROM links l
      WHERE l.kind='template' AND (t.organization_id,t.project_id,t.option_id)=(org,proj,l.id)
  ), options AS (
    UPDATE harniqo.deployment_configuration_options o SET enabled=false FROM links l
      WHERE l.kind='option' AND (o.organization_id,o.project_id,o.deployment_id,o.option_id)=(org,proj,l.dep,l.id)
  )
  UPDATE harniqo.mcp_installations i SET revoked_at=s.revoked_at,revoked_by=session_user FROM links l
    WHERE l.kind='installation' AND (i.organization_id,i.project_id,i.installation_id)=(org,proj,l.id);
  RETURN harniqo.mcp_secret_info(s);
END $$;
REVOKE ALL ON FUNCTION harniqo.manage_mcp_secret(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.manage_mcp_secret(uuid,uuid,text,text) TO harniqo_control;
