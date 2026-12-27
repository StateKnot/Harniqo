-- Pick one experiment per turn before touching job rows. Pause, cancel and
-- admission hold the same transaction lock. A busy experiment cannot make a
-- replica report an empty queue while another tenant has eligible work.
CREATE OR REPLACE FUNCTION harniqo.next_trial() RETURNS harniqo.trial_jobs
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE eid uuid; job harniqo.trial_jobs;
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.trial_jobs WHERE run_id IS NULL AND issue IS NULL AND ready_at<=statement_timestamp())
    THEN RETURN NULL; END IF;

  FOR eid IN
    WITH due AS MATERIALIZED (
      SELECT DISTINCT experiment_id FROM harniqo.trial_jobs WHERE run_id IS NULL AND issue IS NULL AND ready_at<=statement_timestamp()
    ), turns AS MATERIALIZED (
      SELECT e.id,harniqo.trial_full(e.id) AS full,
        (SELECT max(claimed_at) FROM harniqo.trial_jobs WHERE organization_id=e.organization_id AND claimed_at IS NOT NULL) AS org_turn,
        (SELECT max(claimed_at) FROM harniqo.trial_jobs WHERE organization_id=e.organization_id AND project_id=e.project_id
          AND claimed_at IS NOT NULL) AS project_turn,
        (SELECT max(claimed_at) FROM harniqo.trial_jobs WHERE experiment_id=e.id AND claimed_at IS NOT NULL) AS experiment_turn
      FROM due JOIN harniqo.experiment_manifests e ON e.id=due.experiment_id
      WHERE (SELECT body->>'action' FROM harniqo.experiment_commands WHERE experiment_id=e.id ORDER BY revision DESC LIMIT 1)
        IN ('start','resume')
    ), ready AS MATERIALIZED (
      SELECT x.*,c.candidate FROM turns x CROSS JOIN LATERAL harniqo.trial_capacity(x.id) c WHERE c.waiting IS NULL
    )
    SELECT q.id FROM ready q JOIN harniqo.trials t ON t.experiment_id=q.id AND t.candidate=q.candidate
      JOIN harniqo.trial_jobs j ON j.experiment_id=t.experiment_id AND j.ordinal=t.ordinal
      WHERE j.run_id IS NULL AND j.issue IS NULL AND j.ready_at<=statement_timestamp()
        AND (j.session_id IS NOT NULL OR j.claim IS NOT NULL OR NOT q.full)
      GROUP BY q.id,q.org_turn,q.project_turn,q.experiment_turn
      ORDER BY q.org_turn NULLS FIRST,q.project_turn NULLS FIRST,q.experiment_turn NULLS FIRST,min(j.ready_at),q.id
  LOOP
    CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended(eid::text,86));
    -- A different replica may have committed between ranking and locking.
    -- Re-read once per experiment, never once per repetition.
    CONTINUE WHEN (SELECT body->>'action' FROM harniqo.experiment_commands WHERE experiment_id=eid
      ORDER BY revision DESC LIMIT 1) NOT IN ('start','resume');
    WITH capacity AS MATERIALIZED (SELECT * FROM harniqo.trial_capacity(eid) WHERE waiting IS NULL)
    SELECT j.* INTO job FROM harniqo.trial_jobs j
      JOIN harniqo.trials t USING(experiment_id,ordinal)
      JOIN capacity c ON c.candidate=t.candidate
      WHERE j.experiment_id=eid AND j.run_id IS NULL AND j.issue IS NULL AND j.ready_at<=statement_timestamp()
        AND (j.session_id IS NOT NULL OR j.claim IS NOT NULL OR NOT (SELECT harniqo.trial_full(eid)))
      ORDER BY j.ready_at,j.ordinal LIMIT 1 FOR UPDATE OF j SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;
    UPDATE harniqo.trial_jobs SET claim=gen_random_uuid(),claimed_at=clock_timestamp(),waiting=NULL,
      preparing_since=coalesce(preparing_since,clock_timestamp()),ready_at=clock_timestamp()+interval '90 seconds'
      WHERE experiment_id=eid AND ordinal=job.ordinal RETURNING * INTO job;
    RETURN job;
  END LOOP;
  RETURN NULL;
END $$;
