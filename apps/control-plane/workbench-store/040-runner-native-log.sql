-- Commit optional redacted records with their event batch. Preserve old spooled batches.
CREATE OR REPLACE FUNCTION harniqo.commit_runner_events(fp text,epoch uuid,policy text,batch jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE first_event jsonb:=batch#>'{events,0}'; aid uuid:=(first_event->>'stream_id')::uuid;
  bid uuid:=(batch->>'batch_id')::uuid; build text; lease jsonb:=first_event->'binding';
  a harniqo.runner_assignments%ROWTYPE; r harniqo.runs%ROWTYPE; h harniqo.hermes_attempts%ROWTYPE;
  prior harniqo.runner_event_receipts%ROWTYPE; body_hash bytea:=sha256(convert_to(batch::text,'UTF8'));
  expected jsonb; e jsonb; n integer; used integer; source_no integer; native_pos integer;
  previous_pos integer; log_row jsonb;
BEGIN
  SELECT build_id INTO build FROM harniqo.runner_registrations WHERE fingerprint=fp;
  IF build IS NULL THEN RAISE EXCEPTION 'runner_not_registered' USING ERRCODE='42501'; END IF;
  PERFORM harniqo.access_runner_assignment(fp,epoch,build,policy,aid,lease,'input',NULL);
  SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid;
  SELECT * INTO STRICT r FROM harniqo.runs WHERE id=a.run_id;
  SELECT * INTO STRICT h FROM harniqo.hermes_attempts WHERE attempt_id=a.attempt_id;
  IF h.native_run_id IS NULL OR (a.vm_current->>'expires_at')::bigint<=extract(epoch FROM clock_timestamp())
    THEN RAISE EXCEPTION 'event_outside_execution' USING ERRCODE='HQ409'; END IF;

  SELECT * INTO prior FROM harniqo.runner_event_receipts WHERE assignment_id=aid AND batch_id=bid;
  IF FOUND THEN
    IF prior.digest<>body_hash THEN RAISE EXCEPTION 'request_id_conflict' USING ERRCODE='HQ409'; END IF;
    source_no:=prior.through_seq;
  ELSE
    n:=jsonb_array_length(batch->'events');
    IF bid IS NULL OR n NOT BETWEEN 1 AND 256 OR h.native_source_seq+n>4096 THEN
      RAISE EXCEPTION 'event_limit' USING ERRCODE='22023'; END IF;
    native_pos:=coalesce((batch->>'native_cursor')::integer,h.native_event_cursor+n);
    IF native_pos NOT BETWEEN h.native_event_cursor+n AND 32767 THEN
      RAISE EXCEPTION 'native_cursor_conflict' USING ERRCODE='HQ409'; END IF;
    IF batch ? 'native_logs' AND jsonb_array_length(batch->'native_logs') IS DISTINCT FROM n THEN
      RAISE EXCEPTION 'invalid_native_logs' USING ERRCODE='22023'; END IF;
    previous_pos:=h.native_event_cursor;
    expected:=jsonb_build_object('contract_version','0.1.0','scope',jsonb_build_object(
      'organization_id',r.organization_id,'project_id',r.project_id),'run_id',r.id,'attempt_id',a.attempt_id,
      'runtime_instance_id',h.runtime_instance_id,'binding',lease,'stream_id',aid);
    source_no:=h.native_source_seq;
    used:=h.native_preview_bytes;
    FOR e IN SELECT value FROM jsonb_array_elements(batch->'events') LOOP
      log_row:=(batch->'native_logs')->(source_no-h.native_source_seq);
      IF log_row IS NOT NULL THEN
        IF (log_row->>'run_id') IS DISTINCT FROM h.native_run_id
          OR coalesce((log_row->>'seq')::integer,-1) NOT BETWEEN previous_pos+1 AND native_pos THEN
          RAISE EXCEPTION 'native_log_mismatch' USING ERRCODE='HQ409'; END IF;
        previous_pos:=(log_row->>'seq')::integer;
      END IF;
      source_no:=source_no+1;
      IF (e-'type'-'payload'-'observed_at'-'source_seq') IS DISTINCT FROM expected THEN
        RAISE EXCEPTION 'event_scope_mismatch' USING ERRCODE='42501'; END IF;
      IF (e->>'source_seq')::bigint IS DISTINCT FROM source_no::bigint THEN
        RAISE EXCEPTION 'non_contiguous_stream' USING ERRCODE='HQ409'; END IF;
      IF e->>'type'='text.preview_delta' AND (e#>>'{payload,block_id}')::uuid=a.attempt_id THEN
        used:=used+octet_length(e#>>'{payload,text}');
      ELSIF e->>'type'='subtask.updated' THEN
        IF (e->'payload') IS DISTINCT FROM jsonb_build_object('subtask_id',e#>>'{payload,subtask_id}','status',e#>>'{payload,status}')
          OR coalesce(e#>>'{payload,subtask_id}','') COLLATE "C" !~ '^[a-zA-Z0-9_.:-]{1,128}$'
          OR coalesce(e#>>'{payload,status}','') NOT IN ('started','completed','failed','timeout','cancelled','unknown') THEN
          RAISE EXCEPTION 'unsupported_event' USING ERRCODE='22023';
        END IF;
      ELSIF e->>'type'='tool.started' THEN
        IF (e->'payload') IS DISTINCT FROM jsonb_build_object('tool_call_id',e#>>'{payload,tool_call_id}',
            'tool_name',e#>>'{payload,tool_name}','parameters_observed',false)
          OR length(coalesce(e#>>'{payload,tool_call_id}','')) NOT BETWEEN 1 AND 256
          OR e#>>'{payload,tool_call_id}' ~ '[[:cntrl:]]'
          OR coalesce(e#>>'{payload,tool_name}','') COLLATE "C" !~ '^[a-zA-Z0-9_.:-]{1,128}$' THEN
          RAISE EXCEPTION 'unsupported_event' USING ERRCODE='22023';
        END IF;
      ELSIF e->>'type' IS DISTINCT FROM 'tool.completed' OR (e->'payload') ? 'result_file_id' THEN
        RAISE EXCEPTION 'unsupported_event' USING ERRCODE='22023';
      END IF;
      IF used>least(262144,r.configuration_max_output_bytes/4) THEN
        RAISE EXCEPTION 'preview_limit' USING ERRCODE='22023'; END IF;
      INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,source,native_log)
        VALUES(r.organization_id,r.project_id,r.principal_id,gen_random_uuid(),r.id,
          r.last_seq+source_no-h.native_source_seq,clock_timestamp(),e,log_row);
    END LOOP;
    UPDATE harniqo.runs SET last_seq=last_seq+n WHERE id=r.id;
    UPDATE harniqo.hermes_attempts SET native_event_cursor=native_pos,native_source_seq=source_no,
      native_preview_bytes=used,native_event_state='following' WHERE attempt_id=h.attempt_id;
    INSERT INTO harniqo.runner_event_receipts VALUES(aid,bid,body_hash,source_no);
  END IF;
  RETURN jsonb_build_object('batch_id',bid,'rejected_event_ids','[]'::jsonb,'acks',jsonb_build_array(
    jsonb_build_object('attempt_id',a.attempt_id,'stream_id',aid,'binding',lease,'level','committed','committed_through',source_no)));
END $$;
