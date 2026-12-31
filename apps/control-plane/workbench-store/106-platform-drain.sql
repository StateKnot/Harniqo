-- One gate for all tenants in this control database. Only the installation
-- operator can transition it. Project admission and Run identities are untouched.
CREATE TABLE harniqo_deploy.intake (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  mode text NOT NULL CHECK (mode IN ('accepting','draining','sealed')),
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE harniqo_deploy.intake_history (
  revision uuid PRIMARY KEY, previous uuid UNIQUE NOT NULL,
  mode text NOT NULL, changed_at timestamptz NOT NULL,
  operator name NOT NULL DEFAULT session_user
);
INSERT INTO harniqo_deploy.intake(mode) VALUES ('accepting');
REVOKE ALL ON harniqo_deploy.intake,harniqo_deploy.intake_history FROM PUBLIC;

-- Hold a shared row lock through commit. An operator transition either waits
-- for the complete admission or takes effect before admission checks the row.
CREATE FUNCTION harniqo_deploy.check_intake() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE current_mode text;
BEGIN
  IF TG_LEVEL='STATEMENT' THEN
    IF NOT EXISTS (SELECT FROM inserted_work) THEN RETURN NULL; END IF;
  END IF;
  SELECT mode INTO STRICT current_mode FROM harniqo_deploy.intake WHERE singleton FOR SHARE;
  IF current_mode='accepting' THEN RETURN NULL; END IF;
  IF current_mode='draining' THEN
    -- Grading and cleanup finish previously accepted work.
    IF TG_ARGV[0]='continuation' THEN RETURN NULL; END IF;
    IF TG_ARGV[0]='session' THEN
      -- The original matrix owns this exact isolated workspace. The regular
      -- workspace guard still enforces frozen inputs, ownership and claim.
      IF EXISTS (
        SELECT FROM harniqo.comparison_workspaces w
        JOIN harniqo.comparison_jobs j ON (j.comparison_id,j.root_id)=(w.comparison_id,w.root_id)
        WHERE w.session_id=NEW.session_id AND j.issue IS NULL AND j.run_id IS NULL
          AND (j.organization_id,j.project_id,j.principal_id)=(NEW.organization_id,NEW.project_id,NEW.principal_id)
        UNION ALL
        SELECT FROM harniqo.comparison_workspaces w
        JOIN harniqo.trial_jobs j ON (j.experiment_id,j.ordinal)=(w.experiment_id,w.trial_ordinal)
        WHERE w.session_id=NEW.session_id AND j.issue IS NULL AND j.run_id IS NULL
          AND (j.organization_id,j.project_id,j.principal_id)=(NEW.organization_id,NEW.project_id,NEW.principal_id)
      ) THEN RETURN NULL; END IF;
    END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE='HQ106', MESSAGE='PLATFORM_DRAINING';
END $$;
REVOKE ALL ON FUNCTION harniqo_deploy.check_intake() FROM PUBLIC;

-- One check per inserted matrix, even with thousands of Trials.
CREATE TRIGGER platform_comparison AFTER INSERT ON harniqo.comparison_jobs
  REFERENCING NEW TABLE AS inserted_work FOR EACH STATEMENT EXECUTE FUNCTION harniqo_deploy.check_intake('new');
CREATE TRIGGER platform_experiment AFTER INSERT ON harniqo.trial_jobs
  REFERENCING NEW TABLE AS inserted_work FOR EACH STATEMENT EXECUTE FUNCTION harniqo_deploy.check_intake('new');
CREATE TRIGGER platform_model_check AFTER INSERT ON harniqo.model_checks
  REFERENCING NEW TABLE AS inserted_work FOR EACH STATEMENT EXECUTE FUNCTION harniqo_deploy.check_intake('new');
CREATE TRIGGER platform_verification AFTER INSERT ON harniqo.verification_attempts
  REFERENCING NEW TABLE AS inserted_work FOR EACH STATEMENT EXECUTE FUNCTION harniqo_deploy.check_intake('continuation');
CREATE TRIGGER platform_run AFTER INSERT ON harniqo.runs
  FOR EACH ROW EXECUTE FUNCTION harniqo_deploy.check_intake('session');
-- Managed workspaces are linked to the matrix later in the same transaction.
CREATE CONSTRAINT TRIGGER platform_prepare AFTER INSERT ON harniqo.deployment_preparations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION harniqo_deploy.check_intake('session');
CREATE TRIGGER platform_prepare_retry AFTER UPDATE OF state ON harniqo.deployment_preparations
  FOR EACH ROW WHEN (NEW.state='queued' AND OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION harniqo_deploy.check_intake('session');
CREATE TRIGGER platform_cleanup AFTER UPDATE OF state ON harniqo.deployment_preparations
  FOR EACH ROW WHEN (NEW.state='cleanup_queued' AND OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION harniqo_deploy.check_intake('continuation');

-- These counts overlap. Zero across all categories is required. Never infer
-- completion from a lease timeout or drop queued work to make a drain finish.
CREATE FUNCTION harniqo_deploy.workload() RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object(
    'runs', (SELECT count(*) FROM harniqo.runs WHERE ended_at IS NULL),
    'comparisons', (SELECT count(*) FROM harniqo.comparison_jobs WHERE issue IS NULL AND run_id IS NULL),
    'trials', (SELECT count(*) FROM harniqo.trial_jobs WHERE issue IS NULL AND run_id IS NULL),
    'attempts', (SELECT count(*) FROM harniqo.hermes_attempts WHERE released_at IS NULL),
    'assignments', (SELECT count(*) FROM harniqo.runner_assignments WHERE terminal_result IS NULL),
    'ungraded', (SELECT count(*) FROM harniqo.verification_attempts a
      WHERE NOT EXISTS (SELECT FROM harniqo.score_results s WHERE s.verification_attempt_id=a.id)),
    'grading_leases', (SELECT count(*) FROM harniqo.verification_leases WHERE finished_at IS NULL),
    'reservations', (SELECT count(*) FROM harniqo.workbench_budget_reservations WHERE finalized_at IS NULL),
    'model_checks', (SELECT count(*) FROM harniqo.model_checks WHERE result IS NULL
      AND created_at > statement_timestamp()-interval '45 seconds'),
    'preparations', (SELECT count(*) FROM harniqo.deployment_preparations
      WHERE state IN ('queued','preparing','awaiting_binding','cleanup_queued','cleaning') OR lease_token IS NOT NULL),
    'queue', (SELECT count(*) FROM harniqo_queue.job WHERE name='harniqo-workbench-run' AND state IN ('created','retry','active'))
  )
$$;
REVOKE ALL ON FUNCTION harniqo_deploy.workload() FROM PUBLIC;
