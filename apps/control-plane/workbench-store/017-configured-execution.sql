-- A new private Session/Workspace can replace the current one while its accepted
-- Runs retain their worker assignment, native identity and stop authority.
ALTER TABLE harniqo.run_targets ADD COLUMN superseded boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT retired_target_not_current CHECK (NOT (superseded AND enabled));
ALTER TABLE harniqo.runs ADD COLUMN configuration_sha256 text
    CHECK (configuration_sha256 ~ '^[0-9a-f]{64}$'), ADD COLUMN configuration_max_output_bytes bigint;
ALTER TABLE harniqo.hermes_execution_bindings
    ADD COLUMN expected_configuration_sha256 text CHECK (expected_configuration_sha256 ~ '^[0-9a-f]{64}$'),
    ADD COLUMN configuration_confirmed_until timestamptz;
GRANT UPDATE (configuration_confirmed_until) ON harniqo.hermes_execution_bindings TO harniqo_worker;

CREATE FUNCTION harniqo.require_configuration_confirmation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF NEW.expected_configuration_sha256 IS NOT NULL AND NEW.ready_until IS NOT NULL
       AND (NEW.configuration_confirmed_until IS NULL OR NEW.configuration_confirmed_until < NEW.ready_until) THEN
        NEW.ready_until := NULL;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER confirmed_readiness BEFORE INSERT OR UPDATE ON harniqo.hermes_execution_bindings
    FOR EACH ROW EXECUTE FUNCTION harniqo.require_configuration_confirmation();

-- Private helper: the only callers are the scoped functions/triggers below.
CREATE FUNCTION harniqo.ready_configuration_targets(org uuid, proj uuid, dep uuid, drev uuid, crev uuid, digest text, expected_epoch uuid DEFAULT NULL)
RETURNS SETOF harniqo.run_targets LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT t.* FROM harniqo.run_targets t
    JOIN harniqo.hermes_execution_bindings b USING (organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id)
    JOIN harniqo.deployment_configuration_revisions r USING (organization_id,project_id,deployment_id,deployment_revision_id,configuration_revision_id)
    JOIN harniqo.deployment_configuration_options o USING (organization_id,project_id,deployment_id,option_id)
    WHERE (t.organization_id,t.project_id,t.deployment_id,t.deployment_revision_id,t.configuration_revision_id)
        = (org,proj,dep,drev,crev) AND t.enabled AND b.enabled AND o.enabled
      AND (expected_epoch IS NULL OR b.platform_epoch=expected_epoch)
      AND t.execution_target_id=o.execution_target_id AND t.budget_policy_id=o.budget_policy_id
      AND b.harness_release_id=o.harness_release_id AND b.expected_configuration_sha256=digest
      AND r.configuration_sha256=digest AND b.ready_until>statement_timestamp()
      AND b.configuration_confirmed_until>statement_timestamp()
$$;
REVOKE ALL ON FUNCTION harniqo.ready_configuration_targets(uuid,uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC;
CREATE OR REPLACE FUNCTION harniqo.configuration_binding_ready(uuid,uuid,uuid,uuid,uuid,text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT epoch.id IS NOT NULL AND EXISTS(
      SELECT FROM harniqo.ready_configuration_targets($1,$2,$3,$4,$5,$6,epoch.id))
    FROM (SELECT nullif(current_setting('app.platform_epoch',true),'')::uuid AS id) epoch
$$;

CREATE OR REPLACE FUNCTION harniqo.hermes_execution_ready(org_id uuid, proj_id uuid, user_id uuid,
    target_id uuid, revision_id uuid, work_id uuid, epoch_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT FROM harniqo.run_targets t
      JOIN harniqo.project_memberships m USING (organization_id,project_id,principal_id)
      JOIN harniqo.hermes_execution_bindings b USING (organization_id,project_id,principal_id,execution_target_id,deployment_revision_id,workspace_id)
      LEFT JOIN harniqo.deployment_configuration_state s USING (organization_id,project_id,deployment_id)
      LEFT JOIN harniqo.deployment_configuration_revisions r ON r.deployment_revision_id=s.published_deployment_revision_id
      WHERE (t.organization_id,t.project_id,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id)=
        (org_id,proj_id,user_id,target_id,revision_id,work_id)
        AND t.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
        AND t.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid AND m.can_submit
        AND t.enabled AND b.enabled AND b.platform_epoch=epoch_id AND b.ready_until>statement_timestamp()
        AND (s.published_deployment_revision_id IS NULL OR (
          revision_id=s.published_deployment_revision_id AND EXISTS(SELECT FROM harniqo.ready_configuration_targets(
              org_id,proj_id,t.deployment_id,revision_id,t.configuration_revision_id,r.configuration_sha256) matched
              WHERE matched.session_id=t.session_id))))
$$;

CREATE FUNCTION harniqo.pin_run_configuration() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    dep uuid; head uuid; rev harniqo.deployment_configuration_revisions%ROWTYPE;
BEGIN
    SELECT t.deployment_id INTO STRICT dep FROM harniqo.run_targets t
      WHERE (t.organization_id,t.project_id,t.principal_id,t.session_id) =
            (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.session_id);
    -- Serialize with publish, withdrawal and private target rotation. Re-read
    -- the head in a fresh statement after obtaining this shared row lock.
    PERFORM 1 FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=
        (NEW.organization_id,NEW.project_id,dep) FOR SHARE;
    SELECT published_deployment_revision_id INTO head FROM harniqo.deployment_configuration_state
      WHERE (organization_id,project_id,deployment_id)=(NEW.organization_id,NEW.project_id,dep);
    NEW.configuration_sha256 := NULL;
    NEW.configuration_max_output_bytes := NULL;
    IF head IS NULL THEN RETURN NEW; END IF;
    IF head=NEW.deployment_revision_id THEN
        SELECT * INTO rev FROM harniqo.deployment_configuration_revisions WHERE deployment_revision_id=head;
        PERFORM 1 FROM harniqo.deployment_configuration_options
          WHERE (organization_id,project_id,deployment_id,option_id)=(NEW.organization_id,NEW.project_id,dep,rev.option_id)
            AND enabled FOR SHARE;
        IF FOUND AND EXISTS (SELECT FROM harniqo.ready_configuration_targets(NEW.organization_id,NEW.project_id,dep,
            head,NEW.configuration_revision_id,rev.configuration_sha256) t
            WHERE (t.session_id,t.principal_id,t.execution_target_id,t.workspace_id,t.budget_policy_id)=
              (NEW.session_id,NEW.principal_id,NEW.execution_target_id,NEW.workspace_id,NEW.budget_policy_id)) THEN
            NEW.configuration_sha256 := rev.configuration_sha256;
            NEW.configuration_max_output_bytes := (rev.snapshot->'limits'->>'max_output_bytes')::bigint;
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION USING ERRCODE='HQ017',MESSAGE='CONFIGURATION_UNAVAILABLE';
END $$;
REVOKE ALL ON FUNCTION harniqo.pin_run_configuration() FROM PUBLIC;
CREATE TRIGGER pin_run_configuration BEFORE INSERT ON harniqo.runs FOR EACH ROW EXECUTE FUNCTION harniqo.pin_run_configuration();

-- Include superseded personal targets when opening a deployment's Run history.
CREATE INDEX run_targets_personal_deployment_sessions ON harniqo.run_targets
    (organization_id, project_id, principal_id, deployment_id, session_id);
