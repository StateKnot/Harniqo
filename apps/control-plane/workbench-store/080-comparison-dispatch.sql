-- Only pre-admission work belongs here. After enqueue the Run owns all state.
CREATE TABLE harniqo.comparison_jobs (
  comparison_id uuid NOT NULL REFERENCES harniqo.comparisons(id),
  root_id uuid NOT NULL REFERENCES harniqo.run_targets(session_id),
  ordinal smallint NOT NULL CHECK(ordinal BETWEEN 1 AND 16),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  session_id uuid UNIQUE REFERENCES harniqo.run_targets(session_id),
  run_id uuid UNIQUE REFERENCES harniqo.runs(id),
  issue text,
  queued_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  preparing_since timestamptz,
  PRIMARY KEY(comparison_id,root_id), UNIQUE(comparison_id,ordinal),
  FOREIGN KEY(organization_id,project_id,principal_id,snapshot_id) REFERENCES harniqo.input_snapshots,
  CHECK(run_id IS NULL OR (issue IS NULL AND session_id IS NOT NULL))
);
CREATE INDEX comparison_due ON harniqo.comparison_jobs(ready_at,comparison_id,ordinal)
  WHERE issue IS NULL AND run_id IS NULL;
ALTER TABLE harniqo.comparison_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.comparison_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.comparison_jobs TO CURRENT_USER USING(true);
CREATE POLICY personal_queue ON harniqo.comparison_jobs TO harniqo_control USING(
  organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
  AND principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
) WITH CHECK(
  organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
  AND principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
);
GRANT SELECT,INSERT,UPDATE(session_id,run_id,issue,ready_at,preparing_since) ON harniqo.comparison_jobs TO harniqo_control;

-- Only one dispatcher can admit work for a comparison at a time. A preparation
-- occupies a slot. A stopping/reconciling Run counts until its actual terminal event.
CREATE FUNCTION harniqo.next_comparison_candidate() RETURNS TABLE (
  organization_id uuid,project_id uuid,principal_id uuid,comparison_id uuid,root_id uuid
) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT j.organization_id,j.project_id,j.principal_id,j.comparison_id,j.root_id
  FROM harniqo.comparison_jobs j JOIN harniqo.comparisons c ON c.id=j.comparison_id
  WHERE j.run_id IS NULL AND j.issue IS NULL AND j.ready_at<=statement_timestamp()
    AND (j.session_id IS NOT NULL OR (
      SELECT count(*) FROM harniqo.comparison_jobs o LEFT JOIN harniqo.runs r ON r.id=o.run_id
      WHERE o.comparison_id=j.comparison_id AND o.issue IS NULL AND o.session_id IS NOT NULL
        AND r.ended_at IS NULL
    ) < (c.plan#>>'{draft,concurrency}')::int)
  ORDER BY j.ready_at,j.comparison_id,j.ordinal LIMIT 1 FOR UPDATE OF c,j SKIP LOCKED
$$;

-- Read only the projected state of a project comparison. No prompt, secret,
-- worker connection details or unrelated personal Run is exposed here.
CREATE FUNCTION harniqo.comparison_execution(pid uuid,cid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('comparison_id',c.id,'snapshot_sha256',c.plan->>'snapshot_sha256',
    'can_control',m.can_submit AND m.principal_id=c.principal_id,
    'items',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'root_id',j.root_id,'session_id',j.session_id,'run_id',j.run_id,'attempt_id',r.active_attempt_id,
      'state',coalesce(r.state,CASE WHEN j.issue='CANCELLED' THEN 'cancelled' WHEN j.issue IS NOT NULL THEN 'failed'
        WHEN j.session_id IS NULL THEN 'pending' ELSE 'preparing' END),
      'issue',nullif(j.issue,'CANCELLED')) ORDER BY j.ordinal)
      FROM harniqo.comparison_jobs j LEFT JOIN harniqo.runs r ON r.id=j.run_id
      WHERE j.comparison_id=c.id),'[]'::jsonb))
    FROM harniqo.comparisons c JOIN harniqo.project_memberships m USING(organization_id,project_id)
    WHERE c.organization_id=current_setting('app.organization_id')::uuid AND c.project_id=pid AND c.id=cid
      AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
