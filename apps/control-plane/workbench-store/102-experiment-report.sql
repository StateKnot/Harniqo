-- Do not assign migration time to older jobs. ready_at is a moving retry deadline.
ALTER TABLE harniqo.trial_jobs ADD COLUMN queued_at timestamptz, ADD COLUMN admission_closed_at timestamptz;
ALTER TABLE harniqo.trial_jobs ALTER COLUMN queued_at SET DEFAULT statement_timestamp();
CREATE FUNCTION harniqo.close_trial_admission() RETURNS trigger LANGUAGE plpgsql
  SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.admission_closed_at:=clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.close_trial_admission() FROM PUBLIC;
CREATE TRIGGER close_trial_admission BEFORE UPDATE OF issue ON harniqo.trial_jobs
  FOR EACH ROW WHEN (OLD.issue IS NULL AND NEW.issue IS NOT NULL)
  EXECUTE FUNCTION harniqo.close_trial_admission();

-- Only the owner with current project read access can request itemized
-- execution/financial facts. Exclude prompts, object keys and private evidence.
CREATE FUNCTION harniqo.report_facts(pid uuid,eid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH plan AS MATERIALIZED (
  SELECT e.id,e.manifest,e.author_id,e.organization_id
  FROM harniqo.experiment_manifests e JOIN harniqo.project_memberships m USING(organization_id,project_id)
  WHERE (e.organization_id,e.project_id,e.id)=(current_setting('app.organization_id')::uuid,pid,eid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.principal_id=e.author_id AND m.can_read
), jobs AS MATERIALIZED (
  SELECT t.ordinal,t.trial_id,t.candidate,t.task,t.repetition,j.queued_at,j.admission_closed_at,
    e.manifest->'tasks'->(t.task-1) AS pin,r.id AS run_id,r.started_at,r.ended_at,
    coalesce(r.ended_at,statement_timestamp()) AS until_at,
    a.attempt_id,x.allocated_at,coalesce(r.events_pruned_through>0,false) AS pruned
  FROM plan e JOIN harniqo.trials t ON t.experiment_id=e.id
    LEFT JOIN harniqo.trial_jobs j ON (j.experiment_id,j.ordinal,j.principal_id)=(t.experiment_id,t.ordinal,e.author_id)
    LEFT JOIN harniqo.runs r ON (r.id,r.organization_id,r.project_id,r.principal_id)=(j.run_id,e.organization_id,pid,e.author_id)
    LEFT JOIN harniqo.hermes_attempts a ON a.run_id=r.id AND a.retry_of IS NULL
    LEFT JOIN harniqo.attempt_environment_usage x ON x.attempt_id=a.attempt_id
), interactions AS (
  SELECT a.run_id,a.created_at,coalesce(a.decided_at,a.expires_at) AS until_at,
    (a.decided_at IS NOT NULL)::integer AS decisions,0 AS answers
  FROM jobs j JOIN harniqo.output_approvals a ON a.run_id=j.run_id
  UNION ALL
  SELECT q.run_id,q.created_at,coalesce(q.answered_at,q.expires_at),0,(q.answered_at IS NOT NULL)::integer
  FROM jobs j JOIN harniqo.input_requests q ON q.run_id=j.run_id
), waits AS (
  SELECT j.run_id,sum(i.decisions) AS decisions,sum(i.answers) AS answers,
    range_agg(tstzrange(greatest(i.created_at,j.started_at),least(i.until_at,j.until_at),'[)'))
      FILTER(WHERE j.started_at IS NOT NULL AND greatest(i.created_at,j.started_at)<least(i.until_at,j.until_at)) AS spans
  FROM jobs j JOIN interactions i ON i.run_id=j.run_id GROUP BY j.run_id
), grading AS (
  SELECT v.trial_id,min(v.requested_at) AS requested_at,
    CASE WHEN count(l.finished_at)=count(*) THEN max(l.finished_at) ELSE statement_timestamp() END AS until_at
  FROM plan e JOIN harniqo.verification_attempts v ON v.experiment_id=e.id
    LEFT JOIN harniqo.verification_leases l ON l.verification_attempt_id=v.id
  GROUP BY v.trial_id
)
SELECT jsonb_agg(jsonb_build_object(
  'ordinal',j.ordinal,'trial_id',j.trial_id,'candidate',j.candidate,'task',j.task,'repetition',j.repetition,
  'first_attempt_id',j.attempt_id,'pruned',j.pruned,
  'wait_ms',harniqo.elapsed_ms(j.queued_at,coalesce(j.allocated_at,j.admission_closed_at,j.until_at)),
  'startup_ms',harniqo.elapsed_ms(j.allocated_at,coalesce(j.started_at,j.until_at)),
  'execution_ms',CASE WHEN j.until_at>=j.started_at THEN greatest(0,harniqo.elapsed_ms(j.started_at,j.until_at)-human.ms) END,
  'human_ms',CASE WHEN j.started_at IS NOT NULL THEN human.ms END,
  'grading_ms',harniqo.elapsed_ms(g.requested_at,g.until_at),
  'decisions',coalesce(w.decisions,0),'answers',coalesce(w.answers,0),
  'requires_file',j.pin->>'verifier' IN ('artifact_sha256','file','code'),
  'archive_id',va.verification_attempt_id,'artifact_id',v.artifact_id,'digest',v.artifact_sha256,
  'output_intact',CASE WHEN v.id IS NOT NULL THEN
    encode(sha256(convert_to(coalesce(r.output_text,''),'UTF8')),'hex')=v.output_sha256 END
) ORDER BY j.ordinal)
FROM jobs j LEFT JOIN waits w ON w.run_id=j.run_id
  LEFT JOIN grading g ON g.trial_id=j.trial_id
  LEFT JOIN harniqo.runs r ON r.id=j.run_id
  LEFT JOIN harniqo.harbor_exchanges h ON h.run_id=j.run_id AND h.disposition='confirmed' AND h.receipt->>'state'='succeeded'
  LEFT JOIN harniqo.verification_attempts v ON v.trial_id=j.trial_id AND v.agent_attempt_id=h.attempt_id
    AND v.verifier_revision_id::text=j.pin->>'version_id'
  LEFT JOIN harniqo.verification_archives va ON va.verification_attempt_id=v.id
  CROSS JOIN LATERAL (SELECT coalesce(sum(harniqo.elapsed_ms(lower(s),upper(s))),0) AS ms FROM unnest(w.spans) s) human
$$;
REVOKE ALL ON FUNCTION harniqo.report_facts(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.report_facts(uuid,uuid) TO harniqo_control;
