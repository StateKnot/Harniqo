-- Keep provisioning ordered with the backfill until the new trigger commits.
LOCK TABLE harniqo.run_targets IN SHARE MODE;

CREATE TABLE harniqo.deployment_directory_names (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    deployment_id uuid NOT NULL,
    display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 128
        AND btrim(display_name) <> '' AND display_name !~ '[[:cntrl:]]'),
    name_origin text NOT NULL CHECK (name_origin IN ('matching_targets', 'provisioned_target', 'deployment_id')),
    source_session_id uuid,
    recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (organization_id, project_id, deployment_id),
    FOREIGN KEY (organization_id, project_id, deployment_id)
        REFERENCES harniqo.deployment_admissions (organization_id, project_id, deployment_id),
    CHECK ((name_origin = 'deployment_id') = (source_session_id IS NULL))
);

-- Personal labels can differ even in case. Pick the agreed spelling only when
-- every legacy target in this exact project/deployment used the same bytes.
WITH legacy AS (
    SELECT organization_id, project_id, deployment_id,
        min(deployment_name COLLATE "C") AS first_name, max(deployment_name COLLATE "C") AS last_name,
        min(session_id::text COLLATE "C")::uuid AS representative_session
    FROM harniqo.run_targets GROUP BY organization_id, project_id, deployment_id
), names AS (
    SELECT a.organization_id, a.project_id, a.deployment_id, l.representative_session,
        CASE WHEN l.first_name = l.last_name AND btrim(l.first_name) <> '' AND l.first_name !~ '[[:cntrl:]]'
            THEN l.first_name END AS agreed_name
    FROM harniqo.deployment_admissions a LEFT JOIN legacy l USING (organization_id, project_id, deployment_id)
)
INSERT INTO harniqo.deployment_directory_names
    (organization_id, project_id, deployment_id, display_name, name_origin, source_session_id)
    SELECT organization_id, project_id, deployment_id, coalesce(agreed_name, 'Deployment ' || deployment_id),
        CASE WHEN agreed_name IS NULL THEN 'deployment_id' ELSE 'matching_targets' END,
        CASE WHEN agreed_name IS NOT NULL THEN representative_session END
    FROM names;

CREATE OR REPLACE FUNCTION harniqo.provision_deployment_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
    valid_name boolean := btrim(NEW.deployment_name) <> '' AND NEW.deployment_name !~ '[[:cntrl:]]';
BEGIN
    INSERT INTO harniqo.deployment_admissions (organization_id, project_id, deployment_id)
        VALUES (NEW.organization_id, NEW.project_id, NEW.deployment_id) ON CONFLICT DO NOTHING;
    INSERT INTO harniqo.deployment_directory_names
        (organization_id,project_id,deployment_id,display_name,name_origin,source_session_id)
        VALUES (NEW.organization_id,NEW.project_id,NEW.deployment_id,
            CASE WHEN valid_name THEN NEW.deployment_name ELSE 'Deployment ' || NEW.deployment_id END,
            CASE WHEN valid_name THEN 'provisioned_target' ELSE 'deployment_id' END,
            CASE WHEN valid_name THEN NEW.session_id END) ON CONFLICT DO NOTHING;
    RETURN NEW;
END
$function$;

ALTER TABLE harniqo.deployment_directory_names ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.deployment_directory_names FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.deployment_directory_names TO CURRENT_USER USING (true);
CREATE POLICY project_manager ON harniqo.deployment_directory_names FOR SELECT TO harniqo_control USING (
    EXISTS (SELECT FROM harniqo.project_memberships m WHERE
        (m.organization_id,m.project_id)=(deployment_directory_names.organization_id,deployment_directory_names.project_id)
        AND m.can_read AND m.can_manage_deployments)
);
GRANT SELECT (organization_id,project_id,deployment_id,display_name) ON harniqo.deployment_directory_names TO harniqo_control;
CREATE INDEX project_memberships_managed_projects ON harniqo.project_memberships (organization_id,principal_id,project_id)
    WHERE can_read AND can_manage_deployments;
