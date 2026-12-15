-- A stopped guest can no longer answer lookup_start. Persist the Supervisor's
-- receipt and the broker proof atomically, with the same Run-first lock order
-- used for cancellation, completion and lease expiry.
ALTER TABLE harniqo.runner_assignments ADD COLUMN vm_interruption jsonb;

DROP FUNCTION harniqo.runner_vm_stopped(text,uuid,text,text,uuid,jsonb,text,jsonb,boolean);
CREATE FUNCTION harniqo.runner_vm_stopped(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,
  issuer text,proof jsonb,abandon boolean,interruption jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations%ROWTYPE; a harniqo.runner_assignments%ROWTYPE;
BEGIN
  reg:=harniqo.lock_runner(fp,epoch,build,policy);
  SELECT * INTO a FROM harniqo.runner_assignments WHERE id=aid AND runner_id=reg.runner_id;
  IF NOT FOUND OR a.vm_launch IS NULL THEN
    RAISE EXCEPTION 'unknown_runner_assignment' USING ERRCODE='42501'; END IF;
  PERFORM FROM harniqo.runs WHERE id=a.run_id FOR UPDATE;
  SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid FOR UPDATE;
  IF proof->>'method'='libvirt_absent_without_dispatch' AND abandon IS NOT TRUE THEN
    RAISE EXCEPTION 'vm_dispatch_contradiction' USING ERRCODE='HQ409'; END IF;
  IF a.vm_stop IS NOT NULL THEN
    IF a.vm_interruption IS DISTINCT FROM interruption
      OR abandon IS DISTINCT FROM coalesce(a.terminal_result ? 'broker_stop',false) THEN
      RAISE EXCEPTION 'vm_stop_replay_conflict' USING ERRCODE='HQ409'; END IF;
  ELSIF interruption IS NOT NULL THEN
    IF abandon IS NOT TRUE OR proof->>'method'='libvirt_absent_without_dispatch' THEN
      RAISE EXCEPTION 'vm_interruption_conflict' USING ERRCODE='HQ409'; END IF;
    IF interruption='{"unconfirmed":true}'::jsonb THEN
      IF EXISTS(SELECT FROM harniqo.hermes_attempts WHERE attempt_id=a.attempt_id AND native_run_id IS NOT NULL) THEN
        RAISE EXCEPTION 'native_receipt_already_known' USING ERRCODE='HQ409'; END IF;
    ELSE
      IF jsonb_typeof(interruption->'native_run_id') IS DISTINCT FROM 'string'
        OR jsonb_typeof(interruption->'native_session_id') IS DISTINCT FROM 'string'
        OR interruption-'native_run_id'-'native_session_id'<>'{}'::jsonb THEN
        RAISE EXCEPTION 'invalid_vm_interruption' USING ERRCODE='22023'; END IF;
      -- The started path validates the persisted Session and any prior native
      -- identity. It cannot renew authority, read input or open a new Attempt.
      PERFORM harniqo.access_runner_assignment_base(fp,epoch,build,policy,aid,binding,'started',interruption);
    END IF;
    UPDATE harniqo.runner_assignments SET vm_interruption=interruption WHERE id=aid;
  END IF;
  RETURN harniqo.record_vm_stop(aid,binding,issuer,proof,abandon);
END $$;
REVOKE ALL ON FUNCTION harniqo.runner_vm_stopped(text,uuid,text,text,uuid,jsonb,text,jsonb,boolean,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.runner_vm_stopped(text,uuid,text,text,uuid,jsonb,text,jsonb,boolean,jsonb) TO harniqo_runner_api;

-- Also cover a revoked Runner recovered by the operator with the same signed
-- proof. Absence before dispatch cannot coexist with a native start.
CREATE FUNCTION harniqo.interrupted_vm_usage() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE h harniqo.hermes_attempts%ROWTYPE;
BEGIN
  SELECT * INTO STRICT h FROM harniqo.hermes_attempts WHERE attempt_id=NEW.attempt_id;
  IF NEW.vm_stop->>'method'='libvirt_absent_without_dispatch' AND
    (h.native_run_id IS NOT NULL OR NEW.vm_interruption IS NOT NULL OR NOT (NEW.terminal_result ? 'broker_stop')) THEN
    RAISE EXCEPTION 'vm_dispatch_contradiction' USING ERRCODE='HQ409'; END IF;
  IF NEW.terminal_result ? 'broker_stop' AND h.native_run_id IS NOT NULL THEN
    INSERT INTO harniqo.attempt_model_usage(usage_id,organization_id,project_id,principal_id,run_id,attempt_id,native_run_id,precision,source)
      VALUES(gen_random_uuid(),h.organization_id,h.project_id,h.principal_id,h.run_id,h.attempt_id,h.native_run_id,'unknown','unavailable');
    UPDATE harniqo.hermes_attempts SET native_event_state=CASE WHEN native_source_seq>0 THEN 'truncated' ELSE 'unavailable' END
      WHERE attempt_id=h.attempt_id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.interrupted_vm_usage() FROM PUBLIC;
CREATE TRIGGER interrupted_vm_usage AFTER UPDATE OF terminal_result ON harniqo.runner_assignments
  FOR EACH ROW WHEN (OLD.terminal_result IS NULL AND NEW.terminal_result IS NOT NULL AND NEW.vm_stop IS NOT NULL)
  EXECUTE FUNCTION harniqo.interrupted_vm_usage();

-- Surface an unconfirmed start without inventing an ID for usage.
CREATE OR REPLACE FUNCTION harniqo.terminal_activity_state(p_run uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
  SELECT CASE WHEN h.native_event_state IN ('closed','truncated','limited') THEN h.native_event_state
              ELSE 'unavailable' END
  FROM harniqo.hermes_attempts h JOIN harniqo.runs r
    ON (r.organization_id,r.project_id,r.principal_id,r.id) =
       (h.organization_id,h.project_id,h.principal_id,h.run_id)
  JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id) =
    (r.organization_id,r.project_id,r.principal_id)
  WHERE r.id=p_run AND r.ended_at IS NOT NULL AND m.can_read AND (h.native_run_id IS NOT NULL OR EXISTS(
      SELECT FROM harniqo.runner_assignments a WHERE a.attempt_id=h.attempt_id AND a.vm_interruption='{"unconfirmed":true}'::jsonb))
    AND r.organization_id=nullif(current_setting('app.organization_id', true),'')::uuid
    AND r.principal_id=nullif(current_setting('app.principal_id', true),'')::uuid
$function$;
