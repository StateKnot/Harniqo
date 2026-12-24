-- Apply after 024. The API owns storage access. The peer can only submit bytes
-- for a file in the exact Attempt's frozen manifest. No direct table grants.
ALTER TABLE harniqo.runner_assignments ADD COLUMN artifact_manifest jsonb;

CREATE FUNCTION harniqo.runner_missing_artifacts(a harniqo.runner_assignments) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT coalesce(jsonb_agg(f->'uploadId' ORDER BY f->>'uploadId'),'[]'::jsonb)
  FROM jsonb_array_elements(a.artifact_manifest) f
  WHERE NOT EXISTS(SELECT FROM harniqo.workbench_artifacts p
    WHERE p.run_id=a.run_id AND p.attempt_id=a.attempt_id AND p.filename=f->>'filename'
      AND p.media_type=f->>'mediaType' AND p.size_bytes=(f->>'byteSize')::bigint AND p.sha256=f->>'sha256')
$$;
REVOKE ALL ON FUNCTION harniqo.runner_missing_artifacts(harniqo.runner_assignments) FROM PUBLIC;

CREATE FUNCTION harniqo.runner_artifact_access(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,
  action text,files jsonb,file_id uuid,token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a harniqo.runner_assignments%ROWTYPE; r harniqo.runs%ROWTYPE; item jsonb;
  obj harniqo.workbench_objects%ROWTYPE; total bigint; n integer; recovering boolean:=false;
BEGIN
  -- Same Run -> assignment lock order, registration, lease, deadline, VM stop,
  -- membership and cancellation checks as input transfer, including on commit.
  PERFORM harniqo.access_runner_assignment(fp,epoch,build,policy,aid,binding,'input',NULL);
  SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid;
  SELECT * INTO STRICT r FROM harniqo.runs WHERE id=a.run_id;
  IF (a.vm_current->>'expires_at')::bigint<=extract(epoch FROM clock_timestamp())
    OR NOT EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.attempt_id=a.attempt_id AND h.native_run_id IS NOT NULL)
    THEN RAISE EXCEPTION 'artifact_outside_execution' USING ERRCODE='HQ409'; END IF;

  IF action='declare' THEN
    IF jsonb_typeof(files) IS DISTINCT FROM 'array' OR jsonb_array_length(files) NOT BETWEEN 1 AND 16 THEN
      RAISE EXCEPTION 'invalid_manifest' USING ERRCODE='22023'; END IF;
    SELECT count(*),sum((f->>'byteSize')::bigint) INTO n,total FROM jsonb_array_elements(files) f;
    IF total>least(268435456,r.configuration_max_output_bytes)
      OR (SELECT count(DISTINCT f->>'filename') FROM jsonb_array_elements(files) f)<>n
      OR (SELECT count(DISTINCT (f->>'uploadId')::uuid) FROM jsonb_array_elements(files) f)<>n
      OR EXISTS(SELECT FROM jsonb_array_elements(files) f WHERE
        NOT (f ?& ARRAY['filename','mediaType','byteSize','sha256','uploadId'])
        OR (f->>'byteSize')::bigint NOT BETWEEN 0 AND 67108864 OR (f->>'sha256') !~ '^[0-9a-f]{64}$')
      THEN RAISE EXCEPTION 'invalid_manifest' USING ERRCODE='22023'; END IF;
    IF a.artifact_manifest IS NULL THEN
      UPDATE harniqo.runner_assignments SET artifact_manifest=files WHERE id=aid RETURNING * INTO a;
    ELSIF files IS DISTINCT FROM a.artifact_manifest THEN
      RAISE EXCEPTION 'request_id_conflict' USING ERRCODE='HQ409';
    END IF;
    RETURN jsonb_build_object('missing',harniqo.runner_missing_artifacts(a));
  END IF;
  SELECT f INTO item FROM jsonb_array_elements(a.artifact_manifest) f WHERE (f->>'uploadId')::uuid=file_id;
  IF item IS NULL OR token IS NULL THEN RAISE EXCEPTION 'file_outside_assignment' USING ERRCODE='42501'; END IF;
  IF action='begin' AND NOT (harniqo.runner_missing_artifacts(a) ? file_id::text) THEN
    RETURN jsonb_build_object('file',item,'published',true);
  END IF;

  SELECT * INTO obj FROM harniqo.workbench_objects o WHERE o.run_id=a.run_id AND o.attempt_id=a.attempt_id
    AND o.filename=item->>'filename' AND o.purpose='artifact' AND o.state='registered' AND o.published_at IS NULL
    AND o.size_bytes=(item->>'byteSize')::bigint AND o.sha256=item->>'sha256'
    AND (action='begin' OR o.writer_token=token)
    ORDER BY registered_at DESC,id DESC LIMIT 1 FOR UPDATE;
  IF action='begin' THEN
    IF obj.claim_until>clock_timestamp() THEN RAISE EXCEPTION 'publication_busy' USING ERRCODE='55P03'; END IF;
    IF obj.id IS NOT NULL THEN
      UPDATE harniqo.workbench_objects SET writer_token=token,claim_until=clock_timestamp()+interval '30 seconds',
        writer_until=greatest(writer_until,clock_timestamp()+interval '15 minutes') WHERE id=obj.id;
      recovering:=true;
    END IF;
  ELSIF obj.id IS NULL OR obj.claim_until<=clock_timestamp() THEN
    RAISE EXCEPTION 'publication_fenced' USING ERRCODE='HQ409';
  ELSIF action='check' THEN
    RETURN '{}'::jsonb;
  ELSIF action='commit' THEN
    INSERT INTO harniqo.workbench_artifacts(organization_id,project_id,principal_id,id,run_id,attempt_id,
      filename,media_type,size_bytes,sha256,object_key)
      VALUES(r.organization_id,r.project_id,r.principal_id,gen_random_uuid(),r.id,a.attempt_id,
        obj.filename,item->>'mediaType',obj.size_bytes,obj.sha256,obj.object_key);
    UPDATE harniqo.workbench_objects SET published_at=clock_timestamp(),writer_token=NULL,claim_until=NULL WHERE id=obj.id;
    RETURN '{}'::jsonb;
  ELSIF action IN ('release','replace') THEN
    UPDATE harniqo.workbench_objects SET writer_token=NULL,claim_until=NULL WHERE id=obj.id;
    IF action='release' THEN RETURN '{}'::jsonb; END IF;
  ELSE
    RAISE EXCEPTION 'unknown_artifact_action' USING ERRCODE='22023';
  END IF;
  -- An ambiguous old PUT can still finish. Its key stays in the GC journal and
  -- is never overwritten, even after a missing or corrupt readback.
  IF NOT recovering THEN
    INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,purpose,run_id,attempt_id,
      filename,size_bytes,sha256,writer_token,claim_until)
      VALUES(r.organization_id,r.project_id,r.principal_id,
        concat_ws('/','harniqo',r.organization_id,r.project_id,r.principal_id,gen_random_uuid()),
        'artifact',r.id,a.attempt_id,item->>'filename',(item->>'byteSize')::bigint,item->>'sha256',
        token,clock_timestamp()+interval '30 seconds') RETURNING * INTO obj;
  END IF;
  RETURN jsonb_build_object('file',item,'key',obj.object_key,'recover',recovering);
