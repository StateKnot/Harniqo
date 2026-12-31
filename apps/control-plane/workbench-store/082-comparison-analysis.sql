-- Failures before admission have no Run end timestamp. Do not backdate old failures.
ALTER TABLE harniqo.comparison_jobs ADD COLUMN closed_at timestamptz;
CREATE FUNCTION harniqo.close_comparison_job() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.closed_at:=clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER comparison_job_closed BEFORE UPDATE OF issue ON harniqo.comparison_jobs
  FOR EACH ROW WHEN (OLD.issue IS NULL AND NEW.issue IS NOT NULL)
  EXECUTE FUNCTION harniqo.close_comparison_job();

CREATE TABLE harniqo.comparison_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,project_id uuid NOT NULL,author_id uuid NOT NULL,
  comparison_id uuid NOT NULL,request_key text NOT NULL,review jsonb NOT NULL,
  root_id uuid GENERATED ALWAYS AS ((review->>'root_id')::uuid) STORED NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE(organization_id,project_id,author_id,request_key),
  FOREIGN KEY(comparison_id,root_id) REFERENCES harniqo.comparison_jobs(comparison_id,root_id),
  CHECK ((review->>'kind' IN ('choice','note') AND length(review->>'task_scope') BETWEEN 1 AND 256
    AND length(review->>'reason') BETWEEN 1 AND 2048) IS TRUE)
);
CREATE INDEX comparison_review_page ON harniqo.comparison_reviews(comparison_id,created_at DESC,id DESC);
ALTER TABLE harniqo.comparison_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.comparison_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.comparison_reviews TO CURRENT_USER USING(true);
CREATE POLICY project_read ON harniqo.comparison_reviews FOR SELECT TO harniqo_control USING (
  organization_id=current_setting('app.organization_id')::uuid AND EXISTS (
    SELECT FROM harniqo.comparisons c WHERE (c.organization_id,c.project_id,c.id)=
      (comparison_reviews.organization_id,comparison_reviews.project_id,comparison_reviews.comparison_id)));
CREATE POLICY project_review ON harniqo.comparison_reviews FOR INSERT TO harniqo_control WITH CHECK (
  organization_id=current_setting('app.organization_id')::uuid AND author_id=current_setting('app.principal_id')::uuid
  AND EXISTS (SELECT FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=
    (comparison_reviews.organization_id,comparison_reviews.project_id,comparison_reviews.author_id)
    AND m.can_read AND m.can_submit)
  AND EXISTS (SELECT FROM harniqo.comparisons c WHERE (c.organization_id,c.project_id,c.id)=
    (comparison_reviews.organization_id,comparison_reviews.project_id,comparison_reviews.comparison_id)
    AND c.plan->>'snapshot_sha256'=review->>'snapshot_sha256'));
GRANT SELECT,INSERT ON harniqo.comparison_reviews TO harniqo_control;

CREATE INDEX comparison_approval_count ON harniqo.output_approvals(run_id) WHERE decided_at IS NOT NULL;
CREATE INDEX comparison_answer_count ON harniqo.input_requests(run_id) WHERE answered_at IS NOT NULL;
CREATE FUNCTION harniqo.elapsed_ms(start_time timestamptz,end_time timestamptz) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN end_time>=start_time THEN (extract(epoch FROM end_time-start_time)*1000)::bigint END
$$;
REVOKE ALL ON FUNCTION harniqo.elapsed_ms(timestamptz,timestamptz) FROM PUBLIC;

-- This calculation only uses a frozen price and observed usage, never a live catalog or hold.
CREATE FUNCTION harniqo.comparison_estimates(p harniqo.run_rate_snapshots,u harniqo.attempt_model_usage,duration_ms bigint)
RETURNS TABLE(model numeric,environment numeric) LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN u.precision='actual' AND p.model=u.served_model
    AND (u.total_tokens IS NULL OR u.total_tokens=u.input_tokens+u.output_tokens)
    THEN (u.input_tokens*p.input_per_million+u.output_tokens*p.output_per_million)*0.000001 END,
    duration_ms*p.environment_per_second*0.001
$$;
REVOKE ALL ON FUNCTION harniqo.comparison_estimates(harniqo.run_rate_snapshots,harniqo.attempt_model_usage,bigint) FROM PUBLIC;

