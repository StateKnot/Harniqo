-- Reports are projections, not stored documents. Permanently retire the
-- projection and remove its annotations without deleting financial evidence,
-- the frozen execution plan, or independently retained runs.
CREATE TABLE harniqo.report_removals(
  kind text NOT NULL CHECK(kind IN ('comparison','experiment')), report_id uuid NOT NULL,
  organization_id uuid NOT NULL,project_id uuid NOT NULL,author_id uuid NOT NULL,
  runs int NOT NULL CHECK(runs>=0),reviews int NOT NULL CHECK(reviews>=0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(kind,report_id)
);
CREATE TRIGGER immutable_report_removals BEFORE UPDATE OR DELETE ON harniqo.report_removals
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
CREATE TABLE harniqo.report_cursor(kind text PRIMARY KEY,last_id uuid);
INSERT INTO harniqo.report_cursor VALUES ('comparison',NULL),('experiment',NULL);

CREATE VIEW harniqo.retained_reports AS
  SELECT 'comparison'::text AS kind,c.id,c.organization_id,c.project_id,c.principal_id AS author_id,
    c.created_at,jsonb_array_length(c.plan->'candidates') AS planned
  FROM harniqo.comparisons c WHERE NOT EXISTS(SELECT FROM harniqo.report_removals d
    WHERE d.kind='comparison' AND d.report_id=c.id)
  UNION ALL
  SELECT 'experiment',e.id,e.organization_id,e.project_id,e.author_id,e.created_at,
    (SELECT count(*)::int FROM harniqo.trials t WHERE t.experiment_id=e.id AND cardinality(t.issues)=0)
  FROM harniqo.experiment_manifests e WHERE NOT EXISTS(SELECT FROM harniqo.report_removals d
    WHERE d.kind='experiment' AND d.report_id=e.id);

CREATE VIEW harniqo.report_jobs AS
  SELECT 'comparison'::text AS kind,j.comparison_id AS report_id,j.organization_id,j.project_id,j.principal_id,
    j.run_id,j.ordinal,j.issue,j.closed_at,j.queued_at FROM harniqo.comparison_jobs j
  UNION ALL
  SELECT 'experiment',j.experiment_id,j.organization_id,j.project_id,j.principal_id,
    j.run_id,j.ordinal,j.issue,j.admission_closed_at,j.queued_at FROM harniqo.trial_jobs j;

REVOKE ALL ON harniqo.report_removals,harniqo.report_cursor,harniqo.retained_reports,harniqo.report_jobs
  FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api,harniqo_runner_operator;

-- Review publication and removal serialize on the same parent row.
CREATE FUNCTION harniqo.guard_report_review() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE k text; ref uuid;
BEGIN
  IF TG_TABLE_NAME='comparison_reviews' THEN
    k:='comparison'; ref:=NEW.comparison_id;
    PERFORM FROM harniqo.comparisons WHERE id=ref FOR SHARE;
  ELSE
    k:='experiment'; ref:=NEW.experiment_id;
    PERFORM FROM harniqo.experiment_manifests WHERE id=ref FOR SHARE;
  END IF;
  IF EXISTS(SELECT FROM harniqo.report_removals WHERE kind=k AND report_id=ref)
    THEN RAISE EXCEPTION 'report_removed' USING ERRCODE='HQ062'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.guard_report_review() FROM PUBLIC;
CREATE TRIGGER retained_comparison_review BEFORE INSERT ON harniqo.comparison_reviews
  FOR EACH ROW EXECUTE FUNCTION harniqo.guard_report_review();
CREATE TRIGGER retained_trial_review BEFORE INSERT ON harniqo.trial_reviews
  FOR EACH ROW EXECUTE FUNCTION harniqo.guard_report_review();

-- Use the latest completion, rejection, scoring result or review across
-- the entire matrix. Missing jobs and unknown close times fail closed.
CREATE FUNCTION harniqo.report_status(k text,ref uuid)
RETURNS TABLE(since timestamptz,blocked boolean,runs int,reviews int,binding text)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
WITH parent AS MATERIALIZED (
  SELECT * FROM harniqo.retained_reports WHERE kind=k AND id=ref
), jobs AS MATERIALIZED (
  SELECT j.ordinal,j.issue,j.closed_at,j.queued_at,r.id,r.ended_at,r.workspace_id,r.revision,
    (j.organization_id,j.project_id,j.principal_id) IS DISTINCT FROM (p.organization_id,p.project_id,p.author_id)
      OR CASE WHEN j.issue IS NOT NULL THEN j.closed_at IS NULL OR j.run_id IS NOT NULL
              ELSE r.ended_at IS NULL OR r.state NOT IN ('failed','cancelled','succeeded') END AS pending
  FROM parent p JOIN harniqo.report_jobs j ON (j.kind,j.report_id)=(p.kind,p.id)
    LEFT JOIN harniqo.runs r ON (r.organization_id,r.project_id,r.principal_id,r.id)=
      (p.organization_id,p.project_id,p.author_id,j.run_id)
), workspace AS MATERIALIZED (
  SELECT r.id,r.ended_at FROM harniqo.runs r JOIN parent p USING(organization_id,project_id)
    WHERE r.workspace_id IN (SELECT workspace_id FROM jobs)
), annotations AS (
  SELECT id,created_at FROM harniqo.comparison_reviews WHERE k='comparison' AND comparison_id=ref
  UNION ALL SELECT id,created_at FROM harniqo.trial_reviews WHERE k='experiment' AND experiment_id=ref
), scores AS (
  SELECT greatest(s.recorded_at,l.finished_at) AS recorded_at FROM jobs j JOIN harniqo.verification_attempts v ON v.run_id=j.id
    JOIN harniqo.score_results s ON s.verification_attempt_id=v.id
    LEFT JOIN harniqo.verification_leases l ON l.verification_attempt_id=v.id
  UNION ALL SELECT x.finished_at FROM jobs j JOIN harniqo.harbor_exchanges x ON x.run_id=j.id
)
SELECT greatest(p.created_at,max(j.ended_at),max(j.closed_at),max(j.queued_at),
    (SELECT max(created_at) FROM annotations),(SELECT max(recorded_at) FROM scores)),
  p.planned IS NULL OR p.planned=0 OR count(j.ordinal)<>p.planned OR bool_or(j.pending)
    OR EXISTS(SELECT FROM workspace w WHERE w.ended_at IS NULL
      OR EXISTS(SELECT FROM harniqo.harbor_exchanges x WHERE x.run_id=w.id AND x.disposition IS NULL)
      OR EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.run_id=w.id AND h.released_at IS NULL)
      OR EXISTS(SELECT FROM harniqo.runner_assignments a WHERE a.run_id=w.id AND a.terminal_result IS NULL)
      OR EXISTS(SELECT FROM harniqo.verification_attempts v LEFT JOIN harniqo.score_results s
        ON s.verification_attempt_id=v.id LEFT JOIN harniqo.verification_leases l ON l.verification_attempt_id=v.id
        WHERE v.run_id=w.id AND (s.verification_attempt_id IS NULL OR (l.verification_attempt_id IS NOT NULL AND l.finished_at IS NULL)))
      OR EXISTS(SELECT FROM harniqo.workbench_budget_reservations b WHERE b.run_id=w.id AND b.finalized_at IS NULL)
      OR EXISTS(SELECT FROM harniqo.run_spend_holds b WHERE b.run_id=w.id AND b.state IN ('reserved','awaiting_bill'))
      OR EXISTS(SELECT FROM harniqo.verification_spend_holds b WHERE b.run_id=w.id AND b.state IN ('reserved','awaiting_bill'))
      OR EXISTS(SELECT FROM harniqo.workspace_model_requests m WHERE m.run_id=w.id AND m.response_at IS NULL)),
  count(j.id)::int,(SELECT count(*)::int FROM annotations),
  encode(sha256(convert_to(jsonb_build_array(
    jsonb_agg(jsonb_build_array(j.ordinal,j.id,j.revision,j.issue,j.closed_at) ORDER BY j.ordinal),
    (SELECT jsonb_agg(id ORDER BY id) FROM annotations))::text,'UTF8')),'hex')