END $$;
REVOKE ALL ON FUNCTION harniqo.runner_artifact_access(text,uuid,text,text,uuid,jsonb,text,jsonb,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.runner_artifact_access(text,uuid,text,text,uuid,jsonb,text,jsonb,uuid,uuid) TO harniqo_runner_api;

CREATE FUNCTION harniqo.runner_result_artifacts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE used bigint;
BEGIN
  SELECT coalesce(sum(size_bytes),0) INTO used FROM harniqo.workbench_artifacts p
    WHERE p.run_id=NEW.run_id AND p.attempt_id=NEW.attempt_id;
  IF harniqo.runner_missing_artifacts(NEW)<>'[]'::jsonb OR
    used+octet_length(NEW.terminal_result->>'output_text')>(SELECT configuration_max_output_bytes FROM harniqo.runs WHERE id=NEW.run_id)
    THEN RAISE EXCEPTION 'artifact_publication_incomplete' USING ERRCODE='HQ409'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.runner_result_artifacts() FROM PUBLIC;
CREATE TRIGGER runner_result_artifacts BEFORE UPDATE OF terminal_result ON harniqo.runner_assignments
  FOR EACH ROW WHEN (NEW.artifact_manifest IS NOT NULL AND NEW.terminal_result->>'state'='succeeded')
  EXECUTE FUNCTION harniqo.runner_result_artifacts();
