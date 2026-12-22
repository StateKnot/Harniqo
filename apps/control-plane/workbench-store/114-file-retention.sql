-- Keep the original snapshot identity for historical runs and idempotency.
-- Once removed it can never be submitted again as an empty set of inputs.
ALTER TABLE harniqo.input_snapshots ADD COLUMN removed_at timestamptz;
CREATE FUNCTION harniqo.check_snapshot_lifetime() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE snapshot uuid:=(to_jsonb(NEW)->>TG_ARGV[0])::uuid; removed timestamptz;
BEGIN
  IF snapshot IS NOT NULL THEN
    SELECT removed_at INTO removed FROM harniqo.input_snapshots s
      WHERE (s.organization_id,s.project_id,s.principal_id,s.id)=
        (NEW.organization_id,NEW.project_id,NEW.principal_id,snapshot) FOR SHARE;
    IF removed IS NOT NULL THEN RAISE EXCEPTION 'snapshot_removed' USING ERRCODE='HQ062'; END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.check_snapshot_lifetime() FROM PUBLIC;
DO $$
DECLARE binding record;
BEGIN
  FOR binding IN SELECT * FROM (VALUES
    ('runs','input_snapshot_id'),('run_targets','input_snapshot_id'),('session_branches','transfer_snapshot_id'),
    ('comparisons','input_snapshot_id'),('comparison_jobs','snapshot_id'),('trial_jobs','snapshot_id'),
    ('input_snapshot_files','snapshot_id')) AS bindings(relation,field)
  LOOP
    EXECUTE format('CREATE TRIGGER live_snapshot BEFORE INSERT OR UPDATE OF %I ON harniqo.%I
      FOR EACH ROW EXECUTE FUNCTION harniqo.check_snapshot_lifetime(%L)',binding.field,binding.relation,binding.field);
  END LOOP;
END $$;

CREATE TABLE harniqo.file_removals(
  run_id uuid NOT NULL REFERENCES harniqo.runs(id),
  object_id uuid NOT NULL REFERENCES harniqo.workbench_objects(id),
  file_id uuid NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(run_id,object_id)
);
CREATE TRIGGER immutable_file_removals BEFORE UPDATE OR DELETE ON harniqo.file_removals
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
CREATE TABLE harniqo.file_cursor(singleton boolean PRIMARY KEY CHECK(singleton),last_id uuid);
INSERT INTO harniqo.file_cursor VALUES(true,NULL);
REVOKE ALL ON harniqo.file_removals,harniqo.file_cursor
  FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api,harniqo_runner_operator;
CREATE INDEX artifacts_for_retention ON harniqo.workbench_artifacts(run_id);
CREATE INDEX retained_snapshot_files ON harniqo.input_snapshot_files(organization_id,project_id,principal_id,file_id);
CREATE INDEX verification_retained_artifacts ON harniqo.verification_attempts(artifact_id) WHERE artifact_id IS NOT NULL;

-- A category is all-or-nothing within the reviewed scope. Never detach a
-- single file out of a shared or partially protected snapshot.
CREATE FUNCTION harniqo.file_plan(rid uuid,whole boolean,kind text,writing boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  anchor harniqo.runs; policy jsonb; inventory jsonb; counts jsonb; plan jsonb;
  selected uuid[]; snapshots uuid[]; org uuid; pid uuid; actor uuid;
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
  SELECT array_agg(r.id),array_agg(DISTINCT r.input_snapshot_id) INTO selected,snapshots FROM harniqo.runs r
    WHERE (r.organization_id,r.project_id,r.principal_id,r.session_id,r.workspace_id)=
      (org,pid,actor,anchor.session_id,anchor.workspace_id) AND (whole OR r.id=rid);
  IF writing AND kind='inputs' THEN
    PERFORM FROM harniqo.input_snapshots s WHERE (s.organization_id,s.project_id,s.principal_id)=(org,pid,actor)
      AND s.id=ANY(snapshots) ORDER BY s.id FOR UPDATE;
    PERFORM FROM harniqo.workbench_uploads u JOIN harniqo.input_snapshot_files f ON u.id=f.file_id
      WHERE (f.organization_id,f.project_id,f.principal_id)=(org,pid,actor) AND f.snapshot_id=ANY(snapshots)
      ORDER BY u.id FOR UPDATE OF u;
  ELSIF writing AND kind='artifacts' THEN
    PERFORM FROM harniqo.workbench_artifacts a WHERE a.run_id=ANY(selected) ORDER BY a.id FOR UPDATE;
  END IF;
  inventory:=harniqo.task_inventory(org,pid,actor,rid,anchor.session_id,whole,policy);
  counts:=inventory->'categories'->kind;
  IF (inventory->>'runs')::int<>cardinality(selected) OR inventory->>'active_runs'<>'0'
    OR inventory->>'uncertain_runs'<>'0' OR inventory->>'pending_writers'<>'0' OR inventory->>'unsettled_runs'<>'0'
    OR counts->>'linked'<>'0' OR counts->>'within_retention'<>'0' OR counts->>'total'='0'
    OR counts->>'retain_until' IS NULL THEN RETURN NULL; END IF;

  WITH files AS (
    SELECT u.object_key,u.id AS file_id,array_agg(r.id ORDER BY r.id) AS owners
    FROM harniqo.runs r JOIN harniqo.input_snapshot_files f ON
      (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(org,pid,actor,r.input_snapshot_id)
    JOIN harniqo.workbench_uploads u ON u.id=f.file_id
    WHERE kind='inputs' AND r.id=ANY(selected) AND u.state='ready'
      AND (u.transfer_until IS NULL OR u.transfer_until<=statement_timestamp())
    GROUP BY u.object_key,u.id
    UNION ALL
    SELECT a.object_key,a.id,ARRAY[a.run_id] FROM harniqo.workbench_artifacts a
    WHERE kind='artifacts' AND a.run_id=ANY(selected)
      AND NOT EXISTS(SELECT FROM harniqo.verification_attempts v WHERE v.artifact_id=a.id)
  )
  SELECT jsonb_agg(jsonb_build_array(o.id,f.file_id,f.owners) ORDER BY o.id) INTO plan
    FROM files f JOIN harniqo.workbench_objects o ON o.object_key=f.object_key
    WHERE (o.organization_id,o.project_id,o.principal_id)=(org,pid,actor)
      AND o.state='registered' AND o.published_at IS NOT NULL
      AND o.writer_until<=statement_timestamp() AND (o.claim_until IS NULL OR o.claim_until<=statement_timestamp());
  IF jsonb_array_length(plan)=(counts->>'total')::int THEN RETURN plan; END IF;
  RETURN NULL;
END $$;

-- Commit the removal of all authoritative references together with the
-- exact deleting keys. The existing lifecycle job performs remote I/O later.
CREATE FUNCTION harniqo.remove_files(kind text,plan jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE ids uuid[]; objects uuid[]; n int;
BEGIN
  SELECT array_agg((item->>0)::uuid),array_agg((item->>1)::uuid) INTO objects,ids
    FROM jsonb_array_elements(plan) item;
  INSERT INTO harniqo.file_removals(run_id,object_id,file_id)
    SELECT owner_id::uuid,(item->>0)::uuid,(item->>1)::uuid
    FROM jsonb_array_elements(plan) item CROSS JOIN LATERAL jsonb_array_elements_text(item->2) owner_id;
  IF kind='inputs' THEN
    UPDATE harniqo.input_snapshots s SET removed_at=statement_timestamp()
      WHERE EXISTS(SELECT FROM harniqo.input_snapshot_files f WHERE f.file_id=ANY(ids) AND
        (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(s.organization_id,s.project_id,s.principal_id,s.id));
    DELETE FROM harniqo.input_snapshot_files WHERE file_id=ANY(ids);
    UPDATE harniqo.workbench_uploads SET state='expired',expired_at=statement_timestamp(),
      verified_at=NULL,transfer_id=NULL,transfer_until=NULL WHERE id=ANY(ids) AND state='ready';
  ELSIF kind='artifacts' THEN
    DELETE FROM harniqo.workbench_artifacts WHERE id=ANY(ids);
  ELSE RAISE EXCEPTION 'invalid_category'; END IF;
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>cardinality(ids) THEN RAISE EXCEPTION 'files_changed' USING ERRCODE='HQ062'; END IF;
  UPDATE harniqo.workbench_objects SET state='deleting',gc_after=least(gc_after,statement_timestamp())
    WHERE id=ANY(objects) AND state='registered' AND writer_until<=statement_timestamp()
      AND (claim_until IS NULL OR claim_until<=statement_timestamp());
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>cardinality(ids) THEN RAISE EXCEPTION 'writer_changed' USING ERRCODE='HQ062'; END IF;
END $$;

-- Return the original command count on retries, with current store ACKs.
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
  IF operation IS NULL OR operation NOT IN ('preview','delete_traces','delete_inputs','delete_artifacts') THEN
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
    FOREACH kind IN ARRAY ARRAY['traces','inputs','artifacts'] LOOP
      IF deleting AND operation<>'delete_'||kind THEN CONTINUE; END IF;
      IF impact->'categories'->kind->>'total'='0' AND NOT deleting THEN CONTINUE; END IF;
      plan:=CASE WHEN kind='traces' THEN harniqo.trace_plan(rid,whole,deleting)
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
      ELSE PERFORM harniqo.remove_files(kind,plan); END IF;
      prior.changed:=jsonb_array_length(plan);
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

CREATE FUNCTION harniqo.expire_files(apply boolean)
RETURNS integer LANGUAGE plpgsql STRICT SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  cursor_id uuid; candidate uuid; examined int:=0; eligible int:=0; plan jsonb; kind text;
  processed uuid[]:='{}'; item jsonb;
BEGIN
  SELECT last_id INTO cursor_id FROM harniqo.file_cursor FOR UPDATE;
  FOR candidate IN SELECT r.id FROM harniqo.runs r WHERE r.ended_at IS NOT NULL AND (cursor_id IS NULL OR r.id>cursor_id)
    AND (EXISTS(SELECT FROM harniqo.workbench_artifacts a WHERE a.run_id=r.id)
      OR EXISTS(SELECT FROM harniqo.input_snapshot_files f WHERE (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=
        (r.organization_id,r.project_id,r.principal_id,r.input_snapshot_id)))
    ORDER BY r.id LIMIT 25 LOOP
    cursor_id:=candidate; examined:=examined+1;
    FOREACH kind IN ARRAY ARRAY['inputs','artifacts'] LOOP
      plan:=harniqo.file_plan(candidate,false,kind,apply);
      -- A snapshot may serve multiple turns of the same session.
      IF plan IS NULL AND kind='inputs' THEN plan:=harniqo.file_plan(candidate,true,kind,apply); END IF;
      IF plan IS NULL THEN CONTINUE; END IF;
      FOR item IN SELECT * FROM jsonb_array_elements(plan) LOOP
        IF NOT (item->>0)::uuid=ANY(processed) THEN
          processed:=array_append(processed,(item->>0)::uuid);
          eligible:=eligible+1;
        END IF;
      END LOOP;
      IF apply THEN PERFORM harniqo.remove_files(kind,plan); END IF;
    END LOOP;
  END LOOP;
  IF apply THEN UPDATE harniqo.file_cursor SET last_id=CASE WHEN examined=25 THEN cursor_id END; END IF;
  RETURN eligible;
END $$;
REVOKE ALL ON FUNCTION harniqo.file_plan(uuid,boolean,text,boolean),harniqo.remove_files(text,jsonb),
  harniqo.expire_files(boolean) FROM PUBLIC;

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
    'can_rerun',r.state='failed' AND m.can_submit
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
