-- Only show net one-use inventory for revisions visible in this project's
-- dataset. No identities, hidden criteria or counts of other members' jobs.
CREATE FUNCTION harniqo.grading_availability(pid uuid,epoch uuid,vid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH visible AS MATERIALIZED (
    SELECT harniqo.experiment_tasks(pid,vid) AS tasks
  ), revisions AS (
    SELECT DISTINCT r.id FROM visible
      CROSS JOIN LATERAL jsonb_array_elements(tasks) AS t(task)
      CROSS JOIN LATERAL (VALUES (task),(task->'judge')) AS v(pin)
      JOIN harniqo.verifier_revisions r ON r.id::text=pin->>'version_id' AND r.program_sha256=pin->>'version_sha256'
  ), inventory AS (
    -- Capacity limits simultaneous claims, not the number of clean disks
    -- available across a batch. A finished or expired lease still consumes one.
    SELECT s.revision_id AS id,count(*) AS unused
    FROM harniqo.verification_slots s JOIN harniqo.runner_registrations g USING(runner_id)
    WHERE (g.organization_id,g.project_id,g.platform_epoch)=(current_setting('app.organization_id')::uuid,pid,epoch)
      AND s.enabled AND g.revoked_at IS NULL AND g.capacity>0
      AND g.fingerprint IS NOT NULL AND g.build_id IS NOT NULL AND g.heartbeat_until>statement_timestamp()
      AND date_trunc('second',g.certificate_expires_at)>date_trunc('second',statement_timestamp())+interval '10 seconds'
      AND NOT EXISTS(SELECT FROM harniqo.verification_leases l WHERE l.resource_id=s.resource_id)
    GROUP BY s.revision_id
  ), waiting AS (
    -- Match the existing queue in claim_verification (093) without claiming.
    SELECT a.verifier_revision_id AS id,count(*) AS pending
    FROM harniqo.verification_attempts a JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE (a.organization_id,a.project_id,a.platform_epoch)=(current_setting('app.organization_id')::uuid,pid,epoch)
      AND m.can_read AND m.can_submit
      AND NOT EXISTS(SELECT FROM harniqo.verification_leases WHERE verification_attempt_id=a.id)
      AND NOT EXISTS(SELECT FROM harniqo.score_results WHERE verification_attempt_id=a.id)
    GROUP BY a.verifier_revision_id
  )
  SELECT jsonb_build_object('dataset_id',vid,'versions',coalesce((
    SELECT jsonb_agg(jsonb_build_object('version_id',id,
      'available',greatest(0,coalesce(unused,0)-coalesce(pending,0))) ORDER BY id)
    FROM revisions LEFT JOIN inventory USING(id) LEFT JOIN waiting USING(id)
  ),'[]'::jsonb))
  FROM visible WHERE tasks IS NOT NULL
$$;
REVOKE ALL ON FUNCTION harniqo.grading_availability(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.grading_availability(uuid,uuid,uuid) TO harniqo_control;
