-- Terminal Runs release their active attempt. Keep the comparison's own
-- attempt visible alongside its result, metrics and export. Only Trials can
-- have a retry. A candidate stopped before allocation still has no attempt.
CREATE OR REPLACE FUNCTION harniqo.comparison_execution(pid uuid,cid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('comparison_id',c.id,'snapshot_sha256',c.plan->>'snapshot_sha256',
    'can_control',m.can_submit AND m.principal_id=c.principal_id,
    'items',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'root_id',j.root_id,'session_id',j.session_id,'run_id',j.run_id,
      'attempt_id',coalesce(r.active_attempt_id,h.attempt_id),
      'state',coalesce(r.state,CASE WHEN j.issue='CANCELLED' THEN 'cancelled' WHEN j.issue IS NOT NULL THEN 'failed'
        WHEN j.session_id IS NULL THEN 'pending' ELSE 'preparing' END),
      'issue',nullif(j.issue,'CANCELLED')) ORDER BY j.ordinal)
      FROM harniqo.comparison_jobs j LEFT JOIN harniqo.runs r ON r.id=j.run_id
      LEFT JOIN harniqo.hermes_attempts h ON r.state IN ('succeeded','failed','cancelled')
        AND h.retry_of IS NULL AND (h.organization_id,h.project_id,h.principal_id,h.run_id)=
          (r.organization_id,r.project_id,r.principal_id,r.id)
      WHERE j.comparison_id=c.id),'[]'::jsonb))
    FROM harniqo.comparisons c JOIN harniqo.project_memberships m USING(organization_id,project_id)
    WHERE c.organization_id=current_setting('app.organization_id')::uuid AND c.project_id=pid AND c.id=cid
      AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
$$;