-- The claim is the boundary between waiting for an exclusive workspace and
-- starting the native Run. Price only complete measurements. A reconciled
-- statement replaces the estimate, even for failed or cancelled Runs.
CREATE FUNCTION harniqo.comparison_metrics(pid uuid,cid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH jobs AS (
  SELECT j.root_id,j.ordinal,j.queued_at,j.issue,j.closed_at,r.id,r.organization_id,r.principal_id,
    r.started_at,r.ended_at,r.events_pruned_through,e.allocated_at,e.attempt_id,e.duration_ms,
    CASE WHEN j.issue IS NOT NULL THEN j.closed_at ELSE coalesce(r.ended_at,statement_timestamp()) END AS until_at
  FROM harniqo.comparisons c JOIN harniqo.project_memberships m USING(organization_id,project_id)
  JOIN harniqo.comparison_jobs j ON (j.organization_id,j.project_id,j.principal_id,j.comparison_id)=
    (c.organization_id,c.project_id,c.principal_id,c.id)
  LEFT JOIN harniqo.runs r ON (r.organization_id,r.project_id,r.principal_id,r.session_id,r.id)=
    (j.organization_id,j.project_id,j.principal_id,j.session_id,j.run_id)
  LEFT JOIN harniqo.attempt_environment_usage e ON (e.organization_id,e.project_id,e.principal_id,e.run_id)=
    (r.organization_id,r.project_id,r.principal_id,r.id)
  WHERE c.organization_id=current_setting('app.organization_id')::uuid AND c.project_id=pid AND c.id=cid
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
)
SELECT coalesce(jsonb_agg(jsonb_build_object(
  'root_id',j.root_id,'run_id',j.id,'attempt_id',j.attempt_id,
  'wait_ms',CASE WHEN j.allocated_at IS NOT NULL OR (j.attempt_id IS NULL AND j.started_at IS NULL)
    THEN harniqo.elapsed_ms(date_trunc('milliseconds',j.queued_at),coalesce(j.allocated_at,j.until_at)) END,
  'startup_ms',harniqo.elapsed_ms(j.allocated_at,coalesce(j.started_at,j.until_at)),
  'execution_ms',harniqo.elapsed_ms(j.started_at,j.until_at),
  'active_phase',CASE WHEN j.issue IS NULL AND j.ended_at IS NULL THEN
    CASE WHEN j.started_at IS NOT NULL THEN 'executing' WHEN j.allocated_at IS NOT NULL THEN 'starting'
      WHEN j.attempt_id IS NULL THEN 'waiting' END END,
  'tool_starts',CASE WHEN j.id IS NOT NULL THEN tools.starts END,
  'tool_completions',CASE WHEN j.id IS NOT NULL THEN tools.completions END,
  'tool_failures',CASE WHEN j.id IS NOT NULL THEN tools.failures END,
  'events_pruned',coalesce(j.events_pruned_through>0,false),
  'decisions',CASE WHEN j.id IS NOT NULL THEN (SELECT count(*) FROM harniqo.output_approvals a
    WHERE a.run_id=j.id AND a.decided_at IS NOT NULL) END,
  'answers',CASE WHEN j.id IS NOT NULL THEN (SELECT count(*) FROM harniqo.input_requests q
    WHERE q.run_id=j.id AND q.answered_at IS NOT NULL) END,
  'input_tokens',u.input_tokens,'output_tokens',u.output_tokens,'environment_ms',j.duration_ms,'billing',h.state,
  'model_cost',CASE WHEN bill.model IS NOT NULL THEN jsonb_build_object('precision','actual','currency',v.currency,
      'settlement_id',s.settlement_id,'amount',trim_scale(bill.model)::text)
    WHEN h.state IS DISTINCT FROM 'settled' AND estimate.model IS NOT NULL
    THEN jsonb_build_object('precision','estimated','price_version',p.price_version,'currency',p.currency,
      'amount',trim_scale(estimate.model)::text)
    ELSE '{"precision":"unknown"}'::jsonb END,
  'environment_cost',CASE WHEN bill.environment IS NOT NULL THEN jsonb_build_object('precision','actual','currency',v.currency,
      'settlement_id',s.settlement_id,'amount',trim_scale(bill.environment)::text)
    WHEN h.state IS DISTINCT FROM 'settled' AND estimate.environment IS NOT NULL
    THEN jsonb_build_object('precision','estimated','price_version',p.price_version,'currency',p.currency,
      'amount',trim_scale(estimate.environment)::text)
    ELSE '{"precision":"unknown"}'::jsonb END
) ORDER BY j.ordinal),'[]')
FROM jobs j LEFT JOIN harniqo.attempt_model_usage u
  ON u.run_id=j.id AND u.attempt_id=j.attempt_id AND u.precision='actual'
LEFT JOIN harniqo.run_rate_snapshots p ON p.run_id=j.id
LEFT JOIN LATERAL harniqo.comparison_estimates(p,u,j.duration_ms) estimate ON true
LEFT JOIN harniqo.run_spend_holds h ON h.run_id=j.id
LEFT JOIN harniqo.project_spend_revisions v ON v.revision_id=h.revision_id
LEFT JOIN harniqo.run_spend_statements s ON s.settlement_id=h.settlement_id AND s.run_id=j.id
LEFT JOIN LATERAL (
  SELECT CASE WHEN count(*)=count(entry->>'model') THEN sum((entry->>'model')::numeric) END AS model,
    CASE WHEN count(*)=count(entry->>'environment') THEN sum((entry->>'environment')::numeric) END AS environment
    FROM jsonb_array_elements(s.charges) entry
) bill ON true
LEFT JOIN LATERAL (
  SELECT count(*) FILTER(WHERE source->>'type'='tool.started') AS starts,
    count(*) FILTER(WHERE source->>'type'='tool.completed') AS completions,
    count(*) FILTER(WHERE source->>'type'='tool.completed' AND source#>>'{payload,outcome}'='failed') AS failures
  FROM harniqo.run_events e WHERE (e.organization_id,e.project_id,e.principal_id,e.run_id)=
    (j.organization_id,pid,j.principal_id,j.id)
) tools ON true
$$;
REVOKE ALL ON FUNCTION harniqo.comparison_metrics(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.comparison_metrics(uuid,uuid) TO harniqo_control;
