-- Keep execution/billing identity. Remove the original prompt, projection and
-- any replay or Runner copy as one transaction. Audit has its own lifetime.
ALTER TABLE harniqo.runs ADD COLUMN history_removed_at timestamptz,
  ADD CONSTRAINT removed_history_payload CHECK(history_removed_at IS NULL OR
    (ended_at IS NOT NULL AND prompt='〔运行历史已清理〕' AND output_text IS NOT DISTINCT FROM ''
     AND events_pruned_through=last_seq));
CREATE INDEX retained_run_history ON harniqo.runs(id) WHERE history_removed_at IS NULL AND ended_at IS NOT NULL;
CREATE INDEX retained_approval_audit ON harniqo.output_approval_audit(approval_id);
CREATE INDEX retained_question_audit ON harniqo.input_audit(request_id);
CREATE INDEX retained_approvals ON harniqo.output_approvals(run_id);
CREATE INDEX retained_questions ON harniqo.input_requests(run_id);
CREATE TABLE harniqo.content_removals(
  run_id uuid NOT NULL REFERENCES harniqo.runs(id),
  category text NOT NULL CHECK(category IN ('history','audit')),
  changed int NOT NULL CHECK(changed>0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(run_id,category)
);
CREATE TRIGGER immutable_content_removals BEFORE UPDATE OR DELETE ON harniqo.content_removals
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
CREATE TABLE harniqo.content_cursor(category text PRIMARY KEY,last_id uuid);
INSERT INTO harniqo.content_cursor VALUES('history',NULL),('audit',NULL);
REVOKE ALL ON harniqo.content_removals,harniqo.content_cursor
  FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api,harniqo_runner_operator;

-- A read that raced removal cannot commit a new retry or branch afterwards.
CREATE FUNCTION harniqo.live_history_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE source_id uuid; removed timestamptz;
BEGIN
  IF TG_TABLE_NAME='runs' THEN source_id:=NEW.rerun_of;
  ELSIF TG_TABLE_NAME='session_branches' THEN source_id:=NEW.source_run_id;
  ELSE source_id:=NEW.run_id; END IF;
  SELECT history_removed_at INTO removed FROM harniqo.runs WHERE id=source_id FOR SHARE;
  IF TG_TABLE_NAME IN ('input_requests','output_approvals') THEN
    IF EXISTS(SELECT FROM harniqo.content_removals WHERE run_id=source_id AND category='audit') THEN
      RAISE EXCEPTION 'audit_removed' USING ERRCODE='HQ062';
    END IF;
  ELSIF removed IS NOT NULL THEN RAISE EXCEPTION 'history_removed' USING ERRCODE='HQ062'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.live_history_source() FROM PUBLIC;
CREATE TRIGGER check_retained_retry_source BEFORE INSERT ON harniqo.runs FOR EACH ROW
  WHEN (NEW.rerun_of IS NOT NULL) EXECUTE FUNCTION harniqo.live_history_source();
CREATE TRIGGER retained_branch_source BEFORE INSERT ON harniqo.session_branches FOR EACH ROW
  EXECUTE FUNCTION harniqo.live_history_source();
CREATE TRIGGER retained_question_source BEFORE INSERT ON harniqo.input_requests FOR EACH ROW
  EXECUTE FUNCTION harniqo.live_history_source();
CREATE TRIGGER retained_approval_source BEFORE INSERT ON harniqo.output_approvals FOR EACH ROW
  EXECUTE FUNCTION harniqo.live_history_source();
CREATE TRIGGER retained_event_source BEFORE INSERT ON harniqo.run_events FOR EACH ROW
  EXECUTE FUNCTION harniqo.live_history_source();

-- Completion side effects run on first publication only. A later removal
-- must not re-publish an artifact, advance a stream, or bill a second time.
DROP TRIGGER runner_result_artifacts ON harniqo.runner_assignments;
CREATE TRIGGER runner_result_artifacts BEFORE UPDATE OF terminal_result ON harniqo.runner_assignments
  FOR EACH ROW WHEN (OLD.terminal_result IS NULL AND NEW.artifact_manifest IS NOT NULL AND NEW.terminal_result->>'state'='succeeded')
  EXECUTE FUNCTION harniqo.runner_result_artifacts();
DROP TRIGGER finish_runner_events ON harniqo.runner_assignments;
CREATE TRIGGER finish_runner_events AFTER UPDATE OF terminal_result ON harniqo.runner_assignments
  FOR EACH ROW WHEN (OLD.terminal_result IS NULL AND NEW.terminal_result ? 'event_follow')
  EXECUTE FUNCTION harniqo.finish_runner_events();
ALTER TABLE harniqo.runner_assignments ADD COLUMN removed_result_sha256 bytea;

CREATE OR REPLACE FUNCTION harniqo.access_runner_assignment_base(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,action text,result jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations%ROWTYPE; a harniqo.runner_assignments%ROWTYPE; r harniqo.runs%ROWTYPE;
    h harniqo.hermes_attempts%ROWTYPE; current_binding jsonb; command_id uuid; outcome text; reply text; resumed boolean;
    hard_deadline timestamptz; native_ref jsonb; authorized boolean; source_context jsonb; block_id uuid; prior_sequence bigint; event_count integer;
BEGIN
    reg:=harniqo.lock_runner(fp,epoch,build,policy);
    SELECT * INTO a FROM harniqo.runner_assignments WHERE id=aid AND runner_id=reg.runner_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown_runner_assignment' USING ERRCODE='42501'; END IF;
    -- All writers (maintenance, cancellation, completion) lock the Run first.
    SELECT * INTO STRICT r FROM harniqo.runs WHERE id=a.run_id FOR UPDATE;
    SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid FOR UPDATE;
    SELECT * INTO STRICT h FROM harniqo.hermes_attempts WHERE attempt_id=a.attempt_id;
    current_binding:=jsonb_build_object('platform_epoch',h.platform_epoch,'lease_generation',h.lease_generation);
    IF binding IS DISTINCT FROM current_binding OR h.platform_epoch<>epoch THEN RAISE EXCEPTION 'lease_mismatch' USING ERRCODE='HQ409'; END IF;
    IF a.terminal_result IS NOT NULL THEN
        IF action='complete' AND ((a.removed_result_sha256 IS NULL AND a.terminal_result=result)
          OR a.removed_result_sha256=sha256(convert_to(result::text,'UTF8'))) THEN RETURN jsonb_build_object('state',r.state,'run_id',r.id); END IF;
        RAISE EXCEPTION 'assignment_terminal' USING ERRCODE='HQ410';
    END IF;
    SELECT a.issued_at+make_interval(secs=>(v.snapshot->'limits'->>'wall_time_seconds')::integer)
      INTO STRICT hard_deadline FROM harniqo.deployment_configuration_revisions v WHERE v.deployment_revision_id=r.deployment_revision_id;
    authorized:=a.expires_at>clock_timestamp() AND hard_deadline>clock_timestamp() AND r.state NOT IN ('stopping','reconciling')
      AND harniqo.runner_execution_allowed(r);
    IF action IN ('renew','input') AND NOT authorized THEN RAISE EXCEPTION 'assignment_execution_withdrawn' USING ERRCODE='HQ409'; END IF;
    IF action='renew' THEN
        UPDATE harniqo.runner_assignments SET expires_at=least(reg.certificate_expires_at,hard_deadline,clock_timestamp()+interval '30 seconds')
          WHERE id=aid RETURNING * INTO a;
        RETURN harniqo.runner_assignment_view(a);
    END IF;
    SELECT EXISTS(SELECT FROM harniqo.runs old WHERE old.session_id=r.session_id AND old.id<>r.id
      AND old.native_session->>'native_id'=h.native_session_id AND old.native_session->>'runtime_instance_id'=h.runtime_instance_id::text
      AND old.native_session->>'instance_generation'=h.instance_generation::text) INTO resumed;
    IF action='input' THEN
        SELECT id INTO STRICT command_id FROM harniqo.commands WHERE resource_id=r.id AND operation='submit_run';
        UPDATE harniqo.hermes_attempts SET start_authorized_at=coalesce(start_authorized_at,clock_timestamp()) WHERE attempt_id=h.attempt_id;
        RETURN jsonb_build_object('prompt',r.prompt,'session_id',r.session_id,'input_snapshot_id',r.input_snapshot_id,'native_resume',resumed,
          'assignment',jsonb_build_object('organizationId',r.organization_id,'projectId',r.project_id,'principalId',r.principal_id,'runId',r.id,
            'commandId',command_id,'attemptId',h.attempt_id,'workspaceId',h.workspace_id,'executionTargetId',h.execution_target_id,
            'deploymentRevisionId',r.deployment_revision_id,'configurationRevisionId',r.configuration_revision_id,'configurationSha256',r.configuration_sha256,
            'inputSnapshotId',r.input_snapshot_id,'budgetPolicyId',r.budget_policy_id,'runtimeInstanceId',h.runtime_instance_id,
            'harnessReleaseId',h.harness_release_id,'platformEpoch',h.platform_epoch,'instanceGeneration',h.instance_generation,
            'leaseGeneration',h.lease_generation,'nativeSessionId',h.native_session_id));
    END IF;
    native_ref:=jsonb_build_object('harness_release_id',h.harness_release_id,'workspace_id',r.workspace_id,'runtime_instance_id',h.runtime_instance_id,
        'instance_generation',h.instance_generation,'native_id',h.native_session_id,'recovery_kind',CASE WHEN resumed THEN 'native_resume' ELSE 'new' END);
    IF action='started' THEN
        IF h.start_authorized_at IS NULL OR result->>'native_session_id' IS DISTINCT FROM h.native_session_id
          OR result->>'native_run_id' IS NULL OR (result->>'native_run_id') !~ '^run_[0-9a-f]{32}$'
          OR (h.native_run_id IS NOT NULL AND h.native_run_id<>result->>'native_run_id')
          THEN RAISE EXCEPTION 'native_start_mismatch' USING ERRCODE='HQ409'; END IF;
        UPDATE harniqo.hermes_attempts SET native_run_id=result->>'native_run_id' WHERE attempt_id=h.attempt_id AND native_run_id IS NULL;
        UPDATE harniqo.runs SET native_session=native_ref,started_at=coalesce(started_at,clock_timestamp()) WHERE id=r.id;
        IF r.state='provisioning' AND authorized THEN PERFORM harniqo.runner_status(r.id,'running'); END IF;
        RETURN jsonb_build_object('run_id',r.id,'native_run_id',result->>'native_run_id');
    END IF;
    outcome:=result->>'state'; reply:=result->>'output_text';
    IF action IS DISTINCT FROM 'complete' OR h.start_authorized_at IS NULL OR outcome IS NULL OR outcome NOT IN ('succeeded','failed','cancelled')
      OR (outcome='cancelled' AND authorized) OR (h.native_run_id IS NOT NULL AND h.native_run_id<>result->>'native_run_id') OR result->>'native_session_id' IS DISTINCT FROM h.native_session_id
      OR result->>'native_run_id' IS NULL OR (result->>'native_run_id') !~ '^run_[0-9a-f]{32}$'
      OR jsonb_typeof(result->'output_text') IS DISTINCT FROM 'string' OR length(reply)>262144 OR octet_length(reply)>r.configuration_max_output_bytes
      OR result->'stop_proof' IS DISTINCT FROM jsonb_build_object('resource_identity',a.resource_identity,
        'runtime_instance_id',h.runtime_instance_id,'attempt_id',a.attempt_id,'writer_exited',true)
      THEN RAISE EXCEPTION 'invalid_terminal_observation' USING ERRCODE='HQ409'; END IF;
    UPDATE harniqo.runs SET native_session=native_ref,started_at=coalesce(started_at,h.start_authorized_at) WHERE id=r.id;
    IF r.state='provisioning' AND outcome='succeeded' THEN PERFORM harniqo.runner_status(r.id,'running'); END IF;
    IF r.state='running' AND outcome='cancelled' THEN PERFORM harniqo.runner_status(r.id,'reconciling'); END IF;
    UPDATE harniqo.hermes_attempts SET native_run_id=result->>'native_run_id' WHERE attempt_id=h.attempt_id;
    INSERT INTO harniqo.attempt_model_usage(usage_id,organization_id,project_id,principal_id,run_id,attempt_id,native_run_id,precision,source)
      VALUES(gen_random_uuid(),r.organization_id,r.project_id,r.principal_id,r.id,h.attempt_id,result->>'native_run_id','unknown','unavailable');
    -- The installed desktop follows text.delta and reconstructs replies from the same committed event stream.
    SELECT last_seq INTO STRICT prior_sequence FROM harniqo.runs WHERE id=r.id;
    block_id:=gen_random_uuid();
    source_context:=jsonb_build_object('contract_version','0.1.0','scope',jsonb_build_object('organization_id',r.organization_id,'project_id',r.project_id),
      'run_id',r.id,'attempt_id',h.attempt_id,'runtime_instance_id',h.runtime_instance_id,'binding',current_binding,
      'stream_id',h.attempt_id,'observed_at',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,source)
      SELECT r.organization_id,r.project_id,r.principal_id,gen_random_uuid(),r.id,prior_sequence+part,clock_timestamp(),
        source_context||jsonb_build_object('source_seq',part,'type','text.delta',
          'payload',jsonb_build_object('block_id',block_id,'text',substr(reply,first_char,16000)))
        FROM generate_series(1,length(reply),16000) WITH ORDINALITY AS blocks(first_char,part);
    GET DIAGNOSTICS event_count=ROW_COUNT;
    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,source)
      VALUES(r.organization_id,r.project_id,r.principal_id,gen_random_uuid(),r.id,prior_sequence+event_count+1,clock_timestamp(),
        source_context||jsonb_build_object('source_seq',event_count+1,'type','attempt.result_observed','payload',
          jsonb_build_object('outcome',CASE outcome WHEN 'succeeded' THEN 'completed' WHEN 'cancelled' THEN 'aborted' ELSE 'failed' END)));
    UPDATE harniqo.runs SET last_seq=prior_sequence+event_count+1 WHERE id=r.id;
    UPDATE harniqo.runner_assignments SET terminal_result=result WHERE id=aid;
    PERFORM harniqo.runner_status(r.id,outcome,reply);
    RETURN jsonb_build_object('state',outcome,'run_id',r.id);
END $$;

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

CREATE OR REPLACE FUNCTION harniqo.retention_impact(org uuid,pid uuid,minimums jsonb,proposal jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
WITH rules AS MATERIALIZED (
  SELECT p.project_id,harniqo.retention_effective(minimums,
    CASE WHEN pid IS NULL THEN harniqo.retention_rule(org,p.project_id) ELSE proposal END) AS policy
  FROM harniqo.workbench_project_budgets p WHERE p.organization_id=org AND (pid IS NULL OR p.project_id=pid)
), work AS MATERIALIZED (
  SELECT r.id,r.project_id,r.workspace_id,r.state,r.ended_at,r.history_removed_at,r.input_snapshot_id,r.principal_id,
    (r.ended_at IS NULL OR EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.run_id=r.id AND h.released_at IS NULL)
      OR EXISTS(SELECT FROM harniqo.runner_assignments a WHERE a.run_id=r.id AND a.terminal_result IS NULL)
      OR EXISTS(SELECT FROM harniqo.verification_attempts v LEFT JOIN harniqo.score_results s
          ON v.id=s.verification_attempt_id WHERE v.run_id=r.id AND s.verification_attempt_id IS NULL)) AS busy,
    (EXISTS(SELECT FROM harniqo.workbench_budget_reservations b WHERE b.run_id=r.id AND b.finalized_at IS NULL)
      OR EXISTS(SELECT FROM harniqo.run_spend_holds b WHERE b.run_id=r.id AND b.state IN ('reserved','awaiting_bill'))
      OR EXISTS(SELECT FROM harniqo.verification_spend_holds b WHERE b.run_id=r.id AND b.state IN ('reserved','awaiting_bill'))
      OR EXISTS(SELECT FROM harniqo.workspace_model_requests m WHERE m.run_id=r.id AND m.response_at IS NULL)) AS unsettled
  FROM harniqo.runs r JOIN rules USING(project_id) WHERE r.organization_id=org
), records AS MATERIALIZED (
  SELECT w.*,bool_or(busy OR unsettled) OVER (PARTITION BY project_id,workspace_id) AS blocked FROM work w
), inventory(project_id,category,since,blocked) AS (
  SELECT project_id,'history',ended_at,blocked FROM records WHERE history_removed_at IS NULL
  UNION ALL SELECT r.project_id,'traces',r.ended_at,r.blocked FROM records r
    WHERE EXISTS(SELECT FROM harniqo.run_events e WHERE e.run_id=r.id)
  UNION ALL SELECT r.project_id,'artifacts',greatest(r.ended_at,a.published_at),r.blocked
    FROM harniqo.workbench_artifacts a JOIN records r ON r.id=a.run_id
  UNION ALL SELECT u.project_id,'inputs',greatest(u.verified_at,max(r.ended_at)),
    bool_or(r.id IS NULL OR r.blocked OR EXISTS(SELECT FROM harniqo.run_targets t
      WHERE (t.organization_id,t.project_id,t.principal_id,t.input_snapshot_id)=(org,u.project_id,u.principal_id,f.snapshot_id))
      OR EXISTS(SELECT FROM harniqo.session_branches b WHERE
        (b.organization_id,b.project_id,b.principal_id,b.transfer_snapshot_id)=(org,u.project_id,u.principal_id,f.snapshot_id))
      OR EXISTS(SELECT FROM harniqo.comparisons c WHERE
        (c.organization_id,c.project_id,c.principal_id,c.input_snapshot_id)=(org,u.project_id,u.principal_id,f.snapshot_id)))
    FROM harniqo.workbench_uploads u JOIN rules USING(project_id)
    JOIN harniqo.input_snapshot_files f ON f.file_id=u.id
    LEFT JOIN records r ON (r.project_id,r.principal_id,r.input_snapshot_id)=(u.project_id,u.principal_id,f.snapshot_id)
    WHERE u.organization_id=org AND u.state='ready' GROUP BY u.project_id,u.id,u.verified_at
  UNION ALL SELECT r.project_id,'audit',greatest(r.ended_at,a.recorded_at),r.blocked
    FROM harniqo.output_approval_audit a JOIN harniqo.output_approvals b ON b.id=a.approval_id JOIN records r ON r.id=b.run_id
  UNION ALL SELECT r.project_id,'audit',greatest(r.ended_at,a.recorded_at),r.blocked
    FROM harniqo.input_audit a JOIN harniqo.input_requests b ON b.id=a.request_id JOIN records r ON r.id=b.run_id
  UNION ALL SELECT c.project_id,'reports',greatest(c.created_at,max(r.ended_at)),
    bool_or(j.comparison_id IS NULL OR (j.issue IS NULL AND (r.id IS NULL OR r.blocked)))
    FROM harniqo.comparisons c JOIN rules USING(project_id)
    LEFT JOIN harniqo.comparison_jobs j ON j.comparison_id=c.id LEFT JOIN records r ON r.id=j.run_id
    WHERE c.organization_id=org GROUP BY c.id
  UNION ALL SELECT e.project_id,'reports',greatest(e.created_at,max(r.ended_at)),
    bool_or(j.experiment_id IS NULL OR (j.issue IS NULL AND (r.id IS NULL OR r.blocked)))
    FROM harniqo.experiment_manifests e JOIN rules USING(project_id)
    LEFT JOIN harniqo.trials t ON t.experiment_id=e.id LEFT JOIN harniqo.trial_jobs j
      ON (j.experiment_id,j.ordinal)=(t.experiment_id,t.ordinal) LEFT JOIN records r ON r.id=j.run_id
    WHERE e.organization_id=org GROUP BY e.id
), counts AS (
  SELECT i.category,count(*) AS total,count(*) FILTER(WHERE i.blocked OR (p.policy->>'hold')::boolean) AS protected,
    count(*) FILTER(WHERE NOT i.blocked AND NOT (p.policy->>'hold')::boolean AND
      i.since<=statement_timestamp()-(p.policy->'days'->>i.category)::integer*interval '24 hours') AS due
  FROM inventory i JOIN rules p USING(project_id) GROUP BY i.category
)
SELECT jsonb_build_object('projects',(SELECT count(*) FROM rules),
  'active_runs',(SELECT count(*) FROM records WHERE ended_at IS NULL AND state<>'reconciling'),
  'uncertain_runs',(SELECT count(*) FROM records WHERE state='reconciling'),
  'unsettled_runs',(SELECT count(*) FROM records WHERE unsettled),
  'categories',(SELECT jsonb_object_agg(k,jsonb_build_object('total',coalesce(total,0),
    'protected',coalesce(protected,0),'due',coalesce(due,0)))
    FROM jsonb_object_keys(minimums->'days') k LEFT JOIN counts ON category=k))
$$;

CREATE OR REPLACE FUNCTION harniqo.task_inventory(org uuid,pid uuid,actor uuid,rid uuid,sid uuid,whole boolean,policy jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
WITH chosen AS MATERIALIZED (
  SELECT r.id,r.revision,r.workspace_id,r.input_snapshot_id,r.ended_at,r.last_seq,r.history_removed_at,r.rerun_of,
    coalesce(a.archived,false) AS archived,a.request_key
  FROM harniqo.runs r LEFT JOIN harniqo.task_archives a ON a.run_id=r.id
  WHERE (r.organization_id,r.project_id,r.principal_id,r.session_id)=(org,pid,actor,sid)
    AND (whole OR r.id=rid)
), workspace AS MATERIALIZED (
  SELECT r.id,r.state,r.ended_at FROM harniqo.runs r
  WHERE (r.organization_id,r.project_id)=(org,pid) AND r.workspace_id IN (SELECT workspace_id FROM chosen)
), files AS (
  SELECT u.id,greatest(u.verified_at,max(r.ended_at)) AS since
  FROM chosen r JOIN harniqo.input_snapshot_files f ON
    (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(org,pid,actor,r.input_snapshot_id)
  JOIN harniqo.workbench_uploads u ON u.id=f.file_id AND u.state='ready'
  GROUP BY u.id,u.verified_at
), shared AS (
  SELECT DISTINCT f.file_id FROM files u JOIN harniqo.input_snapshot_files f ON (f.organization_id,f.project_id,f.principal_id,f.file_id)=(org,pid,actor,u.id)
  WHERE EXISTS(SELECT FROM harniqo.runs r WHERE (r.organization_id,r.project_id,r.principal_id,r.input_snapshot_id)
    =(org,pid,actor,f.snapshot_id) AND NOT EXISTS(SELECT FROM chosen c WHERE c.id=r.id))
    OR NOT EXISTS(SELECT FROM chosen c WHERE c.input_snapshot_id=f.snapshot_id)
    OR EXISTS(SELECT FROM harniqo.run_targets t WHERE (t.organization_id,t.project_id,t.principal_id,t.input_snapshot_id)
      =(org,pid,actor,f.snapshot_id))
    OR EXISTS(SELECT FROM harniqo.session_branches b WHERE (b.organization_id,b.project_id,b.principal_id,b.transfer_snapshot_id)
      =(org,pid,actor,f.snapshot_id))
    OR EXISTS(SELECT FROM harniqo.comparisons c WHERE (c.organization_id,c.project_id,c.principal_id,c.input_snapshot_id)
      =(org,pid,actor,f.snapshot_id))
    OR EXISTS(SELECT FROM harniqo.comparison_jobs j WHERE (j.organization_id,j.project_id,j.principal_id,j.snapshot_id)
      =(org,pid,actor,f.snapshot_id))
    OR EXISTS(SELECT FROM harniqo.trial_jobs j WHERE (j.organization_id,j.project_id,j.principal_id,j.snapshot_id)
      =(org,pid,actor,f.snapshot_id))
), reports AS (
  SELECT j.run_id,j.comparison_id AS report,c.created_at FROM chosen r JOIN harniqo.comparison_jobs j ON j.run_id=r.id
    JOIN harniqo.comparisons c ON c.id=j.comparison_id
  UNION ALL
  SELECT j.run_id,j.experiment_id,e.created_at FROM chosen r JOIN harniqo.trial_jobs j ON j.run_id=r.id
    JOIN harniqo.experiment_manifests e ON e.id=j.experiment_id
), branches AS (
  SELECT b.source_run_id FROM harniqo.session_branches b JOIN chosen r ON r.id=b.source_run_id
), inventory(category,since,linked) AS (
  SELECT 'history',r.ended_at,EXISTS(SELECT FROM branches b WHERE b.source_run_id=r.id)
    OR EXISTS(SELECT FROM reports p WHERE p.run_id=r.id)
    OR EXISTS(SELECT FROM harniqo.runs sibling WHERE (sibling.rerun_of=r.id OR sibling.id=r.rerun_of)
      AND sibling.history_removed_at IS NULL AND NOT EXISTS(SELECT FROM chosen c WHERE c.id=sibling.id))
    FROM chosen r WHERE r.history_removed_at IS NULL
  UNION ALL SELECT 'inputs',u.since,s.file_id IS NOT NULL FROM files u LEFT JOIN shared s ON s.file_id=u.id
  UNION ALL SELECT 'traces',r.ended_at,false FROM chosen r WHERE EXISTS(SELECT FROM harniqo.run_events e WHERE e.run_id=r.id)
  UNION ALL SELECT 'artifacts',greatest(r.ended_at,a.published_at),EXISTS(SELECT FROM reports p WHERE p.run_id=r.id)
    FROM chosen r JOIN harniqo.workbench_artifacts a ON a.run_id=r.id
  UNION ALL SELECT 'reports',greatest(max(p.created_at),max(r.ended_at)),true
    FROM reports p JOIN chosen r ON r.id=p.run_id GROUP BY p.report
  UNION ALL SELECT 'audit',greatest(r.ended_at,a.recorded_at),false FROM chosen r
    JOIN harniqo.output_approvals b ON b.run_id=r.id JOIN harniqo.output_approval_audit a ON a.approval_id=b.id
  UNION ALL SELECT 'audit',greatest(r.ended_at,a.recorded_at),false FROM chosen r
    JOIN harniqo.input_requests b ON b.run_id=r.id JOIN harniqo.input_audit a ON a.request_id=b.id
), deadlines AS (
  SELECT category,linked,since+(policy->'days'->>category)::int*interval '24 hours' AS deadline FROM inventory
), totals AS (
  SELECT category,count(*) AS total,count(*) FILTER(WHERE linked) AS linked,
    count(*) FILTER(WHERE deadline>statement_timestamp()) AS pending,max(deadline) AS latest
  FROM deadlines GROUP BY category
)
SELECT jsonb_build_object(
  'members',(SELECT jsonb_agg(jsonb_build_array(id,revision,last_seq,request_key) ORDER BY id) FROM chosen),
  'runs',(SELECT count(*) FROM chosen),'archived',(SELECT count(*) FROM chosen WHERE archived),
  'active_runs',(SELECT count(*) FROM workspace WHERE ended_at IS NULL AND state<>'reconciling'),
  'uncertain_runs',(SELECT count(*) FROM workspace WHERE state='reconciling'),
  'pending_writers',(SELECT count(*) FROM workspace r WHERE
    EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.run_id=r.id AND h.released_at IS NULL)
    OR EXISTS(SELECT FROM harniqo.runner_assignments a WHERE a.run_id=r.id AND a.terminal_result IS NULL)
    OR EXISTS(SELECT FROM harniqo.verification_attempts v LEFT JOIN harniqo.score_results s ON s.verification_attempt_id=v.id
      WHERE v.run_id=r.id AND s.verification_attempt_id IS NULL)),
  'unsettled_runs',(SELECT count(*) FROM workspace r WHERE
    EXISTS(SELECT FROM harniqo.workbench_budget_reservations b WHERE b.run_id=r.id AND b.finalized_at IS NULL)
    OR EXISTS(SELECT FROM harniqo.run_spend_holds b WHERE b.run_id=r.id AND b.state IN ('reserved','awaiting_bill'))
    OR EXISTS(SELECT FROM harniqo.verification_spend_holds b WHERE b.run_id=r.id AND b.state IN ('reserved','awaiting_bill'))
    OR EXISTS(SELECT FROM harniqo.workspace_model_requests m WHERE m.run_id=r.id AND m.response_at IS NULL)),
  'managed_instances',(SELECT count(*) FROM harniqo.deployment_preparations p WHERE
    (p.organization_id,p.project_id)=(org,pid) AND p.workspace_id IN (SELECT workspace_id FROM chosen) AND p.state<>'cleaned'),
  'branches',(SELECT count(*) FROM branches),'effective',policy,
  'categories',(SELECT jsonb_object_agg(k,jsonb_build_object('total',coalesce(total,0),'linked',coalesce(linked,0),
    'within_retention',coalesce(pending,0),'retain_until',to_char(latest AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
    FROM jsonb_object_keys(policy->'days') k LEFT JOIN totals ON category=k))
$$;

-- The two categories share the same owner, session and workspace fence,
-- but neither authorizes removal of the other category.
CREATE FUNCTION harniqo.content_plan(rid uuid,whole boolean,kind text,writing boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  anchor harniqo.runs; policy jsonb; inventory jsonb; counts jsonb;
  selected uuid[]; ranges jsonb; items jsonb; org uuid; pid uuid; actor uuid;
BEGIN
  SELECT * INTO STRICT anchor FROM harniqo.runs WHERE id=rid;
  org:=anchor.organization_id; pid:=anchor.project_id; actor:=anchor.principal_id;
  IF writing THEN PERFORM pg_advisory_xact_lock_shared(hashtextextended(org::text,110)); END IF;
  policy:=harniqo.retention_effective(harniqo.retention_rule(org,NULL),harniqo.retention_rule(org,pid));
  IF policy->>'hold'<>'false' OR policy->'days'->>kind IS NULL THEN RETURN NULL; END IF;
  IF writing THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(anchor.session_id::text,111));
    PERFORM FROM harniqo.run_targets t WHERE (t.organization_id,t.project_id,t.workspace_id)=
      (org,pid,anchor.workspace_id) ORDER BY t.session_id FOR UPDATE;
    PERFORM FROM harniqo.runs r WHERE (r.organization_id,r.project_id,r.workspace_id)=
      (org,pid,anchor.workspace_id) ORDER BY r.id FOR UPDATE;
  END IF;
  SELECT array_agg(r.id ORDER BY r.id) INTO selected FROM harniqo.runs r
    WHERE (r.organization_id,r.project_id,r.principal_id,r.session_id,r.workspace_id)=
      (org,pid,actor,anchor.session_id,anchor.workspace_id) AND (whole OR r.id=rid);
  IF writing AND kind='audit' THEN
    PERFORM FROM harniqo.output_approvals WHERE run_id=ANY(selected) ORDER BY id FOR UPDATE;
    PERFORM FROM harniqo.input_requests WHERE run_id=ANY(selected) ORDER BY id FOR UPDATE;
  END IF;
  inventory:=harniqo.task_inventory(org,pid,actor,rid,anchor.session_id,whole,policy);
  counts:=inventory->'categories'->kind;
  IF (inventory->>'runs')::int<>cardinality(selected) OR inventory->>'active_runs'<>'0'
    OR inventory->>'uncertain_runs'<>'0' OR inventory->>'pending_writers'<>'0' OR inventory->>'unsettled_runs'<>'0'
    OR counts->>'linked'<>'0' OR counts->>'within_retention'<>'0' OR counts->>'total'='0'
    OR counts->>'retain_until' IS NULL THEN RETURN NULL; END IF;

  IF kind='history' THEN
    IF inventory#>>'{categories,traces,total}'<>'0' THEN
      ranges:=harniqo.trace_plan(rid,whole,false);
      IF ranges IS NULL THEN RETURN NULL; END IF;
    END IF;
    -- Never turn a sequence gap into a successful deletion receipt.
    SELECT jsonb_agg(jsonb_build_array(id,1) ORDER BY id) INTO items FROM harniqo.runs r
      WHERE id=ANY(selected) AND history_removed_at IS NULL AND ended_at IS NOT NULL
        AND (events_pruned_through=last_seq OR EXISTS(
          SELECT FROM jsonb_array_elements(ranges) e WHERE (e->>0)::uuid=r.id));
    IF jsonb_array_length(items) IS DISTINCT FROM (counts->>'total')::int THEN RETURN NULL; END IF;
  ELSIF kind='audit' THEN
    IF EXISTS(SELECT FROM harniqo.output_approvals WHERE run_id=ANY(selected) AND state='pending')
      OR EXISTS(SELECT FROM harniqo.input_requests WHERE run_id=ANY(selected) AND state='pending')
      THEN RETURN NULL; END IF;
    WITH entries AS (
      SELECT b.run_id,'approval' AS source,b.id,a.seq FROM harniqo.output_approvals b
        JOIN harniqo.output_approval_audit a ON a.approval_id=b.id WHERE b.run_id=ANY(selected)
      UNION ALL SELECT b.run_id,'question',b.id,a.seq FROM harniqo.input_requests b
        JOIN harniqo.input_audit a ON a.request_id=b.id WHERE b.run_id=ANY(selected)
    ), grouped AS (
      SELECT run_id,count(*) AS n,jsonb_agg(jsonb_build_array(source,id,seq) ORDER BY source,seq) AS refs
        FROM entries GROUP BY run_id
    )
    SELECT jsonb_agg(jsonb_build_array(run_id,n,refs) ORDER BY run_id) INTO items FROM grouped;
  ELSE RETURN NULL; END IF;
  IF items IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('items',items,'changed',counts->'total','ranges',ranges);
END $$;

CREATE FUNCTION harniqo.remove_content(kind text,plan jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE ids uuid[]; n int; m int;
BEGIN
  SELECT array_agg((item->>0)::uuid) INTO ids FROM jsonb_array_elements(plan->'items') item;
  INSERT INTO harniqo.content_removals(run_id,category,changed)
    SELECT (item->>0)::uuid,kind,(item->>1)::int FROM jsonb_array_elements(plan->'items') item;
  IF kind='history' THEN
    IF plan->'ranges'<>'null' THEN PERFORM harniqo.remove_trace_ranges(plan->'ranges'); END IF;
    UPDATE harniqo.runner_assignments SET removed_result_sha256=sha256(convert_to(terminal_result::text,'UTF8')),
      terminal_result=terminal_result-'output_text' WHERE run_id=ANY(ids) AND terminal_result ? 'output_text';
    UPDATE harniqo.runs SET prompt='〔运行历史已清理〕',output_text='',history_removed_at=statement_timestamp()
      WHERE id=ANY(ids) AND history_removed_at IS NULL AND ended_at IS NOT NULL AND events_pruned_through=last_seq;
    GET DIAGNOSTICS n=ROW_COUNT;
  ELSIF kind='audit' THEN
    DELETE FROM harniqo.output_approval_audit a USING harniqo.output_approvals b
      WHERE a.approval_id=b.id AND b.run_id=ANY(ids);
    GET DIAGNOSTICS n=ROW_COUNT;
    DELETE FROM harniqo.input_audit a USING harniqo.input_requests b
      WHERE a.request_id=b.id AND b.run_id=ANY(ids);
    GET DIAGNOSTICS m=ROW_COUNT;
    n:=n+m;
    DELETE FROM harniqo.output_approvals WHERE run_id=ANY(ids);
    DELETE FROM harniqo.input_requests WHERE run_id=ANY(ids);
  ELSE RAISE EXCEPTION 'invalid_category'; END IF;
  IF n IS DISTINCT FROM (plan->>'changed')::int THEN RAISE EXCEPTION 'content_changed' USING ERRCODE='HQ062'; END IF;
END $$;

CREATE FUNCTION harniqo.expire_content(kind text,apply boolean)
RETURNS integer LANGUAGE plpgsql STRICT SET search_path=pg_catalog,pg_temp AS $$
DECLARE cursor_id uuid; candidate uuid; examined int:=0; eligible int:=0; plan jsonb;
  processed uuid[]:='{}'; paired boolean;
BEGIN
  SELECT last_id INTO STRICT cursor_id FROM harniqo.content_cursor WHERE category=kind FOR UPDATE;
  FOR candidate IN SELECT r.id FROM harniqo.runs r WHERE r.ended_at IS NOT NULL AND (cursor_id IS NULL OR r.id>cursor_id)
    AND ((kind='history' AND r.history_removed_at IS NULL)
      OR (kind='audit' AND (EXISTS(SELECT FROM harniqo.output_approvals a WHERE a.run_id=r.id)
        OR EXISTS(SELECT FROM harniqo.input_requests q WHERE q.run_id=r.id))))
    ORDER BY r.id LIMIT 25 LOOP
    cursor_id:=candidate; examined:=examined+1;
    IF candidate=ANY(processed) THEN CONTINUE; END IF;
    -- A retry and its original carry the same instruction. Consider the
    -- session together only when an outstanding retry reference requires it.
    paired:=kind='history' AND EXISTS(SELECT FROM harniqo.runs r WHERE r.history_removed_at IS NULL
      AND (r.rerun_of=candidate OR (r.id=candidate AND r.rerun_of IS NOT NULL)));
    plan:=harniqo.content_plan(candidate,paired,kind,apply);
    -- Automatic history expiry never opts into replay expiry. The trace
    -- job, if explicitly enabled, must finish those ranges first.
    IF plan IS NULL OR plan->'ranges'<>'null' THEN CONTINUE; END IF;
    SELECT eligible+coalesce(sum((item->>1)::int),0),processed||array_agg((item->>0)::uuid)
      INTO eligible,processed FROM jsonb_array_elements(plan->'items') item
      WHERE NOT (item->>0)::uuid=ANY(processed);
    IF apply THEN PERFORM harniqo.remove_content(kind,plan); END IF;
  END LOOP;
  IF apply THEN UPDATE harniqo.content_cursor SET last_id=CASE WHEN examined=25 THEN cursor_id END WHERE category=kind; END IF;
  RETURN eligible;
END $$;
REVOKE ALL ON FUNCTION harniqo.content_plan(uuid,boolean,text,boolean),harniqo.remove_content(text,jsonb),
  harniqo.expire_content(text,boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION harniqo.task_disposition(pid uuid,rid uuid,request text,body jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=current_setting('app.organization_id')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid;
  operation text:=body->>'action'; deleting boolean:=operation<>'preview'; whole boolean:=body->>'scope'='session';
  admin boolean; impact jsonb; plan jsonb; token text; prior harniqo.task_archive_commands;
  kind text; receipt jsonb; status jsonb;
  preview jsonb:=jsonb_build_object('scope',body->'scope','action','preview','confirmation',NULL);
BEGIN
  IF operation IS NULL OR operation NOT IN ('preview','delete_traces','delete_inputs','delete_artifacts','delete_history','delete_audit') THEN
    RETURN harniqo.archive_disposition(pid,rid,request,body);
  END IF;
  admin:=(harniqo.retention_settings(pid,NULL,NULL)->>'can_manage_project')::boolean;
  IF deleting THEN
    IF NOT admin THEN RAISE EXCEPTION 'retention_denied' USING ERRCODE='HQ403'; END IF;
    IF body-ARRAY['scope','action','confirmation']<>'{}' OR coalesce(body->>'confirmation','') !~ '^[0-9a-f]{64}$'
      THEN RAISE EXCEPTION 'invalid_command' USING ERRCODE='HQ400'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(org::text||actor::text||request,111));
    SELECT * INTO prior FROM harniqo.task_archive_commands
      WHERE (organization_id,principal_id,request_key)=(org,actor,request);
    IF FOUND AND (prior.project_id,prior.anchor,prior.command) IS DISTINCT FROM (pid,rid,body)
      THEN RAISE EXCEPTION 'key_conflict' USING ERRCODE='HQ109'; END IF;
  END IF;
  impact:=harniqo.archive_disposition(pid,rid,CASE WHEN prior.changed IS NULL THEN request ELSE gen_random_uuid()::text END,
    CASE WHEN deleting THEN preview ELSE body END);
  IF admin AND prior.changed IS NULL THEN
    FOREACH kind IN ARRAY ARRAY['traces','inputs','artifacts','history','audit'] LOOP
      IF deleting AND operation<>'delete_'||kind THEN CONTINUE; END IF;
      IF impact->'categories'->kind->>'total'='0' AND NOT deleting THEN CONTINUE; END IF;
      plan:=CASE WHEN kind='traces' THEN harniqo.trace_plan(rid,whole,deleting)
                 WHEN kind IN ('history','audit') THEN harniqo.content_plan(rid,whole,kind,deleting)
                 ELSE harniqo.file_plan(rid,whole,kind,deleting) END;
      IF deleting THEN impact:=harniqo.archive_disposition(pid,rid,request,preview); END IF;
      IF plan IS NULL THEN
        IF deleting THEN RAISE EXCEPTION 'selection_protected' USING ERRCODE='HQ062'; END IF;
        CONTINUE;
      END IF;
      token:=encode(sha256(convert_to(jsonb_build_array('delete_'||kind,impact->'confirmation',plan)::text,'UTF8')),'hex');
      IF NOT deleting THEN
        impact:=impact||jsonb_build_object(CASE WHEN kind='traces' THEN 'trace_confirmation' ELSE kind||'_confirmation' END,token);
        CONTINUE;
      END IF;
      IF token IS DISTINCT FROM body->>'confirmation' THEN RAISE EXCEPTION 'selection_changed' USING ERRCODE='HQ062'; END IF;
      IF kind='traces' THEN PERFORM harniqo.remove_trace_ranges(plan);
      ELSIF kind IN ('history','audit') THEN PERFORM harniqo.remove_content(kind,plan);
      ELSE PERFORM harniqo.remove_files(kind,plan); END IF;
      prior.changed:=coalesce((plan->>'changed')::int,jsonb_array_length(plan));
      impact:=harniqo.archive_disposition(pid,rid,request,preview);
      INSERT INTO harniqo.task_archive_commands(organization_id,project_id,principal_id,request_key,anchor,command,changed)
        VALUES(org,pid,actor,request,rid,body,prior.changed);
      EXIT;
    END LOOP;
  END IF;
  IF deleting THEN
    receipt:=jsonb_build_object('action',operation,'changed',prior.changed);
    impact:=impact||jsonb_build_object('committed',receipt);
  END IF;
  SELECT jsonb_build_object('pending',count(DISTINCT o.id) FILTER(WHERE o.state<>'deleted'),
    'deleted',count(DISTINCT o.id) FILTER(WHERE o.state='deleted')) INTO status
    FROM harniqo.runs r JOIN harniqo.file_removals d ON d.run_id=r.id
    JOIN harniqo.workbench_objects o ON o.id=d.object_id
    WHERE (r.organization_id,r.project_id,r.principal_id,r.session_id)=(org,pid,actor,(impact->>'session_id')::uuid)
      AND (whole OR r.id=rid) HAVING count(*)>0;
  RETURN CASE WHEN status IS NOT NULL THEN impact||jsonb_build_object('file_removals',status) ELSE impact END;
END $$;
