-- Interactive re-execution never reopens a terminal Run. Keep the original
-- evidence and allow at most one directly linked successor, even across clients.
ALTER TABLE harniqo.runs ADD COLUMN rerun_of uuid,
  ADD FOREIGN KEY (organization_id,project_id,principal_id,rerun_of)
    REFERENCES harniqo.runs(organization_id,project_id,principal_id,id),
  ADD CHECK (rerun_of<>id);
CREATE UNIQUE INDEX one_explicit_rerun ON harniqo.runs(rerun_of) WHERE rerun_of IS NOT NULL;

-- Record only the provider HTTP status on the first confirmed delivery.
-- Older gateways can continue using the original three-argument function.
ALTER TABLE harniqo.workspace_model_requests ADD COLUMN upstream_status integer CHECK (upstream_status BETWEEN 200 AND 599);
CREATE INDEX model_requests_by_run ON harniqo.workspace_model_requests(run_id,authorized_at DESC,request_id DESC);
CREATE FUNCTION harniqo.confirm_model_response(resource uuid, attempt uuid, request uuid, status integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE bound_run uuid;
BEGIN
  UPDATE harniqo.workspace_model_requests m SET response_at=clock_timestamp(),upstream_status=status
    FROM harniqo.run_model_budgets b JOIN harniqo.workspace_model_gateways g USING(resource_id)
    WHERE g.gateway_login=session_user AND g.resource_id=resource AND m.run_id=b.run_id
      AND m.attempt_id=attempt AND m.request_id=request AND m.response_at IS NULL
    RETURNING m.run_id INTO bound_run;
  IF FOUND THEN
    UPDATE harniqo.run_model_budgets SET confirmed_responses=confirmed_responses+1 WHERE run_id=bound_run;
  END IF;
END $$;
REVOKE ALL ON FUNCTION harniqo.confirm_model_response(uuid,uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.confirm_model_response(uuid,uuid,uuid,integer) TO harniqo_model_gateway;

CREATE FUNCTION harniqo.run_recovery(rid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'previous_run_id',r.rerun_of,'next_run_id',child.id,
    'category',CASE
      WHEN r.state='reconciling' THEN 'uncertain'
      WHEN r.state<>'failed' THEN NULL
      WHEN r.continuation_refusal IS NOT NULL THEN 'continuation'
      WHEN e.platform->'payload'->>'reason'='project_submission_revoked' THEN 'authorization'
      WHEN b.last_denial IS NOT NULL THEN 'budget'
      WHEN latest.upstream_status IN (401,403) THEN 'model_authorization'
      WHEN latest.upstream_status=429 THEN 'model_rate_limit'
      WHEN latest.upstream_status>=400 THEN 'model'
      ELSE 'execution' END,
    'last_event_at',to_char(e.persisted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'can_rerun',r.state='failed' AND m.can_submit AND r.continuation_refusal IS NULL AND child.id IS NULL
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
REVOKE ALL ON FUNCTION harniqo.run_recovery(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.run_recovery(uuid) TO harniqo_control;
