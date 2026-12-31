CREATE FUNCTION harniqo.runner_output(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,
  native_id text,prompt jsonb,ack uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
DECLARE a harniqo.runner_assignments%ROWTYPE; dispatch jsonb; deadline timestamptz;
BEGIN
  -- Same lock order and current execution authority as Runner artifact publication.
  PERFORM harniqo.access_runner_assignment(fp,epoch,build,policy,aid,binding,'input',NULL);
  SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid;
  deadline:=least(a.expires_at,to_timestamp((a.vm_current->>'expires_at')::bigint));
  IF deadline<=clock_timestamp() OR (a.vm_launch IS NOT NULL AND a.vm_current IS NULL)
    OR NOT EXISTS(SELECT FROM harniqo.hermes_attempts h JOIN harniqo.runs r ON r.id=h.run_id
      WHERE h.attempt_id=a.attempt_id AND h.run_id=a.run_id AND h.native_run_id=native_id
        AND r.active_attempt_id=h.attempt_id AND r.state IN ('running','waiting_approval') AND h.released_at IS NULL)
    OR (prompt IS NOT NULL AND prompt->>'attemptId' IS DISTINCT FROM a.attempt_id::text)
    THEN RAISE EXCEPTION 'approval_outside_execution' USING ERRCODE='HQ409'; END IF;
  dispatch:=harniqo.sync_output(a.run_id,a.attempt_id,native_id,prompt,ack);
  IF dispatch IS NOT NULL THEN
    dispatch:=dispatch || jsonb_build_object('promptId',prompt->>'promptId','generation',prompt->'generation',
      'parametersSha256',prompt->>'parametersSha256',
      'expiresAtMs',least((dispatch->>'expiresAtMs')::bigint,floor(extract(epoch FROM deadline)*1000)::bigint));
  END IF;
  RETURN jsonb_build_object('native_run_id',native_id) || CASE WHEN dispatch IS NULL THEN '{}'::jsonb
    ELSE jsonb_build_object('dispatch',dispatch) END;
END $$;
REVOKE ALL ON FUNCTION harniqo.runner_output(text,uuid,text,text,uuid,jsonb,text,jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.runner_output(text,uuid,text,text,uuid,jsonb,text,jsonb,uuid) TO harniqo_runner_api;