FROM parent p LEFT JOIN jobs j ON true GROUP BY p.created_at,p.planned
$$;

CREATE FUNCTION harniqo.report_plan(k text,ref uuid,writing boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE p harniqo.retained_reports; policy jsonb; stats record; workspaces uuid[];
BEGIN
  SELECT * INTO p FROM harniqo.retained_reports WHERE kind=k AND id=ref;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF writing THEN PERFORM pg_advisory_xact_lock_shared(hashtextextended(p.organization_id::text,110)); END IF;
  policy:=harniqo.retention_effective(harniqo.retention_rule(p.organization_id,NULL),
    harniqo.retention_rule(p.organization_id,p.project_id));
  IF policy->>'hold'<>'false' OR policy#>>'{days,reports}' IS NULL THEN RETURN NULL; END IF;
  IF writing THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(ref::text,CASE WHEN k='comparison' THEN 80 ELSE 86 END));
    IF k='comparison' THEN
      PERFORM FROM harniqo.comparisons WHERE id=ref FOR UPDATE;
      PERFORM FROM harniqo.comparison_jobs WHERE comparison_id=ref ORDER BY ordinal FOR UPDATE;
    ELSE
      PERFORM FROM harniqo.experiment_manifests WHERE id=ref FOR UPDATE;
      PERFORM FROM harniqo.trial_jobs WHERE experiment_id=ref ORDER BY ordinal FOR UPDATE;
    END IF;
    SELECT array_agg(DISTINCT r.workspace_id) INTO workspaces FROM harniqo.report_jobs j JOIN harniqo.runs r ON r.id=j.run_id
      WHERE j.kind=k AND j.report_id=ref AND (r.organization_id,r.project_id)=(p.organization_id,p.project_id);
    PERFORM FROM harniqo.run_targets WHERE (organization_id,project_id)=(p.organization_id,p.project_id)
      AND workspace_id=ANY(workspaces) ORDER BY session_id FOR UPDATE;
    PERFORM FROM harniqo.runs WHERE (organization_id,project_id)=(p.organization_id,p.project_id)
      AND workspace_id=ANY(workspaces) ORDER BY id FOR UPDATE;
  END IF;
  SELECT * INTO stats FROM harniqo.report_status(k,ref);
  IF NOT FOUND OR stats.blocked IS NOT FALSE OR stats.since IS NULL OR
    stats.since+(policy#>>'{days,reports}')::int*interval '24 hours'>statement_timestamp() THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('kind',k,'id',ref,'runs',stats.runs,'reviews',stats.reviews,
    'binding',stats.binding,'since',stats.since);
