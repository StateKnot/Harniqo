-- Drain the old dispatcher first. Never assign new executor identities to
-- running pre-upgrade work or backfill synthetic receipts for historical Runs.
LOCK TABLE harniqo.trial_jobs IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS(SELECT FROM harniqo.trial_jobs j JOIN harniqo.runs r ON r.id=j.run_id WHERE r.ended_at IS NULL)
    THEN RAISE EXCEPTION 'drain_trial_runs_before_upgrade'; END IF;
END $$;

-- A reserved ID is not an execution. Only the native transport inserts into
-- hermes_attempts and consumes a workspace lease. Retries are owned by 088.
CREATE TABLE harniqo.harbor_exchanges(
  run_id uuid NOT NULL REFERENCES harniqo.trial_jobs(run_id),
  attempt_id uuid PRIMARY KEY, retry boolean NOT NULL,
  version text NOT NULL DEFAULT '0.30.0', UNIQUE(run_id,retry),
  token uuid, due timestamptz NOT NULL DEFAULT clock_timestamp(),
  issued_at timestamptz, finished_at timestamptz,
  disposition text CHECK(disposition IN ('no_attempt','superseded','confirmed')),
  receipt jsonb, CHECK((receipt IS NOT NULL)=(disposition IS NOT DISTINCT FROM 'confirmed'))
);
ALTER TABLE harniqo.harbor_exchanges ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.harbor_exchanges FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.harbor_exchanges TO CURRENT_USER USING(true);
CREATE INDEX harbor_due ON harniqo.harbor_exchanges(due) WHERE disposition IS NULL AND (issued_at IS NULL OR finished_at IS NOT NULL);

CREATE FUNCTION harniqo.harbor_track() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='trial_jobs' THEN
    IF OLD.run_id IS NOT NULL AND NEW.run_id IS DISTINCT FROM OLD.run_id THEN
      RAISE EXCEPTION 'immutable_trial_run';
    END IF;
    IF OLD.run_id IS NULL AND NEW.run_id IS NOT NULL THEN
      INSERT INTO harniqo.harbor_exchanges(run_id,attempt_id,retry) VALUES(NEW.run_id,gen_random_uuid(),false);
    END IF;
  ELSIF TG_TABLE_NAME='hermes_attempts' THEN
    UPDATE harniqo.harbor_exchanges SET disposition='superseded',finished_at=clock_timestamp(),token=NULL
      WHERE run_id=NEW.run_id AND attempt_id=NEW.retry_of AND issued_at IS NOT NULL AND disposition IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid_trial_retry'; END IF;
    INSERT INTO harniqo.harbor_exchanges(run_id,attempt_id,retry) VALUES(NEW.run_id,NEW.attempt_id,true);
  ELSE
    UPDATE harniqo.harbor_exchanges e SET finished_at=clock_timestamp(),
      disposition=CASE WHEN issued_at IS NULL OR NOT EXISTS(
        SELECT FROM harniqo.hermes_attempts h WHERE h.run_id=e.run_id AND h.attempt_id=e.attempt_id
      ) THEN 'no_attempt' END WHERE e.run_id=NEW.id AND e.disposition IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER harbor_plan AFTER INSERT OR UPDATE OF run_id ON harniqo.trial_jobs
  FOR EACH ROW EXECUTE FUNCTION harniqo.harbor_track();
CREATE TRIGGER harbor_retry AFTER INSERT ON harniqo.hermes_attempts
  FOR EACH ROW WHEN (NEW.retry_of IS NOT NULL) EXECUTE FUNCTION harniqo.harbor_track();
CREATE TRIGGER harbor_end AFTER UPDATE OF ended_at ON harniqo.runs
  FOR EACH ROW WHEN (OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL) EXECUTE FUNCTION harniqo.harbor_track();

-- Both transports use INSERT ... RETURNING. The gate never overrides a retry
-- identity and cannot grant any of the normal budget, ACL or workspace checks.
CREATE FUNCTION harniqo.harbor_bind() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE x harniqo.harbor_exchanges;
BEGIN
  SELECT * INTO x FROM harniqo.harbor_exchanges WHERE run_id=NEW.run_id AND NOT retry;
  IF FOUND THEN
    IF x.issued_at IS NULL OR x.disposition IS NOT NULL THEN RETURN NULL; END IF;
    NEW.attempt_id:=x.attempt_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER harbor_first BEFORE INSERT ON harniqo.hermes_attempts
  FOR EACH ROW WHEN (NEW.retry_of IS NULL) EXECUTE FUNCTION harniqo.harbor_bind();