$$;

-- Check the revision actually charged in the admission transaction.
CREATE FUNCTION harniqo.comparison_receipt(cid uuid,root uuid,rid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT FROM harniqo.comparisons c JOIN harniqo.comparison_workspaces w ON w.comparison_id=c.id
    JOIN harniqo.runs r ON r.session_id=w.session_id
    LEFT JOIN harniqo.run_rate_snapshots rate ON rate.run_id=r.id
    LEFT JOIN harniqo.run_spend_holds hold ON hold.run_id=r.id
    CROSS JOIN LATERAL jsonb_array_elements(c.plan->'candidates') v
    WHERE c.id=cid AND w.root_id=root AND r.id=rid AND v->>'session_id'=root::text
      AND c.principal_id=current_setting('app.principal_id')::uuid AND c.organization_id=current_setting('app.organization_id')::uuid
      AND r.runtime_release_id=w.release_id AND r.budget_policy_id=(c.plan#>>'{budget,budget_policy_id}')::uuid
      AND rate.price_version IS NOT DISTINCT FROM (SELECT price_version FROM harniqo.deployment_rate_cards
        WHERE price_version=(v->>'rate_version')::uuid AND currency IS NOT NULL)
      AND hold.revision_id IS NOT DISTINCT FROM (c.plan#>>'{budget,spend,revision_id}')::uuid)
$$;
REVOKE ALL ON FUNCTION harniqo.next_comparison_candidate(),harniqo.comparison_execution(uuid,uuid),
  harniqo.comparison_receipt(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.next_comparison_candidate(),harniqo.comparison_execution(uuid,uuid),
  harniqo.comparison_receipt(uuid,uuid,uuid) TO harniqo_control;
CREATE TABLE harniqo.comparison_commands(
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  request_key text NOT NULL, comparison_id uuid NOT NULL REFERENCES harniqo.comparisons(id), body jsonb NOT NULL,
  PRIMARY KEY(organization_id,project_id,principal_id,request_key)
);
ALTER TABLE harniqo.comparison_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.comparison_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.comparison_commands TO CURRENT_USER USING(true);
CREATE POLICY author ON harniqo.comparison_commands TO harniqo_control USING(
  organization_id=current_setting('app.organization_id')::uuid AND principal_id=current_setting('app.principal_id')::uuid);
GRANT SELECT,INSERT ON harniqo.comparison_commands TO harniqo_control;
-- Return never-started managed workspaces to the existing preparer's cleanup
-- queue. Never race an active lease or touch a workspace that has seen a Run.
CREATE INDEX comparison_abandoned ON harniqo.comparison_jobs(session_id)
  WHERE issue IS NOT NULL AND session_id IS NOT NULL AND run_id IS NULL;
CREATE FUNCTION harniqo.release_unstarted_comparison() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p harniqo.deployment_preparations;
BEGIN
  SELECT d.* INTO p FROM harniqo.comparison_jobs j
    JOIN harniqo.comparison_workspaces w USING(comparison_id,root_id,session_id)
    JOIN harniqo.deployment_preparations d USING(session_id,workspace_id)
    WHERE j.issue IS NOT NULL AND j.run_id IS NULL AND j.session_id IS NOT NULL AND d.is_branch
      AND d.state IN ('queued','failed','preparing','awaiting_binding','ready')
      AND (d.lease_until IS NULL OR d.lease_until<=clock_timestamp())
      AND NOT EXISTS(SELECT FROM harniqo.runs r WHERE r.session_id=d.session_id)
    LIMIT 1 FOR UPDATE OF d SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE harniqo.hermes_execution_bindings SET enabled=false,ready_until=NULL,configuration_confirmed_until=NULL
    WHERE runtime_instance_id=p.runtime_instance_id;
  UPDATE harniqo.deployment_preparations SET state='cleanup_queued',diagnostic_code=NULL,revision=revision+1,
    lease_until=NULL,lease_token=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp()
    WHERE preparation_id=p.preparation_id;
END $$;
REVOKE ALL ON FUNCTION harniqo.release_unstarted_comparison() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.release_unstarted_comparison() TO harniqo_control;
