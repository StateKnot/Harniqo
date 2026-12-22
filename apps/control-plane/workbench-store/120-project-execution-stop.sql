-- Scoped cancellation is independent of the author's start/pause/retry rights.
-- Do not expose another user's command body or reason in project progress.
CREATE TABLE harniqo.project_execution_stops (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, actor uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('comparison','experiment')),
  request_key text NOT NULL CHECK(request_key ~ '^[A-Za-z0-9._:-]{16,128}$'),
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  submitter uuid NOT NULL, execution_id uuid NOT NULL, root_id uuid, expected_revision bigint,
  snapshot_sha256 text NOT NULL CHECK(snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  reason text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,project_id,actor,kind,request_key)
);
REVOKE ALL ON harniqo.project_execution_stops FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;
CREATE TRIGGER immutable_execution_stop BEFORE UPDATE OR DELETE ON harniqo.project_execution_stops
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();

CREATE FUNCTION harniqo.project_stop_grant(pid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT FROM harniqo.project_memberships m
    WHERE (m.organization_id,m.project_id,m.principal_id)=(current_setting('app.organization_id')::uuid,pid,
      current_setting('app.principal_id')::uuid) AND m.can_read AND m.can_submit AND m.can_manage_deployments
      AND m.can_approve AND harniqo.shared_reader(m.organization_id,pid))
$$;

CREATE FUNCTION harniqo.stop_project_execution(pid uuid,category text,eid uuid,client_key text,
  snapshot text,root uuid,expected bigint,why text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid;
  who uuid:=current_setting('app.principal_id')::uuid;
  prior harniqo.project_execution_stops%ROWTYPE;
  author uuid; actual text; token uuid; targets uuid[]; latest record; child record;
BEGIN
  IF why IS NULL OR length(btrim(why))=0 OR length(why)>240 OR why ~ '[[:cntrl:]]'
    OR category IS NULL OR category NOT IN ('comparison','experiment')
    OR (category='comparison')<>(root IS NOT NULL) OR (category='experiment')<>(expected IS NOT NULL)
  THEN RAISE EXCEPTION 'invalid stop' USING ERRCODE='HQ400'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(org::text||pid::text||who::text||category||client_key,120));
  -- Use the same locks and lock order as ordinary commands and Trial admission.
  PERFORM pg_advisory_xact_lock(hashtextextended(eid::text,CASE WHEN category='comparison' THEN 80 ELSE 86 END));
  PERFORM FROM harniqo.project_memberships m
    WHERE (m.organization_id,m.project_id,m.principal_id)=(org,pid,who)
      AND m.can_read AND m.can_submit AND m.can_manage_deployments AND m.can_approve
      AND harniqo.shared_reader(org,pid) FOR SHARE OF m;
  IF NOT FOUND THEN RAISE EXCEPTION 'forbidden' USING ERRCODE='HQ403'; END IF;
  SELECT * INTO prior FROM harniqo.project_execution_stops WHERE
    (organization_id,project_id,actor,kind,request_key)=(org,pid,who,category,client_key);
  IF FOUND THEN
    IF (prior.execution_id,prior.root_id,prior.expected_revision,prior.snapshot_sha256,prior.reason)
        IS DISTINCT FROM (eid,root,expected,snapshot,why) THEN
      RAISE EXCEPTION 'idempotency conflict' USING ERRCODE='HQ109';
    END IF;
    RETURN;
  END IF;
  IF category='comparison' THEN
    SELECT principal_id,plan->>'snapshot_sha256' INTO author,actual FROM harniqo.comparisons
      WHERE (organization_id,project_id,id)=(org,pid,eid);
  ELSE
    SELECT author_id,manifest->>'sha256' INTO author,actual FROM harniqo.experiment_manifests
      WHERE (organization_id,project_id,id)=(org,pid,eid);
  END IF;
  IF author IS NULL THEN RAISE EXCEPTION 'missing execution' USING ERRCODE='HQ404'; END IF;
  IF author=who THEN RAISE EXCEPTION 'use personal cancel' USING ERRCODE='HQ403'; END IF;
  IF snapshot IS DISTINCT FROM actual THEN RAISE EXCEPTION 'changed plan' USING ERRCODE='HQ062'; END IF;
  INSERT INTO harniqo.project_execution_stops(organization_id,project_id,actor,kind,request_key,
    submitter,execution_id,root_id,expected_revision,snapshot_sha256,reason)
    VALUES(org,pid,who,category,client_key,author,eid,root,expected,snapshot,why) RETURNING id INTO token;
  IF category='comparison' THEN
    -- A dispatcher already holding this row may have admitted the candidate.
    SELECT ARRAY[run_id] INTO targets FROM harniqo.comparison_jobs WHERE
      (organization_id,project_id,principal_id,comparison_id,root_id)=(org,pid,author,eid,root) FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'missing candidate' USING ERRCODE='HQ404'; END IF;
    UPDATE harniqo.comparison_jobs SET issue='CANCELLED'
      WHERE comparison_id=eid AND root_id=root AND issue IS NULL AND run_id IS NULL;
  ELSE
    SELECT revision,body->>'action' AS action INTO latest FROM harniqo.experiment_commands
      WHERE experiment_id=eid ORDER BY revision DESC LIMIT 1;
    IF NOT FOUND OR latest.revision<>expected OR latest.action NOT IN ('start','resume','pause')
      OR NOT EXISTS(SELECT FROM harniqo.trial_jobs j LEFT JOIN harniqo.runs r ON r.id=j.run_id
        WHERE j.experiment_id=eid AND j.issue IS NULL AND r.ended_at IS NULL)
    THEN RAISE EXCEPTION 'changed experiment' USING ERRCODE='HQ062'; END IF;
    -- The dispatcher reads its submitter-scoped command stream under RLS.
    -- token connects this entry to the real actor in project_execution_stops.
    INSERT INTO harniqo.experiment_commands(organization_id,project_id,principal_id,experiment_id,request_key,body,revision)
      VALUES(org,pid,author,eid,token::text,jsonb_build_object('action','cancel','revision',expected,'sha256',snapshot),expected+1);
    UPDATE harniqo.trial_jobs SET issue='CANCELLED',waiting=NULL,claim=NULL
      WHERE experiment_id=eid AND run_id IS NULL AND issue IS NULL;
    SELECT array_agg(run_id) INTO targets FROM harniqo.trial_jobs WHERE experiment_id=eid AND run_id IS NOT NULL;
  END IF;

  -- Keep the Run's submitter and stop protocol intact. Link each private child
  -- receipt to this cancellation without exposing the reason to other readers.
  FOR child IN SELECT r.id,r.revision FROM harniqo.runs r
    WHERE (r.organization_id,r.project_id,r.principal_id)=(org,pid,author)
      AND r.ended_at IS NULL AND r.state<>'stopping'
      AND r.id=ANY(targets)
    ORDER BY r.id FOR UPDATE OF r
  LOOP
    PERFORM harniqo.stop_project_run(pid,child.id,token::text||':'||child.id::text,child.revision,why,
      encode(sha256(convert_to(token::text||child.id::text,'UTF8')),'hex'));
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION harniqo.project_stop_grant(uuid),
  harniqo.stop_project_execution(uuid,text,uuid,text,text,uuid,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.project_stop_grant(uuid),
  harniqo.stop_project_execution(uuid,text,uuid,text,text,uuid,bigint,text) TO harniqo_control;
