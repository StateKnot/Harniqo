-- Only the public PKCE challenge is retained. A consumed ticket doubles as
-- a durable cleanup request until grant activation commits.
CREATE TABLE harniqo.mcp_consent_tickets (
  ticket uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  session_id uuid, deployment_revision_id uuid NOT NULL, installation_id uuid NOT NULL,
  challenge text CHECK (challenge COLLATE "C" ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '3 minutes',
  cleanup_after timestamptz, lease uuid,
  CHECK (cleanup_after IS NOT NULL OR (session_id IS NOT NULL AND challenge IS NOT NULL)),
  FOREIGN KEY(organization_id,project_id,installation_id) REFERENCES harniqo.mcp_installations
);
CREATE UNIQUE INDEX mcp_consent_one_pending ON harniqo.mcp_consent_tickets
  (organization_id,project_id,principal_id,session_id,installation_id) WHERE cleanup_after IS NULL;
CREATE INDEX mcp_consent_cleanup ON harniqo.mcp_consent_tickets(cleanup_after);
REVOKE ALL ON harniqo.mcp_consent_tickets FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_model_gateway;

-- A disabled membership cannot regain the old grant on re-enrollment. Keep
-- the original route projection available until queued revocations complete.
CREATE FUNCTION harniqo.withdraw_mcp_consent() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE installation uuid; actor uuid;
BEGIN
  IF TG_TABLE_NAME='mcp_installations' THEN installation:=NEW.installation_id;
  ELSE actor:=NEW.principal_id; END IF;
  DELETE FROM harniqo.mcp_consent_tickets WHERE (organization_id,project_id)=(NEW.organization_id,NEW.project_id)
    AND (installation_id=installation OR principal_id=actor) AND cleanup_after IS NULL;
  UPDATE harniqo.mcp_consent_tickets SET expires_at=clock_timestamp()
    WHERE (organization_id,project_id)=(NEW.organization_id,NEW.project_id)
    AND (installation_id=installation OR principal_id=actor) AND cleanup_after IS NOT NULL AND challenge IS NOT NULL;
  WITH withdrawn AS (
    UPDATE harniqo.mcp_member_grants SET revoked_at=clock_timestamp()
      WHERE (organization_id,project_id)=(NEW.organization_id,NEW.project_id)
        AND (installation_id=installation OR principal_id=actor) AND revoked_at IS NULL
      RETURNING *)
    INSERT INTO harniqo.mcp_consent_tickets(ticket,organization_id,project_id,principal_id,deployment_revision_id,installation_id,cleanup_after)
      SELECT grant_id,organization_id,project_id,principal_id,deployment_revision_id,installation_id,clock_timestamp()
        FROM withdrawn;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.withdraw_mcp_consent() FROM PUBLIC;
CREATE TRIGGER withdraw_mcp_installation AFTER UPDATE OF revoked_at ON harniqo.mcp_installations
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION harniqo.withdraw_mcp_consent();
CREATE TRIGGER withdraw_mcp_membership AFTER UPDATE OF can_submit ON harniqo.project_memberships
  FOR EACH ROW WHEN (OLD.can_submit AND NOT NEW.can_submit) EXECUTE FUNCTION harniqo.withdraw_mcp_consent();

CREATE FUNCTION harniqo.mcp_consent(proj uuid,sid uuid,rev uuid,installation uuid,sha text,op text,ref uuid,proof text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid;
  doc jsonb; id uuid:=ref;
BEGIN
  SELECT i.manifest INTO doc FROM harniqo.run_targets t
    JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    JOIN harniqo.deployment_configuration_revisions v USING(organization_id,project_id,deployment_id,deployment_revision_id,configuration_revision_id)
    JOIN harniqo.mcp_installations i USING(organization_id,project_id)
    WHERE (t.organization_id,t.project_id,t.principal_id,t.session_id,t.deployment_revision_id)=(org,proj,actor,sid,rev)
      AND i.installation_id=installation AND i.manifest_sha256=sha AND i.manifest ? 'oauth_scopes'
      AND v.snapshot->'mcp' @> jsonb_build_array(jsonb_build_object('installation_id',installation,'manifest_sha256',sha))
      AND (op='revoke' OR (m.can_submit AND t.enabled AND i.revoked_at IS NULL))
    FOR SHARE OF t,m,i;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF op='revoke' THEN
    PERFORM FROM harniqo.mcp_member_grants g WHERE
      (g.organization_id,g.project_id,g.principal_id,g.deployment_revision_id,g.installation_id,g.grant_id)=
      (org,proj,actor,rev,installation,ref) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE harniqo.mcp_member_grants SET revoked_at=clock_timestamp() WHERE grant_id=ref AND revoked_at IS NULL;
    IF FOUND THEN
      INSERT INTO harniqo.mcp_consent_tickets(ticket,organization_id,project_id,principal_id,session_id,deployment_revision_id,installation_id,cleanup_after)
        VALUES(ref,org,proj,actor,sid,rev,installation,clock_timestamp());
    END IF;
    RETURN jsonb_build_object('pending',EXISTS(SELECT FROM harniqo.mcp_consent_tickets WHERE ticket=ref));
  END IF;
  IF proof IS NULL OR EXISTS(SELECT FROM harniqo.mcp_member_grants g WHERE
    (g.organization_id,g.project_id,g.principal_id,g.deployment_revision_id,g.installation_id)=
    (org,proj,actor,rev,installation) AND revoked_at IS NULL) THEN RETURN NULL; END IF;
  IF op='prepare' THEN
    INSERT INTO harniqo.mcp_consent_tickets(organization_id,project_id,principal_id,session_id,deployment_revision_id,installation_id,challenge)
      VALUES(org,proj,actor,sid,rev,installation,proof)
      ON CONFLICT(organization_id,project_id,principal_id,session_id,installation_id) WHERE cleanup_after IS NULL
      DO UPDATE SET ticket=excluded.ticket,challenge=excluded.challenge,expires_at=excluded.expires_at
      RETURNING ticket INTO id;
  ELSE
    PERFORM FROM harniqo.mcp_consent_tickets q WHERE
      (q.organization_id,q.project_id,q.principal_id,q.session_id,q.deployment_revision_id,q.installation_id,q.ticket,q.challenge)=
      (org,proj,actor,sid,rev,installation,ref,proof) AND q.expires_at>clock_timestamp()
      AND q.lease IS NULL AND ((op='exchange')=(q.cleanup_after IS NULL)) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF op='exchange' THEN
      UPDATE harniqo.mcp_consent_tickets SET cleanup_after=clock_timestamp()+interval '1 minute' WHERE ticket=ref;
    ELSIF op='activate' THEN
      IF NOT harniqo.activate_mcp_grant(proj,sid,rev,installation,sha,ref) THEN RETURN NULL; END IF;
      DELETE FROM harniqo.mcp_consent_tickets WHERE ticket=ref;
    ELSIF op<>'check' THEN RETURN NULL;
    END IF;
  END IF;
  RETURN jsonb_build_object('ticket',id,'manifest',doc);
END $$;

-- Lease cleanup only for abandoned exchanges or grants already revoked.
CREATE FUNCTION harniqo.take_mcp_cleanup(ref uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE job harniqo.mcp_consent_tickets; doc jsonb;
BEGIN
  DELETE FROM harniqo.mcp_consent_tickets WHERE cleanup_after IS NULL AND expires_at<clock_timestamp();
  UPDATE harniqo.mcp_consent_tickets SET lease=gen_random_uuid(),cleanup_after=clock_timestamp()+interval '1 minute'
    WHERE ticket=(SELECT ticket FROM harniqo.mcp_consent_tickets
      WHERE cleanup_after<=clock_timestamp() AND (ref IS NULL OR ticket=ref)
      ORDER BY cleanup_after FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING * INTO job;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT manifest INTO STRICT doc FROM harniqo.mcp_installations WHERE
    (organization_id,project_id,installation_id)=(job.organization_id,job.project_id,job.installation_id);
  RETURN jsonb_build_object('lease',job.lease,'manifest',doc,'key',jsonb_build_object(
    'organizationId',job.organization_id,'projectId',job.project_id,'principalId',job.principal_id,
    'revisionId',job.deployment_revision_id,'installationId',job.installation_id,
    'manifestSha256',doc->>'manifest_sha256','grantId',job.ticket));
END $$;
CREATE FUNCTION harniqo.finish_mcp_cleanup(ref uuid,claim uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  DELETE FROM harniqo.mcp_consent_tickets WHERE ticket=ref AND lease=claim;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION harniqo.mcp_consent(uuid,uuid,uuid,uuid,text,text,uuid,text),
  harniqo.take_mcp_cleanup(uuid),harniqo.finish_mcp_cleanup(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.mcp_consent(uuid,uuid,uuid,uuid,text,text,uuid,text),
  harniqo.take_mcp_cleanup(uuid),harniqo.finish_mcp_cleanup(uuid,uuid) TO harniqo_control;

-- Prevent activation without the one-time ticket or revocation without cleanup.
REVOKE EXECUTE ON FUNCTION harniqo.activate_mcp_grant(uuid,uuid,uuid,uuid,text,uuid),
  harniqo.revoke_mcp_grant(uuid,uuid) FROM harniqo_control;
