-- One immutable reference per imported key. Replacing a key requires a new
-- reference and the existing draft/check/publish process.
CREATE TABLE harniqo.model_secrets (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, secret_ref uuid NOT NULL,
  revoked_at timestamptz, revoked_by uuid, request_key text, expected_revision text,
  PRIMARY KEY (organization_id,project_id,secret_ref),
  UNIQUE (organization_id,project_id,revoked_by,request_key),
  CHECK (num_nonnulls(revoked_at,revoked_by,request_key,expected_revision) IN (0,4))
);
REVOKE ALL ON harniqo.model_secrets FROM PUBLIC;
ALTER TABLE harniqo.model_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.model_secrets FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.model_secrets TO CURRENT_USER USING (true);

INSERT INTO harniqo.model_secrets(organization_id,project_id,secret_ref)
  SELECT organization_id,project_id,secret_ref FROM harniqo.deployment_configuration_options
  UNION SELECT organization_id,project_id,(snapshot->>'secret_ref')::uuid
    FROM harniqo.project_configuration_templates WHERE snapshot->>'secret_ref' IS NOT NULL;

-- Serialize provisioning and revocation on the reference row, including
-- imports that race the first publication of a new template.
CREATE FUNCTION harniqo.bind_model_secret() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE ref uuid;
BEGIN
  IF TG_TABLE_NAME='deployment_configuration_options' THEN ref:=NEW.secret_ref;
  ELSE ref:=(NEW.snapshot->>'secret_ref')::uuid; END IF;
  INSERT INTO harniqo.model_secrets AS s(organization_id,project_id,secret_ref)
    VALUES(NEW.organization_id,NEW.project_id,ref)
    ON CONFLICT (organization_id,project_id,secret_ref) DO UPDATE SET secret_ref=excluded.secret_ref
      WHERE s.revoked_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='HQ122',MESSAGE='MODEL_SECRET_REVOKED'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.bind_model_secret() FROM PUBLIC;
CREATE TRIGGER bind_model_secret BEFORE INSERT OR UPDATE ON harniqo.deployment_configuration_options
  FOR EACH ROW WHEN (NEW.enabled) EXECUTE FUNCTION harniqo.bind_model_secret();
CREATE TRIGGER bind_model_secret BEFORE INSERT OR UPDATE ON harniqo.project_configuration_templates
  FOR EACH ROW WHEN (NEW.enabled) EXECUTE FUNCTION harniqo.bind_model_secret();

CREATE INDEX options_by_model_secret ON harniqo.deployment_configuration_options
  (organization_id,project_id,secret_ref) WHERE enabled;

CREATE FUNCTION harniqo.model_secret_info(s harniqo.model_secrets) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  WITH links AS (
    SELECT deployment_id,option_id FROM harniqo.deployment_configuration_options
      WHERE enabled AND (organization_id,project_id,secret_ref)=(s.organization_id,s.project_id,s.secret_ref)
    UNION ALL SELECT NULL::uuid,option_id FROM harniqo.project_configuration_templates
      WHERE enabled AND (organization_id,project_id)=(s.organization_id,s.project_id)
        AND (snapshot->>'secret_ref')::uuid=s.secret_ref
  )
  SELECT jsonb_build_object('secret_ref',s.secret_ref,'revoked',s.revoked_at IS NOT NULL,
    'deployments',count(DISTINCT deployment_id),'options',count(deployment_id),
    'templates',count(*) FILTER (WHERE deployment_id IS NULL),
    'revision',encode(sha256(convert_to(jsonb_build_array(s.organization_id,s.project_id,s.secret_ref,
      s.revoked_at IS NOT NULL,jsonb_agg(jsonb_build_array(deployment_id,option_id) ORDER BY deployment_id,option_id))::text,'UTF8')),'hex'))
  FROM links
$$;
REVOKE ALL ON FUNCTION harniqo.model_secret_info(harniqo.model_secrets) FROM PUBLIC;

CREATE FUNCTION harniqo.manage_model_secret(proj uuid,ref uuid,k text,expected text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  s harniqo.model_secrets;
BEGIN
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
    AND can_read AND can_manage_deployments FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  IF k IS NULL AND expected IS NULL THEN
    RETURN coalesce((SELECT harniqo.model_secret_info(m) FROM harniqo.model_secrets m
      WHERE (organization_id,project_id,secret_ref)=(org,proj,ref)),jsonb_build_object('error','NOT_FOUND'));
  END IF;
  IF k IS NULL OR k !~ '^[A-Za-z0-9._:-]{16,128}$' OR expected IS NULL OR expected !~ '^[a-f0-9]{64}$'
    THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('model_secret',org,proj,actor,k)::text,0));
  SELECT * INTO s FROM harniqo.model_secrets WHERE (organization_id,project_id,revoked_by,request_key)=(org,proj,actor,k);
  IF FOUND THEN
    IF (s.secret_ref,s.expected_revision) IS DISTINCT FROM (ref,expected)
      THEN RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT'); END IF;
    RETURN harniqo.model_secret_info(s);
  END IF;
  SELECT * INTO s FROM harniqo.model_secrets WHERE (organization_id,project_id,secret_ref)=(org,proj,ref) FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  IF s.revoked_at IS NOT NULL OR harniqo.model_secret_info(s)->>'revision'<>expected
    THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
  UPDATE harniqo.model_secrets SET revoked_at=clock_timestamp(),revoked_by=actor,request_key=k,expected_revision=expected
    WHERE (organization_id,project_id,secret_ref)=(org,proj,ref) RETURNING * INTO s;
  -- Existing draft, model-check, preparation, dispatch and per-request
  -- gateway authorization all depend on the same enabled flag.
  UPDATE harniqo.project_configuration_templates SET enabled=false WHERE enabled
    AND (organization_id,project_id)=(org,proj) AND (snapshot->>'secret_ref')::uuid=ref;
  UPDATE harniqo.deployment_configuration_options SET enabled=false WHERE enabled
    AND (organization_id,project_id,secret_ref)=(org,proj,ref);
  RETURN harniqo.model_secret_info(s);
END $$;
REVOKE ALL ON FUNCTION harniqo.manage_model_secret(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.manage_model_secret(uuid,uuid,text,text) TO harniqo_control;
