-- Only terminal replay rows (including native_log) may be removed here.
-- Keep the output projection, billing, approvals, artifacts and run itself.
CREATE TABLE harniqo.trace_removals(
  organization_id uuid NOT NULL,project_id uuid NOT NULL,principal_id uuid NOT NULL,
  run_id uuid NOT NULL,first_seq bigint NOT NULL,last_seq bigint NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(run_id,last_seq), CHECK(first_seq>0 AND first_seq<=last_seq)
);
CREATE TRIGGER immutable_trace_removals BEFORE UPDATE OR DELETE ON harniqo.trace_removals
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
CREATE TABLE harniqo.trace_cursor(singleton boolean PRIMARY KEY CHECK(singleton),last_id uuid);
INSERT INTO harniqo.trace_cursor VALUES(true,NULL);
CREATE INDEX trace_by_run ON harniqo.run_events(run_id,seq);
CREATE INDEX pending_trace_expiry ON harniqo.runs(id) WHERE ended_at IS NOT NULL
  AND output_text IS NOT NULL AND events_pruned_through<last_seq;
REVOKE ALL ON harniqo.trace_removals,harniqo.trace_cursor
  FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api,harniqo_runner_operator;

-- All writers use the same policy, session and target order. Target FK
-- locks block new workspace turns until the checked ranges have committed.
CREATE FUNCTION harniqo.trace_plan(rid uuid,whole boolean,writing boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  anchor harniqo.runs; policy jsonb; inventory jsonb; ranges jsonb;
BEGIN
  SELECT * INTO STRICT anchor FROM harniqo.runs WHERE id=rid;
  IF writing THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended(anchor.organization_id::text,110));
  END IF;
  policy:=harniqo.retention_effective(harniqo.retention_rule(anchor.organization_id,NULL),
    harniqo.retention_rule(anchor.organization_id,anchor.project_id));
  IF policy->>'hold'<>'false' OR policy->'days'->>'traces' IS NULL THEN RETURN NULL; END IF;
  IF writing THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(anchor.session_id::text,111));
    PERFORM FROM harniqo.run_targets t WHERE (t.organization_id,t.project_id,t.workspace_id)=
      (anchor.organization_id,anchor.project_id,anchor.workspace_id) ORDER BY t.session_id FOR UPDATE;
    PERFORM FROM harniqo.runs r WHERE (r.organization_id,r.project_id,r.workspace_id)=
      (anchor.organization_id,anchor.project_id,anchor.workspace_id) ORDER BY r.id FOR UPDATE;
  END IF;
  inventory:=harniqo.task_inventory(anchor.organization_id,anchor.project_id,anchor.principal_id,rid,anchor.session_id,whole,policy);
  IF inventory->>'active_runs'<>'0' OR inventory->>'uncertain_runs'<>'0'
    OR inventory->>'pending_writers'<>'0' OR inventory->>'unsettled_runs'<>'0'
    OR inventory#>>'{categories,reports,total}'<>'0'
    OR inventory#>>'{categories,traces,within_retention}'<>'0' THEN RETURN NULL; END IF;
  SELECT jsonb_agg(jsonb_build_array(r.id,r.events_pruned_through,r.last_seq) ORDER BY r.id) INTO ranges
    FROM jsonb_array_elements(inventory->'members') m JOIN harniqo.runs r ON r.id=(m->>0)::uuid
    WHERE r.state IN ('succeeded','cancelled','failed') AND r.output_text IS NOT NULL
      AND r.workspace_id=anchor.workspace_id AND r.events_pruned_through<r.last_seq
      AND r.ended_at+(policy->'days'->>'traces')::int*interval '24 hours'<=statement_timestamp()
      AND (SELECT count(*)=r.last_seq-r.events_pruned_through AND min(seq)=r.events_pruned_through+1 AND max(seq)=r.last_seq
        FROM harniqo.run_events e WHERE (e.organization_id,e.project_id,e.principal_id,e.run_id)=
          (r.organization_id,r.project_id,r.principal_id,r.id));
  IF jsonb_array_length(ranges)=(inventory#>>'{categories,traces,total}')::int THEN RETURN ranges; END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION harniqo.remove_trace_ranges(ranges jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  item jsonb; rid uuid; floor_seq bigint; through_seq bigint; removed bigint;
BEGIN
  FOR item IN SELECT * FROM jsonb_array_elements(ranges) LOOP
    rid:=(item->>0)::uuid; floor_seq:=(item->>1)::bigint; through_seq:=(item->>2)::bigint;
    DELETE FROM harniqo.run_events WHERE run_id=rid AND seq>floor_seq AND seq<=through_seq;
    GET DIAGNOSTICS removed=ROW_COUNT;
    UPDATE harniqo.runs SET events_pruned_through=through_seq WHERE id=rid AND events_pruned_through=floor_seq
      AND last_seq>=through_seq AND ended_at IS NOT NULL AND output_text IS NOT NULL;
    IF NOT FOUND OR removed<>through_seq-floor_seq THEN RAISE EXCEPTION 'trace_changed' USING ERRCODE='HQ062'; END IF;
    INSERT INTO harniqo.trace_removals(organization_id,project_id,principal_id,run_id,first_seq,last_seq)
      SELECT organization_id,project_id,principal_id,id,floor_seq+1,through_seq FROM harniqo.runs WHERE id=rid;
  END LOOP;
END $$;

ALTER FUNCTION harniqo.task_disposition(uuid,uuid,text,jsonb) RENAME TO archive_disposition;
REVOKE EXECUTE ON FUNCTION harniqo.archive_disposition(uuid,uuid,text,jsonb) FROM harniqo_control;
CREATE FUNCTION harniqo.task_disposition(pid uuid,rid uuid,request text,body jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=current_setting('app.organization_id')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid;
  deleting boolean:=body->>'action'='delete_traces';
  admin boolean; impact jsonb; ranges jsonb; token text; prior harniqo.task_archive_commands;
  preview jsonb:=jsonb_build_object('scope',body->'scope','action','preview','confirmation',NULL);
BEGIN
  IF body->>'action' NOT IN ('preview','delete_traces') THEN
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
    IF FOUND THEN
      IF (prior.project_id,prior.anchor,prior.command) IS DISTINCT FROM (pid,rid,body)
        THEN RAISE EXCEPTION 'key_conflict' USING ERRCODE='HQ109'; END IF;
    END IF;
  END IF;
  -- Verify ownership before acquiring any workspace locks.
  impact:=harniqo.archive_disposition(pid,rid,CASE WHEN prior.changed IS NULL THEN request ELSE gen_random_uuid()::text END,
    CASE WHEN deleting THEN preview ELSE body END);
  IF NOT admin THEN RETURN impact; END IF;
  IF prior.changed IS NULL THEN
    ranges:=harniqo.trace_plan(rid,body->>'scope'='session',deleting);
    IF deleting THEN impact:=harniqo.archive_disposition(pid,rid,request,preview); END IF;
    IF ranges IS NOT NULL THEN
      token:=encode(sha256(convert_to(jsonb_build_array('delete_traces',impact->'confirmation',ranges)::text,'UTF8')),'hex');
    END IF;
    IF NOT deleting THEN
      RETURN CASE WHEN token IS NULL THEN impact ELSE impact||jsonb_build_object('trace_confirmation',token) END;
    END IF;
    IF token IS NULL OR token IS DISTINCT FROM body->>'confirmation' THEN
      RAISE EXCEPTION 'trace_changed' USING ERRCODE='HQ062'; END IF;
    PERFORM harniqo.remove_trace_ranges(ranges);
    prior.changed:=jsonb_array_length(ranges);
    impact:=harniqo.archive_disposition(pid,rid,request,preview);
    INSERT INTO harniqo.task_archive_commands(organization_id,project_id,principal_id,request_key,anchor,command,changed)
      VALUES(org,pid,actor,request,rid,body,prior.changed);
  END IF;
  RETURN impact||jsonb_build_object('committed',jsonb_build_object('action','delete_traces','changed',prior.changed));
END $$;

-- Fair, bounded site scan. Dry run never consumes a candidate or moves the cursor.
CREATE FUNCTION harniqo.expire_traces(apply boolean)
RETURNS integer LANGUAGE plpgsql STRICT SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  cursor_id uuid; candidate uuid; examined int:=0; eligible int:=0; ranges jsonb;
BEGIN
  SELECT last_id INTO cursor_id FROM harniqo.trace_cursor FOR UPDATE;
  FOR candidate IN SELECT id FROM harniqo.runs WHERE ended_at IS NOT NULL AND output_text IS NOT NULL
    AND events_pruned_through<last_seq AND (cursor_id IS NULL OR id>cursor_id)
    ORDER BY id LIMIT 25 LOOP
    cursor_id:=candidate; examined:=examined+1;
    ranges:=harniqo.trace_plan(candidate,false,apply);
    IF ranges IS NULL THEN CONTINUE; END IF;
    eligible:=eligible+1;
    IF apply THEN PERFORM harniqo.remove_trace_ranges(ranges); END IF;
  END LOOP;
  IF apply THEN UPDATE harniqo.trace_cursor SET last_id=CASE WHEN examined=25 THEN cursor_id END; END IF;
  RETURN eligible;
END $$;
REVOKE ALL ON FUNCTION harniqo.trace_plan(uuid,boolean,boolean),harniqo.remove_trace_ranges(jsonb),
  harniqo.expire_traces(boolean),harniqo.task_disposition(uuid,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.task_disposition(uuid,uuid,text,jsonb) TO harniqo_control;
