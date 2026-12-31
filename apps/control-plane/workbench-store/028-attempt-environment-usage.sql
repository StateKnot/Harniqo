-- The exclusive writer claim is the observable allocation. A lost lease or
-- a cancellation request alone does not release it. Neither event is VM billing.
CREATE TABLE harniqo.attempt_environment_usage (
    usage_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    run_id uuid NOT NULL,
    attempt_id uuid NOT NULL UNIQUE REFERENCES harniqo.hermes_attempts(attempt_id),
    allocated_at timestamptz,
    released_at timestamptz,
    duration_ms bigint GENERATED ALWAYS AS (
        CASE WHEN released_at >= allocated_at
            THEN (extract(epoch FROM released_at - allocated_at) * 1000)::bigint END
    ) STORED,
    vcpus integer,
    memory_mib integer,
    disk_mib integer,
    CHECK (num_nonnulls(vcpus, memory_mib, disk_mib) IN (0, 3)),
    UNIQUE (organization_id, project_id, principal_id, run_id, attempt_id),
    FOREIGN KEY (organization_id, project_id, principal_id, run_id)
        REFERENCES harniqo.runs (organization_id, project_id, principal_id, id)
);
ALTER TABLE harniqo.attempt_environment_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.attempt_environment_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.attempt_environment_usage TO CURRENT_USER USING (true);
CREATE POLICY project_read ON harniqo.attempt_environment_usage FOR SELECT TO harniqo_control USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND principal_id = nullif(current_setting('app.principal_id', true), '')::uuid
    AND EXISTS (SELECT FROM harniqo.project_memberships m
        WHERE (m.organization_id, m.project_id, m.principal_id) =
          (attempt_environment_usage.organization_id, attempt_environment_usage.project_id,
           attempt_environment_usage.principal_id) AND m.can_read)
);
GRANT SELECT ON harniqo.attempt_environment_usage TO harniqo_control;

CREATE FUNCTION harniqo.record_environment_allocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO harniqo.attempt_environment_usage
          (organization_id, project_id, principal_id, run_id, attempt_id, allocated_at, released_at,
           vcpus, memory_mib, disk_mib)
        SELECT NEW.organization_id, NEW.project_id, NEW.principal_id, NEW.run_id, NEW.attempt_id,
          date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', NEW.released_at),
          (c.snapshot #>> '{limits,vcpus}')::integer,
          (c.snapshot #>> '{limits,memory_mib}')::integer,
          (c.snapshot #>> '{limits,disk_mib}')::integer
        FROM harniqo.runs r LEFT JOIN harniqo.deployment_configuration_revisions c
          ON (c.organization_id, c.project_id, c.deployment_revision_id, c.configuration_revision_id) =
             (r.organization_id, r.project_id, r.deployment_revision_id, r.configuration_revision_id)
        WHERE (r.organization_id, r.project_id, r.principal_id, r.id) =
              (NEW.organization_id, NEW.project_id, NEW.principal_id, NEW.run_id);
    ELSIF OLD.released_at IS NULL AND NEW.released_at IS NOT NULL THEN
        UPDATE harniqo.attempt_environment_usage
          SET released_at = date_trunc('milliseconds', NEW.released_at)
          WHERE attempt_id = NEW.attempt_id AND released_at IS NULL;
    END IF;
    RETURN NULL;
END
$function$;
REVOKE ALL ON FUNCTION harniqo.record_environment_allocation() FROM PUBLIC;
CREATE TRIGGER record_environment_allocation AFTER INSERT OR UPDATE OF released_at
    ON harniqo.hermes_attempts FOR EACH ROW EXECUTE FUNCTION harniqo.record_environment_allocation();

-- Historical claims predate measurement. Do not substitute a Run's accepted_at
-- or model start time. Releases of still open claims will update these rows.
INSERT INTO harniqo.attempt_environment_usage
  (organization_id, project_id, principal_id, run_id, attempt_id, released_at)
SELECT organization_id, project_id, principal_id, run_id, attempt_id, date_trunc('milliseconds', released_at)
FROM harniqo.hermes_attempts;
