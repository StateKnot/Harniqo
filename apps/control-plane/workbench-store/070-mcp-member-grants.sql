-- The installation digest also pins the exact OAuth scopes. Existing service
-- installations keep their original digest and credential semantics.
CREATE FUNCTION harniqo.valid_mcp_scopes(scopes jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_typeof(scopes)='array' AND count(*) BETWEEN 1 AND 16
    AND count(DISTINCT s)=count(*) AND bool_and(jsonb_typeof(s)='string'
      AND (s#>>'{}') COLLATE "C" ~ '^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$')
    FROM jsonb_array_elements(scopes) s
$$;
REVOKE ALL ON FUNCTION harniqo.valid_mcp_scopes(jsonb) FROM PUBLIC;
DO $$
DECLARE old_name name;
BEGIN
  SELECT conname INTO STRICT old_name FROM pg_constraint
    WHERE conrelid='harniqo.mcp_installations'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%jsonb_typeof(manifest)%';
  EXECUTE format('ALTER TABLE harniqo.mcp_installations DROP CONSTRAINT %I', old_name);
END $$;
ALTER TABLE harniqo.mcp_installations ADD CONSTRAINT mcp_manifest CHECK (jsonb_typeof(manifest)='object'
    AND manifest ?& ARRAY['name','version','endpoint_ref','secret_ref','secret_version','route_sha256','protocol','tools','skills','manifest_sha256']
    AND manifest - ARRAY['name','version','endpoint_ref','secret_ref','secret_version','route_sha256','protocol','tools','skills','manifest_sha256','oauth_scopes']='{}'
    AND manifest->>'manifest_sha256'=manifest_sha256 AND manifest->>'protocol'='2025-11-25'
    AND jsonb_array_length(manifest->'tools') BETWEEN 1 AND 32 AND jsonb_array_length(manifest->'skills') BETWEEN 0 AND 8),
  ADD CHECK (NOT manifest ? 'oauth_scopes' OR harniqo.valid_mcp_scopes(manifest->'oauth_scopes'));

-- Unique one-time reference to the member's OpenBao KV entry. Never reuse an
-- earlier id after revocation. No access/refresh token or authorization code.
CREATE TABLE harniqo.mcp_member_grants (
  grant_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  deployment_revision_id uuid NOT NULL, installation_id uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(), revoked_at timestamptz,
  FOREIGN KEY(organization_id,project_id,principal_id) REFERENCES harniqo.project_memberships,
  FOREIGN KEY(organization_id,project_id,installation_id) REFERENCES harniqo.mcp_installations
);
CREATE UNIQUE INDEX active_mcp_member_grant ON harniqo.mcp_member_grants
  (organization_id,project_id,principal_id,deployment_revision_id,installation_id) WHERE revoked_at IS NULL;
CREATE TABLE harniqo.run_mcp_grants (
  run_id uuid NOT NULL REFERENCES harniqo.runs(id),
  grant_id uuid NOT NULL REFERENCES harniqo.mcp_member_grants, PRIMARY KEY(run_id,grant_id)
);
REVOKE ALL ON harniqo.mcp_member_grants,harniqo.run_mcp_grants
  FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_provisioner,harniqo_model_gateway;

-- Called by the control plane only after exchanging the member's code and
-- creating the matching secret with CAS=0. A competing grant never replaces it.
CREATE FUNCTION harniqo.activate_mcp_grant(proj uuid,sid uuid,rev uuid,installation uuid,sha text,ref uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO harniqo.mcp_member_grants(grant_id,organization_id,project_id,principal_id,deployment_revision_id,installation_id)
    SELECT ref,t.organization_id,proj,t.principal_id,rev,installation
      FROM harniqo.run_targets t JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
      JOIN harniqo.deployment_configuration_revisions v USING(organization_id,project_id,deployment_id,deployment_revision_id,configuration_revision_id)
      JOIN harniqo.mcp_installations i USING(organization_id,project_id)
      WHERE (t.organization_id,t.project_id,t.principal_id,t.session_id,t.deployment_revision_id)=
        (current_setting('app.organization_id')::uuid,proj,current_setting('app.principal_id')::uuid,sid,rev)
        AND t.enabled AND m.can_submit AND i.installation_id=installation AND i.revoked_at IS NULL
        AND i.manifest ? 'oauth_scopes' AND i.manifest_sha256=sha
        AND v.snapshot->'mcp' @> jsonb_build_array(jsonb_build_object('installation_id',installation,'manifest_sha256',sha))
      FOR SHARE OF t,m,i
    ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;
CREATE FUNCTION harniqo.revoke_mcp_grant(proj uuid,ref uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE harniqo.mcp_member_grants SET revoked_at=coalesce(revoked_at,clock_timestamp())
    WHERE (organization_id,project_id,principal_id,grant_id)=
      (current_setting('app.organization_id')::uuid,proj,current_setting('app.principal_id')::uuid,ref);
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION harniqo.activate_mcp_grant(uuid,uuid,uuid,uuid,text,uuid),harniqo.revoke_mcp_grant(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.activate_mcp_grant(uuid,uuid,uuid,uuid,text,uuid),harniqo.revoke_mcp_grant(uuid,uuid) TO harniqo_control;

-- Capture references once. Reauthorizing the same tool cannot revive an old Run.
CREATE FUNCTION harniqo.pin_run_mcp_grants() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE pin jsonb;
BEGIN
  FOR pin IN SELECT p FROM harniqo.deployment_configuration_revisions v
    CROSS JOIN LATERAL jsonb_array_elements(v.snapshot->'mcp') p
    JOIN harniqo.mcp_installations i ON (i.organization_id,i.project_id,i.installation_id,i.manifest_sha256)=
      (NEW.organization_id,NEW.project_id,(p->>'installation_id')::uuid,p->>'manifest_sha256')
    WHERE (v.organization_id,v.project_id,v.deployment_revision_id,v.configuration_revision_id)=
      (NEW.organization_id,NEW.project_id,NEW.deployment_revision_id,NEW.configuration_revision_id)
      AND i.manifest ? 'oauth_scopes' AND i.revoked_at IS NULL FOR SHARE OF i
  LOOP
    INSERT INTO harniqo.run_mcp_grants SELECT NEW.id,g.grant_id FROM harniqo.mcp_member_grants g
      WHERE (g.organization_id,g.project_id,g.principal_id,g.deployment_revision_id,g.installation_id)=
        (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.deployment_revision_id,(pin->>'installation_id')::uuid)
        AND g.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='MCP_AUTHORIZATION_REQUIRED'; END IF;
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.pin_run_mcp_grants() FROM PUBLIC;
CREATE TRIGGER pin_run_mcp_grants AFTER INSERT ON harniqo.runs
  FOR EACH ROW EXECUTE FUNCTION harniqo.pin_run_mcp_grants();

CREATE OR REPLACE FUNCTION harniqo.workspace_mcp_authority(resource uuid,attempt uuid,installation uuid,tool text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH current_scope AS MATERIALIZED (SELECT harniqo.workspace_model_authority(resource) AS claim)
  SELECT jsonb_build_object('organizationId',r.organization_id,'projectId',r.project_id,'manifest',i.manifest)
    || CASE WHEN i.manifest ? 'oauth_scopes' THEN jsonb_build_object('member',
         jsonb_build_object('principalId',r.principal_id,'revisionId',r.deployment_revision_id,'grantId',g.grant_id))
       ELSE '{}'::jsonb END
    FROM current_scope JOIN harniqo.runs r ON r.id=(claim->>'runId')::uuid AND r.active_attempt_id=attempt
    JOIN harniqo.run_model_budgets b ON b.resource_id=resource AND b.run_id=r.id AND b.last_denial IS NULL
    JOIN harniqo.deployment_configuration_revisions v ON
      (v.organization_id,v.project_id,v.deployment_revision_id,v.configuration_revision_id,v.configuration_sha256)=
      (r.organization_id,r.project_id,r.deployment_revision_id,r.configuration_revision_id,r.configuration_sha256)
    CROSS JOIN LATERAL jsonb_array_elements(v.snapshot->'mcp') pin
    JOIN harniqo.mcp_installations i ON i.installation_id=installation AND i.manifest_sha256=pin->>'manifest_sha256'
      AND i.revoked_at IS NULL
    LEFT JOIN (harniqo.run_mcp_grants rg JOIN harniqo.mcp_member_grants g USING(grant_id))
      ON rg.run_id=r.id AND g.revoked_at IS NULL AND
       (g.organization_id,g.project_id,g.principal_id,g.deployment_revision_id,g.installation_id)=
       (r.organization_id,r.project_id,r.principal_id,r.deployment_revision_id,i.installation_id)
    WHERE (NOT i.manifest ? 'oauth_scopes' OR g.grant_id IS NOT NULL)
      AND (claim->>'attemptId')::uuid=attempt AND (claim->>'expiresAtMs')::bigint>extract(epoch FROM clock_timestamp())*1000
      AND (i.organization_id,i.project_id)=(r.organization_id,r.project_id)
      AND pin->>'installation_id'=installation::text AND (pin->'tools') ? tool
      AND i.manifest->'tools' @> jsonb_build_array(jsonb_build_object('name',tool))
$$;

-- Only return the caller's consent status. The pin and grant lookup use
-- the same deployment revision as the capability response.
CREATE FUNCTION harniqo.member_session_capabilities(proj uuid,sid uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE doc jsonb:=harniqo.session_capabilities(proj,sid);
  org uuid:=current_setting('app.organization_id')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid;
  items jsonb;
BEGIN
  IF doc IS NULL OR NOT doc ? 'mcp' THEN RETURN doc; END IF;
  SELECT jsonb_agg(jsonb_build_object('installation_id',i.installation_id,
    'scopes',i.manifest->'oauth_scopes','grant_id',g.grant_id) ORDER BY n) INTO items
    FROM jsonb_array_elements(doc->'mcp') WITH ORDINALITY AS pins(p,n)
    JOIN harniqo.mcp_installations i ON (i.organization_id,i.project_id,i.installation_id,i.manifest_sha256)=
      (org,proj,(p->>'installation_id')::uuid,p->>'manifest_sha256')
    LEFT JOIN harniqo.mcp_member_grants g ON g.revoked_at IS NULL AND
      (g.organization_id,g.project_id,g.principal_id,g.deployment_revision_id,g.installation_id)=
      (org,proj,actor,(doc->>'deployment_revision_id')::uuid,i.installation_id)
    WHERE i.manifest ? 'oauth_scopes';
  IF items IS NULL THEN RETURN doc; END IF;
  IF items @> '[{"grant_id":null}]' AND NOT (doc->'missing') ? 'mcp_tools' THEN
    doc:=jsonb_set(doc,'{missing}',(doc->'missing')||'["mcp_tools"]'::jsonb);
  END IF;
  RETURN doc||jsonb_build_object('mcp_authorizations',items);
END $$;
REVOKE ALL ON FUNCTION harniqo.member_session_capabilities(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.member_session_capabilities(uuid,uuid) TO harniqo_control;
