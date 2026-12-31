ALTER TABLE harniqo.project_memberships
    ADD COLUMN can_manage_deployments boolean NOT NULL DEFAULT false,
    ADD CHECK (NOT can_manage_deployments OR can_read);

CREATE FUNCTION harniqo.revoke_deployment_management_with_read() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
    NEW.can_manage_deployments := false;
    RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION harniqo.revoke_deployment_management_with_read() FROM PUBLIC;
CREATE TRIGGER revoke_deployment_management_with_read BEFORE UPDATE OF can_read ON harniqo.project_memberships
    FOR EACH ROW WHEN (OLD.can_read AND NOT NEW.can_read) EXECUTE FUNCTION harniqo.revoke_deployment_management_with_read();

-- Project-owned admission is separate from personal session provisioning,
-- runtime readiness and the execution binding of previously accepted Runs.
CREATE TABLE harniqo.deployment_admissions (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    deployment_id uuid NOT NULL,
    mode text NOT NULL DEFAULT 'accepting' CHECK (mode IN ('accepting','draining')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (organization_id, project_id, deployment_id)
);
INSERT INTO harniqo.deployment_admissions (organization_id, project_id, deployment_id)
    SELECT DISTINCT organization_id, project_id, deployment_id FROM harniqo.run_targets;

CREATE FUNCTION harniqo.provision_deployment_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
    INSERT INTO harniqo.deployment_admissions (organization_id, project_id, deployment_id)
        VALUES (NEW.organization_id, NEW.project_id, NEW.deployment_id) ON CONFLICT DO NOTHING;
    RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION harniqo.provision_deployment_admission() FROM PUBLIC;
CREATE TRIGGER provision_deployment_admission AFTER INSERT OR UPDATE OF organization_id, project_id, deployment_id
    ON harniqo.run_targets FOR EACH ROW EXECUTE FUNCTION harniqo.provision_deployment_admission();
ALTER TABLE harniqo.run_targets ADD FOREIGN KEY (organization_id, project_id, deployment_id)
    REFERENCES harniqo.deployment_admissions (organization_id, project_id, deployment_id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE harniqo.deployment_admission_commands (
    command_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    deployment_id uuid NOT NULL,
    idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{16,128}$'),
    expected_revision bigint NOT NULL CHECK (expected_revision BETWEEN 1 AND 9007199254740991),
    previous_mode text NOT NULL CHECK (previous_mode IN ('accepting','draining')),
    mode text NOT NULL CHECK (mode IN ('accepting','draining')),
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    UNIQUE (organization_id, project_id, principal_id, idempotency_key),
    FOREIGN KEY (organization_id, project_id, deployment_id)
        REFERENCES harniqo.deployment_admissions (organization_id, project_id, deployment_id)
);
ALTER TABLE harniqo.deployment_admissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.deployment_admissions FORCE ROW LEVEL SECURITY;
ALTER TABLE harniqo.deployment_admission_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.deployment_admission_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.deployment_admissions TO CURRENT_USER USING (true);
CREATE POLICY migration_owner ON harniqo.deployment_admission_commands TO CURRENT_USER USING (true);
CREATE POLICY project_read ON harniqo.deployment_admissions FOR SELECT TO harniqo_control USING (
    EXISTS (SELECT FROM harniqo.project_memberships m WHERE
        (m.organization_id,m.project_id)=(deployment_admissions.organization_id,deployment_admissions.project_id)
        AND m.can_read AND (m.can_manage_deployments OR EXISTS (
            SELECT FROM harniqo.run_targets t WHERE (t.organization_id,t.project_id,t.principal_id,t.deployment_id)=
                (m.organization_id,m.project_id,m.principal_id,deployment_admissions.deployment_id))))
);
GRANT SELECT ON harniqo.deployment_admissions TO harniqo_control;

-- Hold the deployment row through Run/Command insertion and budget/queue commit.
-- Control callers cannot lock or mutate a deployment via unrestricted UPDATE.
CREATE FUNCTION harniqo.lock_run_admission(p_project uuid, p_session uuid, p_deployment uuid) RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
    SELECT a.mode FROM harniqo.deployment_admissions a
    JOIN harniqo.run_targets t USING (organization_id,project_id,deployment_id)
    JOIN harniqo.project_memberships m USING (organization_id,project_id,principal_id)
    WHERE a.organization_id = nullif(current_setting('app.organization_id',true),'')::uuid
      AND t.principal_id = nullif(current_setting('app.principal_id',true),'')::uuid
      AND a.project_id=p_project AND a.deployment_id=p_deployment AND t.session_id=p_session
      AND t.enabled AND m.can_read AND m.can_submit FOR SHARE OF a
$function$;
REVOKE ALL ON FUNCTION harniqo.lock_run_admission(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.lock_run_admission(uuid,uuid,uuid) TO harniqo_control;

CREATE FUNCTION harniqo.set_deployment_admission(p_project uuid,p_deployment uuid,p_key text,p_mode text,p_expected bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
    org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
    actor uuid := nullif(current_setting('app.principal_id',true),'')::uuid;
    prior harniqo.deployment_admission_commands%ROWTYPE;
    admission harniqo.deployment_admissions%ROWTYPE;
    previous text;
BEGIN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9._:-]{16,128}$' OR p_mode IS NULL OR p_mode NOT IN ('accepting','draining')
        OR p_expected IS NULL OR p_expected NOT BETWEEN 1 AND 9007199254740991 THEN
        RETURN jsonb_build_object('error','VALIDATION_FAILED');
    END IF;
    -- Revocation and mutation have a defined order, including idempotent replay.
    PERFORM FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=(org,p_project,actor)
        AND m.can_read AND m.can_manage_deployments FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('deployment_admission',org,p_project,actor,p_key)::text,0));
    SELECT * INTO prior FROM harniqo.deployment_admission_commands c
        WHERE (c.organization_id,c.project_id,c.principal_id,c.idempotency_key)=(org,p_project,actor,p_key);
    IF FOUND THEN
        IF (prior.deployment_id,prior.mode,prior.expected_revision) IS DISTINCT FROM (p_deployment,p_mode,p_expected) THEN
            RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT');
        END IF;
        RETURN jsonb_build_object('deployment_id',prior.deployment_id,'mode',prior.mode,'revision',prior.revision,'can_manage',true);
    END IF;
    SELECT * INTO admission FROM harniqo.deployment_admissions a
        WHERE (a.organization_id,a.project_id,a.deployment_id)=(org,p_project,p_deployment) FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
    IF admission.revision <> p_expected THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
    previous := admission.mode;
    IF previous <> p_mode THEN
        UPDATE harniqo.deployment_admissions a SET mode=p_mode, revision=a.revision+1
            WHERE (a.organization_id,a.project_id,a.deployment_id)=(org,p_project,p_deployment) RETURNING * INTO admission;
    END IF;
    INSERT INTO harniqo.deployment_admission_commands
        (organization_id,project_id,principal_id,deployment_id,idempotency_key,expected_revision,previous_mode,mode,revision)
        VALUES (org,p_project,actor,p_deployment,p_key,p_expected,previous,admission.mode,admission.revision);
    RETURN jsonb_build_object('deployment_id',p_deployment,'mode',admission.mode,'revision',admission.revision,'can_manage',true);
END
$function$;
REVOKE ALL ON FUNCTION harniqo.set_deployment_admission(uuid,uuid,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.set_deployment_admission(uuid,uuid,text,text,bigint) TO harniqo_control;
