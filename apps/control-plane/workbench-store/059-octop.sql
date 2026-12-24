-- The native dashboard thread belongs to one dedicated Octop service binding.
ALTER TABLE harniqo.run_targets DROP CONSTRAINT run_targets_harness_check,
  ADD CONSTRAINT run_targets_harness_check CHECK (harness IN ('hermes','openclaw','opencode','octop')),
  ADD COLUMN octop_thread_id text,
  ADD CONSTRAINT octop_binding CHECK (
    (harness='octop' AND octop_thread_id IS NOT NULL AND octop_thread_id ~ '^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$')
    OR (harness<>'octop' AND octop_thread_id IS NULL));
CREATE UNIQUE INDEX one_octop_thread ON harniqo.run_targets(octop_thread_id)
  WHERE octop_thread_id IS NOT NULL;

CREATE OR REPLACE FUNCTION harniqo.keep_target_harness() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.opencode_session_id IS DISTINCT FROM OLD.opencode_session_id OR NEW.octop_thread_id IS DISTINCT FROM OLD.octop_thread_id OR NEW.harness<>OLD.harness OR NEW.output_approval<>OLD.output_approval THEN
    RAISE EXCEPTION 'immutable_target_harness';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER keep_target_harness ON harniqo.run_targets;
CREATE TRIGGER keep_target_harness BEFORE UPDATE OF harness,output_approval,opencode_session_id,octop_thread_id ON harniqo.run_targets
  FOR EACH ROW EXECUTE FUNCTION harniqo.keep_target_harness();

CREATE OR REPLACE FUNCTION harniqo.missing_features(doc jsonb,features text[],files_enabled boolean) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT ARRAY(SELECT DISTINCT f FROM unnest(features) f WHERE
    doc IS NULL OR coalesce(doc->>'harness','') NOT IN ('hermes','openclaw','opencode','octop')
    OR (doc->>'harness'='openclaw' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '2026.10.8'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad'
      OR f IN ('clarification','strong_stop')))
    OR (doc->>'harness'='octop' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '1.0.3b1'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:8dbb51439f4ff7597352035e30e7d0099e3ba6e143fd538c9a2f4a4cd0f932c7'
      OR f NOT IN ('new_session','native_resume')))
    OR (doc->>'harness'='opencode' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '1.19.5'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c'
      OR f NOT IN ('new_session','native_resume','usage','tool_approval','files')))
    OR doc->>'integration_mode' IS DISTINCT FROM 'managed_native'
    OR doc->>'stage' NOT IN ('stable','preview')
    OR doc->'features'->(CASE WHEN f='strong_stop' THEN 'reliable_stop' ELSE f END)->>'status' IS DISTINCT FROM 'supported'
    OR (f='strong_stop' AND doc->>'stop_guarantee' NOT IN ('process_tree','workspace_vm'))
    OR (f='files' AND NOT files_enabled) ORDER BY f)
$$;

CREATE OR REPLACE FUNCTION harniqo.run_recovery(rid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'previous_run_id',r.rerun_of,'next_run_id',child.id,
    'category',CASE
      WHEN r.state='reconciling' THEN 'uncertain'
      WHEN r.state<>'failed' THEN NULL
      WHEN r.continuation_refusal IS NOT NULL THEN 'continuation'
      WHEN e.platform->'payload'->>'reason'='project_submission_revoked' THEN 'authorization'
      WHEN t.harness IN ('opencode','octop') AND e.platform->'payload'->>'reason' IN
        ('native_authorization','model_mismatch','file_boundary','model_authorization') THEN e.platform->'payload'->>'reason'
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