-- Only an initial dispatch or a terminal observation is recoverable here.
-- An issued, nonterminal Run stays exclusively with the native reconciler.
CREATE FUNCTION harniqo.next_harbor(org uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE job record; claim uuid:=gen_random_uuid();
BEGIN
  SELECT j.project_id,j.principal_id,j.experiment_id,j.ordinal,j.run_id,x.attempt_id,x.issued_at IS NOT NULL AS observe
    INTO job FROM harniqo.harbor_exchanges x JOIN harniqo.trial_jobs j ON j.run_id=x.run_id
    JOIN harniqo.experiment_manifests e ON e.id=j.experiment_id AND e.author_id=j.principal_id
    JOIN harniqo.runs r ON (r.id,r.organization_id,r.project_id,r.principal_id,r.session_id,r.input_snapshot_id)=
      (j.run_id,j.organization_id,j.project_id,j.principal_id,j.session_id,j.snapshot_id)
    WHERE x.disposition IS NULL AND (x.issued_at IS NULL OR x.finished_at IS NOT NULL)
      AND x.due<=statement_timestamp() AND x.version='0.30.0'
      AND j.organization_id=org AND e.manifest->>'platform_epoch'=epoch::text
      AND ((x.issued_at IS NULL AND r.state IN ('accepted','queued')) OR x.finished_at IS NOT NULL)
    ORDER BY x.due,x.attempt_id LIMIT 1 FOR UPDATE OF x SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE harniqo.harbor_exchanges SET token=claim,due=clock_timestamp()+interval '30 seconds'
    WHERE attempt_id=job.attempt_id;
  RETURN to_jsonb(job)||jsonb_build_object('token',claim);
END $$;

-- Issuance is a single CAS. Observation and receipt storage can never issue.
CREATE FUNCTION harniqo.harbor_exchange(rid uuid,aid uuid,claim uuid,action text,proof jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE x harniqo.harbor_exchanges; r harniqo.runs; expected jsonb;
BEGIN
  IF action='issue' THEN
    SELECT * INTO r FROM harniqo.runs WHERE id=rid FOR UPDATE;
  ELSE
    SELECT * INTO r FROM harniqo.runs WHERE id=rid;
  END IF;
  IF NOT FOUND OR (r.organization_id,r.project_id,r.principal_id) IS DISTINCT FROM
    (current_setting('app.organization_id')::uuid,current_setting('app.project_id')::uuid,current_setting('app.principal_id')::uuid)
    THEN RETURN NULL; END IF;
  SELECT * INTO x FROM harniqo.harbor_exchanges WHERE run_id=rid AND attempt_id=aid AND token=claim
    AND disposition IS NULL AND due>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF action='issue' THEN
    IF x.issued_at IS NOT NULL OR r.state NOT IN ('accepted','queued')
      OR r.active_attempt_id IS DISTINCT FROM (CASE WHEN x.retry THEN aid ELSE NULL::uuid END)
      OR NOT EXISTS(SELECT FROM harniqo.project_memberships m WHERE
        (m.organization_id,m.project_id,m.principal_id)=(r.organization_id,r.project_id,r.principal_id) AND m.can_submit)
      OR NOT EXISTS(SELECT FROM harniqo.workbench_budget_reservations WHERE run_id=rid AND finalized_at IS NULL)
      OR EXISTS(SELECT FROM harniqo.commands WHERE resource_id=rid AND operation='request_stop')
      THEN RETURN NULL; END IF;
    UPDATE harniqo.harbor_exchanges SET issued_at=clock_timestamp() WHERE attempt_id=aid;
    RETURN '{"state":"issued"}';
  END IF;
  IF x.issued_at IS NULL THEN RETURN NULL; END IF;
  IF action='observe' THEN
    UPDATE harniqo.harbor_exchanges SET due=clock_timestamp()+interval '30 seconds' WHERE attempt_id=aid;
    IF r.ended_at IS NULL THEN RETURN '{"state":"pending"}'; END IF;
    RETURN jsonb_build_object('state',r.state,'output',coalesce(r.output_text,''),'lastSeq',r.last_seq,
      'runId',rid,'attemptId',aid);
  END IF;
  IF action IS DISTINCT FROM 'record' OR x.finished_at IS NULL OR r.ended_at IS NULL THEN RETURN NULL; END IF;
  -- Retain event coordinates and integrity metadata, not a second copy of
  -- confidential prompt/output text independent of native retention policy.
  SELECT jsonb_build_object('experiment_id',j.experiment_id,'ordinal',j.ordinal,'run_id',rid,'attempt_id',aid,
    'input_sha256',e.manifest->'tasks'->(t.task-1)->>'input_sha256',
    'harness',e.manifest->'candidates'->(t.candidate-1)->'pin'->>'harness',
    'release',e.manifest->'candidates'->(t.candidate-1)->'pin'->>'harness_version',
    'state',r.state,'last_seq',r.last_seq,'output_sha256',encode(sha256(convert_to(coalesce(r.output_text,''),'UTF8')),'hex'))
    INTO STRICT expected FROM harniqo.trial_jobs j JOIN harniqo.trials t USING(experiment_id,ordinal)
    JOIN harniqo.experiment_manifests e ON e.id=j.experiment_id WHERE j.run_id=rid;
  IF proof IS DISTINCT FROM expected THEN RETURN NULL; END IF;
  UPDATE harniqo.harbor_exchanges SET disposition='confirmed',token=NULL,
    receipt=expected||jsonb_build_object('schema_version','ATIF-v1.8','executor_version',x.version)
    WHERE attempt_id=aid;
  RETURN '{"state":"recorded"}';
END $$;
REVOKE ALL ON FUNCTION harniqo.harbor_track(),harniqo.harbor_bind(),harniqo.next_harbor(uuid,uuid),
  harniqo.harbor_exchange(uuid,uuid,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.next_harbor(uuid,uuid),harniqo.harbor_exchange(uuid,uuid,uuid,text,jsonb) TO harniqo_control;

-- Same admission checks as 088. Filter before LIMIT so waiting trials do
-- not hide interactive work. Lease reconciliation must not use this filter.
CREATE OR REPLACE FUNCTION harniqo.claim_runner_assignment_base(fp text,epoch uuid,build text,policy text,req uuid,proofs jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations%ROWTYPE; a harniqo.runner_assignments%ROWTYPE; r harniqo.runs%ROWTYPE;
    aid uuid; moment timestamptz; b harniqo.hermes_execution_bindings%ROWTYPE;
BEGIN
    reg:=harniqo.lock_runner(fp,epoch,build,policy);
    IF req IS NULL OR jsonb_typeof(proofs) IS DISTINCT FROM 'array' OR jsonb_array_length(proofs)>50
      OR EXISTS(SELECT FROM jsonb_array_elements(proofs) item WHERE jsonb_typeof(item)<>'object'
        OR NOT(item ?& ARRAY['runtime_instance_id','configuration_sha256']) OR item-'runtime_instance_id'-'configuration_sha256'-'file_protocol_version'<>'{}'::jsonb
        OR (item ? 'file_protocol_version' AND item->'file_protocol_version'<>'2'::jsonb)
        OR (item->>'runtime_instance_id') IS NULL OR (item->>'runtime_instance_id') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        OR (item->>'configuration_sha256') IS NULL OR (item->>'configuration_sha256') !~ '^[0-9a-f]{64}$')
      OR (SELECT count(DISTINCT item->>'runtime_instance_id') FROM jsonb_array_elements(proofs) item)<>jsonb_array_length(proofs)
      THEN RAISE EXCEPTION 'invalid_runner_offer' USING ERRCODE='22023'; END IF;
    SELECT * INTO a FROM harniqo.runner_assignments WHERE runner_id=reg.runner_id AND request_id=req;
    IF FOUND THEN
        IF proofs<>'[]'::jsonb AND NOT (a.offered_proofs @> proofs AND a.offered_proofs <@ proofs) THEN RAISE EXCEPTION 'request_id_conflict' USING ERRCODE='HQ409'; END IF;
        SELECT * INTO STRICT r FROM harniqo.runs WHERE id=a.run_id FOR UPDATE;
        IF r.ended_at IS NOT NULL OR r.active_attempt_id IS DISTINCT FROM a.attempt_id OR a.terminal_result IS NOT NULL THEN RAISE EXCEPTION 'assignment_terminal' USING ERRCODE='HQ410'; END IF;
        IF a.expires_at<=clock_timestamp() OR r.state IN ('stopping','reconciling') OR NOT harniqo.runner_execution_allowed(r)
          THEN RAISE EXCEPTION 'assignment_no_longer_executable' USING ERRCODE='HQ409'; END IF;
        RETURN harniqo.runner_assignment_view(a);
    END IF;
    IF proofs='[]'::jsonb THEN
        INSERT INTO harniqo.runner_closed_claims VALUES(reg.runner_id,req) ON CONFLICT DO NOTHING;
        RETURN NULL;
    END IF;
    IF EXISTS(SELECT FROM harniqo.runner_closed_claims WHERE runner_id=reg.runner_id AND request_id=req) THEN RETURN NULL; END IF;
    -- Accepted work and public readiness both use this short-lived, exact runtime/digest proof.
    INSERT INTO harniqo.runner_offers VALUES(reg.runner_id,build,policy,proofs,clock_timestamp()+interval '20 seconds')
      ON CONFLICT (runner_id) DO UPDATE SET proofs=excluded.proofs,build_id=excluded.build_id,policy_hash=excluded.policy_hash,offered_until=excluded.offered_until;
    -- Reflect the authenticated runtime's capability in the existing desktop
    -- catalog. Recheck the exact proof below when claiming a queued file Run.
    UPDATE harniqo.run_targets target SET accepts_files=(proof ? 'file_protocol_version')
      FROM jsonb_array_elements(proofs) proof
      JOIN harniqo.runner_routes route ON route.runtime_instance_id=(proof->>'runtime_instance_id')::uuid
      JOIN harniqo.hermes_execution_bindings exec ON exec.runtime_instance_id=route.runtime_instance_id
      WHERE target.session_id=route.session_id AND target.accepts_files<>(proof ? 'file_protocol_version')
        AND exec.expected_configuration_sha256=proof->>'configuration_sha256'
        AND (route.organization_id,route.project_id,route.execution_target_id,route.pool_id,route.platform_epoch)=
          (reg.organization_id,reg.project_id,reg.execution_target_id,reg.pool_id,epoch);
    IF reg.capacity <= (SELECT count(*) FROM harniqo.runner_assignments WHERE runner_id=reg.runner_id AND terminal_result IS NULL) THEN RETURN NULL; END IF;
    SELECT task.* INTO r FROM harniqo.runs task JOIN harniqo.runner_routes route ON route.route_id=task.runner_route_id
      WHERE (route.organization_id,route.project_id,route.execution_target_id,route.pool_id,route.platform_epoch)=
        (reg.organization_id,reg.project_id,reg.execution_target_id,reg.pool_id,epoch)
        AND proofs @> jsonb_build_array(jsonb_build_object('runtime_instance_id',route.runtime_instance_id,'configuration_sha256',task.configuration_sha256))
        AND (proofs @> jsonb_build_array(jsonb_build_object('runtime_instance_id',route.runtime_instance_id,'file_protocol_version',2))
          OR NOT EXISTS(SELECT FROM harniqo.input_snapshot_files WHERE snapshot_id=task.input_snapshot_id))
        AND harniqo.runner_execution_allowed(task)
        AND NOT EXISTS(SELECT FROM harniqo.harbor_exchanges x WHERE x.run_id=task.id
          AND x.disposition IS NULL AND x.issued_at IS NULL)
        AND ((task.state='accepted' AND task.active_attempt_id IS NULL
          AND NOT EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.workspace_id=task.workspace_id AND h.released_at IS NULL))
          OR (task.state='queued' AND EXISTS(
            SELECT FROM harniqo.hermes_attempts h JOIN harniqo.hermes_execution_bindings pin USING(runtime_instance_id)
            WHERE h.attempt_id=task.active_attempt_id AND h.run_id=task.id AND h.retry_of IS NOT NULL
              AND h.released_at IS NULL AND h.start_authorized_at IS NULL AND h.platform_epoch=epoch
              AND h.runtime_instance_id=route.runtime_instance_id AND h.instance_generation=pin.instance_generation
              AND h.harness_release_id=pin.harness_release_id)
            AND NOT EXISTS(SELECT FROM harniqo.commands WHERE resource_id=task.id AND operation='request_stop')))
      ORDER BY task.accepted_at,task.id LIMIT 1 FOR UPDATE OF task SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT binding.* INTO STRICT b FROM harniqo.hermes_execution_bindings binding JOIN harniqo.runner_routes route USING(runtime_instance_id)
      WHERE route.route_id=r.runner_route_id;
    IF r.state='queued' THEN
        aid:=r.active_attempt_id;
    ELSE
        INSERT INTO harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,execution_target_id,
          deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,native_session_id)
          VALUES(r.organization_id,r.project_id,r.principal_id,r.id,gen_random_uuid(),r.workspace_id,r.execution_target_id,
            r.deployment_revision_id,b.runtime_instance_id,b.harness_release_id,epoch,b.instance_generation,'harniqo_'||r.session_id)
          ON CONFLICT (workspace_id) WHERE released_at IS NULL DO NOTHING RETURNING attempt_id INTO aid;
        IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;
    moment:=clock_timestamp();
    INSERT INTO harniqo.runner_assignments(runner_id,route_id,request_id,offered_proofs,run_id,attempt_id,issued_at,expires_at)
      VALUES(reg.runner_id,r.runner_route_id,req,proofs,r.id,aid,moment,least(reg.certificate_expires_at,moment+interval '30 seconds',
        moment+make_interval(secs=>(SELECT (v.snapshot->'limits'->>'wall_time_seconds')::integer
          FROM harniqo.deployment_configuration_revisions v WHERE v.deployment_revision_id=r.deployment_revision_id)))) RETURNING * INTO a;
    IF r.state='accepted' THEN
        UPDATE harniqo.runs SET active_attempt_id=aid WHERE id=r.id;
        PERFORM harniqo.runner_status(r.id,'queued');
    END IF;
    PERFORM harniqo.runner_status(r.id,'provisioning');
    RETURN harniqo.runner_assignment_view(a);
END $$;