END $$;

CREATE FUNCTION harniqo.selected_report_plan(rid uuid,whole boolean,writing boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE anchor harniqo.runs; ref record; plan jsonb; result jsonb:='[]';
BEGIN
  SELECT * INTO STRICT anchor FROM harniqo.runs WHERE id=rid;
  FOR ref IN
    SELECT DISTINCT p.kind,p.id,p.author_id FROM harniqo.runs r
      JOIN harniqo.report_jobs j ON j.run_id=r.id
      JOIN harniqo.retained_reports p ON (p.kind,p.id,p.organization_id,p.project_id)=
        (j.kind,j.report_id,r.organization_id,r.project_id)
    WHERE (r.organization_id,r.project_id,r.principal_id,r.session_id)=
      (anchor.organization_id,anchor.project_id,anchor.principal_id,anchor.session_id)
      AND (whole OR r.id=rid) ORDER BY p.kind,p.id
  LOOP
    IF ref.author_id<>anchor.principal_id THEN RETURN NULL; END IF;
    plan:=harniqo.report_plan(ref.kind,ref.id,writing);
    IF plan IS NULL THEN RETURN NULL; END IF;
    result:=result||jsonb_build_array(plan);
  END LOOP;
  IF jsonb_array_length(result)=0 THEN RETURN NULL; END IF;
  RETURN result;
END $$;

CREATE FUNCTION harniqo.remove_reports(plans jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE plan jsonb; k text; ref uuid; n int;
BEGIN
  FOR plan IN SELECT * FROM jsonb_array_elements(plans) LOOP
    k:=plan->>'kind'; ref:=(plan->>'id')::uuid;
    INSERT INTO harniqo.report_removals(kind,report_id,organization_id,project_id,author_id,runs,reviews)
      SELECT kind,id,organization_id,project_id,author_id,(plan->>'runs')::int,(plan->>'reviews')::int
      FROM harniqo.retained_reports WHERE kind=k AND id=ref;
    IF NOT FOUND THEN RAISE EXCEPTION 'report_changed' USING ERRCODE='HQ062'; END IF;
    IF k='comparison' THEN
      DELETE FROM harniqo.comparison_reviews WHERE comparison_id=ref;
      GET DIAGNOSTICS n=ROW_COUNT;
    ELSE
      DELETE FROM harniqo.trial_reviews WHERE experiment_id=ref;
      GET DIAGNOSTICS n=ROW_COUNT;
    END IF;
    IF n<>(plan->>'reviews')::int THEN RAISE EXCEPTION 'reviews_changed' USING ERRCODE='HQ062'; END IF;
  END LOOP;
END $$;

CREATE FUNCTION harniqo.expire_reports(apply boolean)
RETURNS integer LANGUAGE plpgsql STRICT SET search_path=pg_catalog,pg_temp AS $$
DECLARE k text; cursor_id uuid; candidate uuid; examined int; eligible int:=0; plan jsonb;
BEGIN
  FOREACH k IN ARRAY ARRAY['comparison','experiment'] LOOP
    SELECT last_id INTO STRICT cursor_id FROM harniqo.report_cursor WHERE kind=k FOR UPDATE;
    examined:=0;
    FOR candidate IN SELECT id FROM harniqo.retained_reports
      WHERE kind=k AND (cursor_id IS NULL OR id>cursor_id) ORDER BY id LIMIT 12 LOOP
      cursor_id:=candidate; examined:=examined+1;
      plan:=harniqo.report_plan(k,candidate,apply);
      IF plan IS NULL THEN CONTINUE; END IF;
      eligible:=eligible+1;
      IF apply THEN PERFORM harniqo.remove_reports(jsonb_build_array(plan)); END IF;
    END LOOP;
    IF apply THEN UPDATE harniqo.report_cursor SET last_id=CASE WHEN examined=12 THEN cursor_id END WHERE kind=k; END IF;
  END LOOP;
  RETURN eligible;
END $$;
REVOKE ALL ON FUNCTION harniqo.report_status(text,uuid),harniqo.report_plan(text,uuid,boolean),
  harniqo.selected_report_plan(uuid,boolean,boolean),harniqo.remove_reports(jsonb),harniqo.expire_reports(boolean) FROM PUBLIC;

-- A removed report can no longer be issued, reviewed or rebuilt. Keep
-- execution and usage readable. The usage marker invalidates desktop exports
-- that were opened before another client or site job removed the report.

ALTER FUNCTION harniqo.comparison_metrics(uuid,uuid) RENAME TO retained_comparison_metrics;
REVOKE ALL ON FUNCTION harniqo.retained_comparison_metrics(uuid,uuid) FROM PUBLIC,harniqo_control;
CREATE FUNCTION harniqo.comparison_metrics(pid uuid,cid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.report_removals WHERE kind='comparison' AND report_id=cid
    AND organization_id=current_setting('app.organization_id')::uuid AND project_id=pid)
    THEN NULL ELSE harniqo.retained_comparison_metrics(pid,cid) END
$$;
REVOKE ALL ON FUNCTION harniqo.comparison_metrics(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.comparison_metrics(uuid,uuid) TO harniqo_control;

ALTER FUNCTION harniqo.issue_comparison_report(uuid,uuid) RENAME TO retained_issue_comparison_report;
REVOKE ALL ON FUNCTION harniqo.retained_issue_comparison_report(uuid,uuid) FROM PUBLIC,harniqo_control;
CREATE FUNCTION harniqo.issue_comparison_report(pid uuid,cid uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.report_removals WHERE kind='comparison' AND report_id=cid
    AND organization_id=current_setting('app.organization_id')::uuid AND project_id=pid)
    THEN NULL ELSE harniqo.retained_issue_comparison_report(pid,cid) END
$$;
REVOKE ALL ON FUNCTION harniqo.issue_comparison_report(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.issue_comparison_report(uuid,uuid) TO harniqo_control;

ALTER FUNCTION harniqo.report_facts(uuid,uuid) RENAME TO retained_report_facts;
REVOKE ALL ON FUNCTION harniqo.retained_report_facts(uuid,uuid) FROM PUBLIC,harniqo_control;
CREATE FUNCTION harniqo.report_facts(pid uuid,eid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.report_removals WHERE kind='experiment' AND report_id=eid
    AND organization_id=current_setting('app.organization_id')::uuid AND project_id=pid)
    THEN NULL ELSE harniqo.retained_report_facts(pid,eid) END
$$;
REVOKE ALL ON FUNCTION harniqo.report_facts(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.report_facts(uuid,uuid) TO harniqo_control;

ALTER FUNCTION harniqo.trial_review_evidence(uuid,uuid,integer) RENAME TO retained_trial_review_evidence;
REVOKE ALL ON FUNCTION harniqo.retained_trial_review_evidence(uuid,uuid,integer) FROM PUBLIC,harniqo_control;
CREATE FUNCTION harniqo.trial_review_evidence(pid uuid,eid uuid,pos integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.report_removals WHERE kind='experiment' AND report_id=eid
    AND organization_id=current_setting('app.organization_id')::uuid AND project_id=pid)
    THEN NULL ELSE harniqo.retained_trial_review_evidence(pid,eid,pos) END
$$;
REVOKE ALL ON FUNCTION harniqo.trial_review_evidence(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.trial_review_evidence(uuid,uuid,integer) TO harniqo_control;

ALTER FUNCTION harniqo.trial_review_summary(uuid,uuid) RENAME TO retained_trial_review_summary;
REVOKE ALL ON FUNCTION harniqo.retained_trial_review_summary(uuid,uuid) FROM PUBLIC,harniqo_control;
CREATE FUNCTION harniqo.trial_review_summary(pid uuid,eid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.report_removals WHERE kind='experiment' AND report_id=eid
    AND organization_id=current_setting('app.organization_id')::uuid AND project_id=pid)
    THEN harniqo.retained_trial_review_summary(pid,eid)||'{"can_review":false,"counts":{}}'::jsonb ELSE harniqo.retained_trial_review_summary(pid,eid) END
$$;
REVOKE ALL ON FUNCTION harniqo.trial_review_summary(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.trial_review_summary(uuid,uuid) TO harniqo_control;

ALTER FUNCTION harniqo.experiment_usage(uuid,uuid,integer) RENAME TO retained_experiment_usage;
REVOKE ALL ON FUNCTION harniqo.retained_experiment_usage(uuid,uuid,integer) FROM PUBLIC,harniqo_control;
CREATE FUNCTION harniqo.experiment_usage(pid uuid,eid uuid,after_ordinal integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.report_removals WHERE kind='experiment' AND report_id=eid
    AND organization_id=current_setting('app.organization_id')::uuid AND project_id=pid)
    THEN harniqo.retained_experiment_usage(pid,eid,after_ordinal)||'{"report_removed":true}'::jsonb ELSE harniqo.retained_experiment_usage(pid,eid,after_ordinal) END
$$;
REVOKE ALL ON FUNCTION harniqo.experiment_usage(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.experiment_usage(uuid,uuid,integer) TO harniqo_control;

CREATE OR REPLACE FUNCTION harniqo.task_export_context(pid uuid,rid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object(
    'comparison_id',(SELECT p.id FROM harniqo.comparison_jobs j JOIN harniqo.retained_reports p
      ON p.kind='comparison' AND p.id=j.comparison_id WHERE j.run_id=r.id),
    'experiment_id',(SELECT p.id FROM harniqo.trial_jobs j JOIN harniqo.retained_reports p
      ON p.kind='experiment' AND p.id=j.experiment_id WHERE j.run_id=r.id),
    'audit',coalesce((SELECT jsonb_agg(jsonb_build_object('kind',kind,'id',item,
      'attempt_id',attempt,'action',action,'actor',actor,'command_id',command_id,
      'recorded_at',to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
      ORDER BY recorded_at,kind,seq) FROM (
        SELECT 'approval' AS kind,b.id AS item,b.attempt_id AS attempt,a.action,a.actor,a.command_id,a.recorded_at,a.seq
          FROM harniqo.output_approvals b JOIN harniqo.output_approval_audit a ON a.approval_id=b.id WHERE b.run_id=r.id
        UNION ALL SELECT 'clarification',b.id,b.attempt_id,a.action,a.actor,a.command_id,a.recorded_at,a.seq
          FROM harniqo.input_requests b JOIN harniqo.input_audit a ON a.request_id=b.id WHERE b.run_id=r.id
      ) records),'[]'::jsonb))
  FROM harniqo.runs r JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
  WHERE r.organization_id=current_setting('app.organization_id')::uuid AND r.project_id=pid
    AND r.principal_id=current_setting('app.principal_id')::uuid AND r.id=rid AND m.can_read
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
  UNION ALL SELECT p.project_id,'reports',s.since,s.blocked
    FROM harniqo.retained_reports p JOIN rules USING(project_id)
    CROSS JOIN LATERAL harniqo.report_status(p.kind,p.id) s WHERE p.organization_id=org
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
), reports AS MATERIALIZED (
  SELECT j.run_id,p.kind,p.id AS report,p.author_id FROM chosen r JOIN harniqo.report_jobs j ON j.run_id=r.id
    JOIN harniqo.retained_reports p ON (p.kind,p.id,p.organization_id,p.project_id)=(j.kind,j.report_id,org,pid)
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
  UNION ALL SELECT 'reports',s.since,s.blocked OR p.author_id<>actor
    FROM (SELECT DISTINCT kind,report,author_id FROM reports) p
    CROSS JOIN LATERAL harniqo.report_status(p.kind,p.report) s
  UNION ALL SELECT 'audit',greatest(r.ended_at,a.recorded_at),
    EXISTS(SELECT FROM reports p WHERE p.run_id=r.id) FROM chosen r
    JOIN harniqo.output_approvals b ON b.run_id=r.id JOIN harniqo.output_approval_audit a ON a.approval_id=b.id
  UNION ALL SELECT 'audit',greatest(r.ended_at,a.recorded_at),
    EXISTS(SELECT FROM reports p WHERE p.run_id=r.id) FROM chosen r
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
  IF operation IS NULL OR operation NOT IN ('preview','delete_traces','delete_inputs','delete_artifacts','delete_history','delete_audit','delete_reports') THEN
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
    FOREACH kind IN ARRAY ARRAY['traces','inputs','artifacts','history','audit','reports'] LOOP
      IF deleting AND operation<>'delete_'||kind THEN CONTINUE; END IF;
      IF impact->'categories'->kind->>'total'='0' AND NOT deleting THEN CONTINUE; END IF;
      plan:=CASE WHEN kind='traces' THEN harniqo.trace_plan(rid,whole,deleting)
                 WHEN kind IN ('history','audit') THEN harniqo.content_plan(rid,whole,kind,deleting)
                 WHEN kind='reports' THEN harniqo.selected_report_plan(rid,whole,deleting)
                 ELSE harniqo.file_plan(rid,whole,kind,deleting) END;
      IF deleting THEN impact:=harniqo.archive_disposition(pid,rid,request,preview); END IF;
      IF kind='reports' AND (impact->>'active_runs'<>'0' OR impact->>'uncertain_runs'<>'0'
          OR impact->>'pending_writers'<>'0' OR impact->>'unsettled_runs'<>'0'
          OR (impact#>>'{categories,reports,total}')::int<>jsonb_array_length(plan)) THEN plan:=NULL; END IF;
      IF plan IS NULL THEN
        IF deleting THEN RAISE EXCEPTION 'selection_protected' USING ERRCODE='HQ062'; END IF;
        CONTINUE;
      END IF;
      token:=encode(sha256(convert_to(jsonb_build_array('delete_'||kind,impact->'confirmation',plan)::text,'UTF8')),'hex');
      IF NOT deleting THEN
        IF kind='reports' THEN
          impact:=impact||jsonb_build_object('report_selection',(SELECT jsonb_agg(item-'binding'-'since' ORDER BY ord)
            FROM jsonb_array_elements(plan) WITH ORDINALITY a(item,ord)));
        END IF;
        impact:=impact||jsonb_build_object(CASE WHEN kind='traces' THEN 'trace_confirmation' ELSE kind||'_confirmation' END,token);
        CONTINUE;
      END IF;
      IF token IS DISTINCT FROM body->>'confirmation' THEN RAISE EXCEPTION 'selection_changed' USING ERRCODE='HQ062'; END IF;
      IF kind='traces' THEN PERFORM harniqo.remove_trace_ranges(plan);
      ELSIF kind IN ('history','audit') THEN PERFORM harniqo.remove_content(kind,plan);
      ELSIF kind='reports' THEN PERFORM harniqo.remove_reports(plan);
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
