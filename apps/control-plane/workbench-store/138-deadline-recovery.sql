-- Reopen host-enforced execution deadlines with their original recovery guidance.
CREATE OR REPLACE FUNCTION harniqo.run_recovery(rid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'previous_run_id',r.rerun_of,'next_run_id',child.id,
    'category',CASE
      WHEN r.state='reconciling' THEN 'uncertain'
      WHEN r.state<>'failed' THEN NULL
      WHEN r.continuation_refusal IS NOT NULL THEN 'continuation'
      WHEN e.platform->'payload'->>'reason'='project_submission_revoked' THEN 'authorization'
      WHEN e.platform->'payload'->>'reason'='execution_deadline' THEN 'execution_deadline'
      WHEN t.harness IN ('hermes','openclaw') AND e.platform->'payload'->>'reason'='model_mismatch' THEN 'model_mismatch'
      WHEN t.harness IN ('opencode','octop') AND e.platform->'payload'->>'reason' IN
        ('native_authorization','model_mismatch','file_boundary','model_authorization') THEN e.platform->'payload'->>'reason'
      WHEN b.last_denial IS NOT NULL THEN 'budget'
      WHEN latest.upstream_status IN (401,403) THEN 'model_authorization'
      WHEN latest.upstream_status=429 THEN 'model_rate_limit'
      WHEN latest.upstream_status>=400 THEN 'model'
      ELSE 'execution' END,
    'last_event_at',to_char(e.persisted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'can_rerun',r.history_removed_at IS NULL AND r.state='failed' AND m.can_submit
      AND NOT EXISTS(SELECT FROM harniqo.input_snapshots s WHERE (s.organization_id,s.project_id,s.principal_id,s.id)=
        (r.organization_id,r.project_id,r.principal_id,r.input_snapshot_id) AND s.removed_at IS NOT NULL)
      AND r.continuation_refusal IS NULL AND child.id IS NULL
      AND t.enabled AND a.mode='accepting' AND t.deployment_revision_id=r.deployment_revision_id
      AND t.configuration_revision_id=r.configuration_revision_id AND t.budget_policy_id=r.budget_policy_id
      AND NOT EXISTS (SELECT FROM harniqo.hermes_attempts h WHERE h.workspace_id=r.workspace_id AND h.released_at IS NULL)
      AND NOT EXISTS (SELECT FROM harniqo.runs other WHERE other.session_id=r.session_id
        AND other.id<>r.id AND (other.ended_at IS NULL OR other.accepted_at>=r.accepted_at))
  ))
  FROM harniqo.runs r JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    JOIN harniqo.run_targets t USING(organization_id,project_id,principal_id,session_id,workspace_id)
    JOIN harniqo.deployment_admissions a USING(organization_id,project_id,deployment_id)
    LEFT JOIN harniqo.runs child ON child.rerun_of=r.id
    LEFT JOIN harniqo.run_events e ON e.run_id=r.id AND e.seq=r.last_seq
    LEFT JOIN harniqo.run_model_budgets b ON b.run_id=r.id
    LEFT JOIN LATERAL (SELECT upstream_status FROM harniqo.workspace_model_requests q
      WHERE q.run_id=r.id ORDER BY q.authorized_at DESC,q.request_id DESC LIMIT 1) latest ON true
  WHERE r.organization_id=current_setting('app.organization_id')::uuid
    AND r.principal_id=current_setting('app.principal_id')::uuid AND m.can_read AND r.id=rid
    AND (r.state IN ('failed','reconciling') OR r.rerun_of IS NOT NULL)
$$;
