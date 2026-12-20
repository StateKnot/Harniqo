-- The native /runs interface exposes one question at a time. Its answer
-- resumes this Attempt only, never a new command submitted to the Session.
CREATE TABLE harniqo.input_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), question_id uuid NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  run_id uuid NOT NULL REFERENCES harniqo.runs(id), attempt_id uuid NOT NULL REFERENCES harniqo.hermes_attempts(attempt_id),
  runtime_instance_id uuid NOT NULL, instance_generation bigint NOT NULL, native_run_id text NOT NULL,
  platform_epoch uuid NOT NULL, lease_generation bigint NOT NULL, prompt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','answered','expired','superseded')),
  actor uuid, grant_id uuid, request_key text, command_id uuid, response jsonb,
  answered_at timestamptz, claimed_at timestamptz, received_at timestamptz,
  UNIQUE(organization_id,actor,request_key)
);
CREATE UNIQUE INDEX input_prompt_identity ON harniqo.input_requests(attempt_id,(prompt->>'promptId'));
CREATE UNIQUE INDEX one_input_request ON harniqo.input_requests(run_id)
 WHERE claimed_at IS NULL AND state IN ('pending','answered');
CREATE INDEX input_by_project ON harniqo.input_requests(organization_id,project_id,expires_at);
CREATE TABLE harniqo.input_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_id uuid NOT NULL REFERENCES harniqo.input_requests(id), action text NOT NULL,
  actor uuid, command_id uuid, takeover_reason text
);
REVOKE ALL ON harniqo.input_requests,harniqo.input_audit FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;
CREATE TRIGGER rotate_submission_grant BEFORE UPDATE OF can_submit ON harniqo.project_memberships
  FOR EACH ROW WHEN (OLD.can_submit IS DISTINCT FROM NEW.can_submit) EXECUTE FUNCTION harniqo.rotate_approval_grant();

CREATE FUNCTION harniqo.audit_input() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO harniqo.input_audit(request_id,action,actor,command_id,takeover_reason)
    VALUES(NEW.id,CASE WHEN NEW.received_at IS NOT NULL THEN 'received' WHEN NEW.claimed_at IS NOT NULL THEN 'dispatched'
      ELSE NEW.state END,NEW.actor,NEW.command_id,NEW.response->>'takeover_reason');
  RETURN NEW;
END $$;
CREATE TRIGGER audit_input AFTER INSERT OR UPDATE ON harniqo.input_requests FOR EACH ROW EXECUTE FUNCTION harniqo.audit_input();

CREATE FUNCTION harniqo.invalidate_inputs() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE harniqo.input_requests SET state='superseded' WHERE run_id=NEW.id
    AND claimed_at IS NULL AND state IN ('pending','answered');
  RETURN NEW;
END $$;
CREATE TRIGGER invalidate_inputs AFTER UPDATE OF state,active_attempt_id ON harniqo.runs
 FOR EACH ROW WHEN (OLD.state='waiting_input' AND
   (NEW.state<>'waiting_input' OR NEW.active_attempt_id IS DISTINCT FROM OLD.active_attempt_id))
 EXECUTE FUNCTION harniqo.invalidate_inputs();

CREATE FUNCTION harniqo.input_view(q harniqo.input_requests) RETURNS jsonb LANGUAGE sql STABLE
SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('id',q.id,'scope',jsonb_build_object('organization_id',q.organization_id,'project_id',q.project_id),
   'run_id',q.run_id,'attempt_id',q.attempt_id,'runtime_instance_id',q.runtime_instance_id,
   'binding',jsonb_build_object('platform_epoch',q.platform_epoch,'lease_generation',q.lease_generation),
   'revision',1,'expires_at',to_char(q.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'state',CASE WHEN q.state='pending' AND q.expires_at<=statement_timestamp() THEN 'expired' ELSE q.state END,
   'questions',jsonb_build_array(jsonb_build_object('id',q.question_id,'prompt',q.prompt->>'question') ||
     CASE WHEN q.prompt->'choices'='[]'::jsonb THEN '{"kind":"text"}'::jsonb
       ELSE jsonb_build_object('kind','select','choices',q.prompt->'choices') ||
         CASE WHEN q.prompt->'multiple'='true'::jsonb THEN '{"multiple":true}'::jsonb ELSE '{}'::jsonb END END))
$$;
CREATE FUNCTION harniqo.pending_inputs(rid uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(harniqo.input_view(q)),'[]'::jsonb) FROM harniqo.input_requests q
 JOIN harniqo.project_memberships m USING (organization_id,project_id,principal_id)
 WHERE q.run_id=rid AND q.state='pending' AND q.expires_at>statement_timestamp() AND m.can_read
   AND q.organization_id=current_setting('app.organization_id')::uuid AND q.principal_id=current_setting('app.principal_id')::uuid
$$;
CREATE FUNCTION harniqo.input_inbox(pos uuid,n integer) RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('request',harniqo.input_view(q),'takeover',q.principal_id<>m.principal_id,
   'responded_by',q.actor,'responded_at',to_char(q.answered_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'delivery',CASE WHEN q.received_at IS NOT NULL THEN 'received' WHEN q.claimed_at IS NOT NULL THEN 'unconfirmed'
    WHEN q.state IN ('expired','superseded') OR q.expires_at<=statement_timestamp() THEN 'invalidated'
    WHEN q.actor IS NOT NULL THEN 'accepted' ELSE 'waiting' END))
 FROM harniqo.input_requests q JOIN harniqo.project_memberships m USING (organization_id,project_id)
 WHERE m.organization_id=current_setting('app.organization_id')::uuid AND m.principal_id=current_setting('app.principal_id')::uuid
   AND m.can_read AND (CASE WHEN q.principal_id=m.principal_id THEN m.can_submit ELSE m.can_manage_deployments END)
   AND (pos IS NULL OR q.id>pos) AND q.expires_at>statement_timestamp()-interval '5 minutes'
 ORDER BY q.id LIMIT least(51,greatest(1,n))
$$;

CREATE FUNCTION harniqo.input_current(q harniqo.input_requests) RETURNS boolean LANGUAGE sql VOLATILE
SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT FROM harniqo.hermes_attempts h JOIN harniqo.runs r ON r.id=h.run_id
   JOIN harniqo.hermes_execution_bindings b ON b.runtime_instance_id=h.runtime_instance_id
   JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(r.organization_id,r.project_id,r.principal_id)
   WHERE (r.organization_id,r.project_id,r.principal_id,r.id,r.active_attempt_id,r.state)=
     (q.organization_id,q.project_id,q.principal_id,q.run_id,q.attempt_id,'waiting_input')
     AND (h.attempt_id,h.runtime_instance_id,h.instance_generation,h.native_run_id,h.platform_epoch,h.lease_generation)=
       (q.attempt_id,q.runtime_instance_id,q.instance_generation,q.native_run_id,q.platform_epoch,q.lease_generation)
     AND h.released_at IS NULL AND m.can_submit AND b.enabled
     AND (b.organization_id,b.project_id,b.principal_id,b.workspace_id,b.execution_target_id,b.deployment_revision_id,
       b.harness_release_id,b.instance_generation,b.platform_epoch)=(h.organization_id,h.project_id,h.principal_id,
       h.workspace_id,h.execution_target_id,h.deployment_revision_id,h.harness_release_id,h.instance_generation,h.platform_epoch)
     AND (CASE WHEN r.runner_route_id IS NULL THEN b.ready_until>clock_timestamp() ELSE harniqo.runner_execution_allowed(r) END))
$$;

CREATE FUNCTION harniqo.answer_input(pid uuid,qid uuid,key text,answer jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; who uuid:=current_setting('app.principal_id')::uuid;
  q harniqo.input_requests%ROWTYPE; m harniqo.project_memberships%ROWTYPE; val jsonb; choices jsonb;
BEGIN
  SELECT * INTO m FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,pid,who)
    AND can_read AND (can_submit OR can_manage_deployments) FOR SHARE;
  IF NOT FOUND THEN RETURN '"FORBIDDEN"'; END IF;
  SELECT * INTO q FROM harniqo.input_requests WHERE id=qid AND organization_id=org AND project_id=pid
    AND (CASE WHEN principal_id=who THEN m.can_submit ELSE m.can_manage_deployments END);
  IF NOT FOUND THEN RETURN '"NOT_FOUND"'; END IF;
  PERFORM 1 FROM harniqo.runs WHERE id=q.run_id FOR UPDATE;
  SELECT * INTO STRICT q FROM harniqo.input_requests WHERE id=qid FOR UPDATE;
  val:=answer#>'{answers,0,value}';
  choices:=q.prompt->'choices';
  IF q.actor=who AND q.request_key=key AND q.response=answer THEN
    NULL;
  ELSIF EXISTS(SELECT FROM harniqo.input_requests WHERE organization_id=org AND actor=who AND request_key=key) THEN
    RETURN '"IDEMPOTENCY_CONFLICT"';
  ELSIF q.state<>'pending' OR q.expires_at<=clock_timestamp() OR NOT harniqo.input_current(q)
    OR answer->>'attempt_id' IS DISTINCT FROM q.attempt_id::text OR answer->'binding' IS DISTINCT FROM
      jsonb_build_object('platform_epoch',q.platform_epoch,'lease_generation',q.lease_generation)
    OR answer->'expected_request_revision' IS DISTINCT FROM '1'::jsonb
    OR answer#>>'{answers,0,question_id}' IS DISTINCT FROM q.question_id::text THEN
    INSERT INTO harniqo.input_audit(request_id,action,actor) VALUES(qid,'rejected',who);
    RETURN '"INTERACTION_EXPIRED"';
  ELSIF jsonb_array_length(answer->'answers')<>1 OR val IS NULL
    OR (who=q.principal_id AND answer?'takeover_reason')
    OR (who<>q.principal_id AND coalesce(answer->>'takeover_reason','') !~ '[^[:space:]]')
    OR (CASE WHEN choices='[]'::jsonb THEN jsonb_typeof(val)<>'string' OR (val#>>'{}') !~ '[^[:space:]]'
      WHEN q.prompt->'multiple'='true'::jsonb THEN CASE WHEN jsonb_typeof(val)<>'array' THEN true ELSE
        jsonb_array_length(val)<1 OR NOT choices @> val OR
        jsonb_array_length(val)<>(SELECT count(DISTINCT v) FROM jsonb_array_elements(val) AS selected(v)) END
      ELSE jsonb_typeof(val)<>'string' OR NOT choices ? (val#>>'{}') END)
    THEN RETURN '"VALIDATION_FAILED"';
  ELSE
    UPDATE harniqo.input_requests SET state='answered',actor=who,grant_id=m.approval_grant,
      command_id=gen_random_uuid(),request_key=key,response=answer,answered_at=clock_timestamp()
      WHERE id=qid RETURNING * INTO STRICT q;
  END IF;
  RETURN jsonb_build_object('interaction_id',q.id,'run_id',q.run_id,'command_id',q.command_id,'decision_status','accepted',
    'accepted_at',to_char(q.answered_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
EXCEPTION WHEN unique_violation THEN RETURN '"IDEMPOTENCY_CONFLICT"';
END $$;

CREATE FUNCTION harniqo.sync_input(rid uuid,attempt uuid,native_id text,observed jsonb,ack uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE r harniqo.runs%ROWTYPE; h harniqo.hermes_attempts%ROWTYPE; q harniqo.input_requests%ROWTYPE;
BEGIN
  SELECT * INTO STRICT r FROM harniqo.runs WHERE id=rid FOR UPDATE;
  IF ack IS NOT NULL THEN
    UPDATE harniqo.input_requests SET received_at=clock_timestamp() WHERE run_id=rid AND attempt_id=attempt
      AND native_run_id=native_id AND command_id=ack AND claimed_at IS NOT NULL AND received_at IS NULL;
    RETURN NULL;
  END IF;
  IF r.active_attempt_id IS DISTINCT FROM attempt OR r.state NOT IN ('running','waiting_input') THEN RETURN NULL; END IF;
  SELECT * INTO h FROM harniqo.hermes_attempts WHERE attempt_id=attempt AND run_id=rid
    AND native_run_id=native_id AND released_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF observed IS NULL THEN
    IF r.state='waiting_input' THEN PERFORM harniqo.runner_status(rid,'running'); END IF;
    RETURN NULL;
  END IF;
  SELECT * INTO q FROM harniqo.input_requests i WHERE i.attempt_id=attempt
    AND i.prompt->>'promptId'=observed->>'promptId' FOR UPDATE;
  IF NOT FOUND THEN
    UPDATE harniqo.input_requests SET state='superseded' WHERE run_id=rid AND claimed_at IS NULL
      AND state IN ('pending','answered');
    INSERT INTO harniqo.input_requests(organization_id,project_id,principal_id,run_id,attempt_id,
      runtime_instance_id,instance_generation,platform_epoch,lease_generation,native_run_id,prompt,expires_at)
    VALUES(r.organization_id,r.project_id,r.principal_id,rid,attempt,h.runtime_instance_id,h.instance_generation,
      h.platform_epoch,h.lease_generation,native_id,observed,clock_timestamp()+interval '55 seconds');
    IF r.state='running' THEN PERFORM harniqo.runner_status(rid,'waiting_input'); END IF;
    RETURN NULL;
  END IF;
  IF q.claimed_at IS NOT NULL OR q.state IN ('superseded','expired') THEN RETURN NULL; END IF;
  IF q.prompt IS DISTINCT FROM observed OR NOT harniqo.input_current(q) OR q.expires_at<=clock_timestamp() THEN
    UPDATE harniqo.input_requests SET state=CASE WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE 'superseded' END WHERE id=q.id;
    RETURN NULL;
  END IF;
  IF q.state='pending' THEN RETURN NULL; END IF;
  PERFORM 1 FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id,approval_grant)=
    (q.organization_id,q.project_id,q.actor,q.grant_id) AND can_read
    AND (CASE WHEN q.actor=q.principal_id THEN can_submit ELSE can_manage_deployments END) FOR SHARE;
  IF NOT FOUND OR q.expires_at<=clock_timestamp() THEN
    UPDATE harniqo.input_requests SET state='superseded' WHERE id=q.id;
    RETURN NULL;
  END IF;
  UPDATE harniqo.input_requests SET claimed_at=clock_timestamp() WHERE id=q.id;
  PERFORM harniqo.runner_status(rid,'running');
  RETURN jsonb_build_object('commandId',q.command_id,'answer',q.response#>'{answers,0,value}',
    'promptId',observed->>'promptId','generation',observed->'generation',
    'expiresAtMs',floor(extract(epoch FROM q.expires_at)*1000)::bigint);
END $$;

CREATE FUNCTION harniqo.worker_question(rid uuid,attempt uuid,native_id text,prompt jsonb,ack uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.runs WHERE id=rid AND runner_route_id IS NULL
    AND organization_id=current_setting('app.organization_id')::uuid AND project_id=current_setting('app.project_id')::uuid
    AND principal_id=current_setting('app.principal_id')::uuid) THEN RETURN NULL; END IF;
  RETURN harniqo.sync_input(rid,attempt,native_id,prompt,ack);
END $$;

CREATE FUNCTION harniqo.runner_question(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,
  native_id text,prompt jsonb,ack uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
DECLARE a harniqo.runner_assignments%ROWTYPE; dispatch jsonb; deadline timestamptz;
BEGIN
  PERFORM harniqo.access_runner_assignment(fp,epoch,build,policy,aid,binding,'input',NULL);
  SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid;
  deadline:=least(a.expires_at,to_timestamp((a.vm_current->>'expires_at')::bigint));
  IF deadline<=clock_timestamp() OR (a.vm_launch IS NOT NULL AND a.vm_current IS NULL)
    OR NOT EXISTS(SELECT FROM harniqo.hermes_attempts h JOIN harniqo.runs r ON r.id=h.run_id
      WHERE h.attempt_id=a.attempt_id AND h.run_id=a.run_id AND h.native_run_id=native_id
        AND r.active_attempt_id=h.attempt_id AND r.state IN ('running','waiting_input') AND h.released_at IS NULL)
    THEN RAISE EXCEPTION 'question_outside_execution' USING ERRCODE='HQ409'; END IF;
  dispatch:=harniqo.sync_input(a.run_id,a.attempt_id,native_id,prompt,ack);
  IF dispatch IS NOT NULL THEN
    dispatch:=dispatch || jsonb_build_object('expiresAtMs',
      least((dispatch->>'expiresAtMs')::bigint,floor(extract(epoch FROM deadline)*1000)::bigint));
  END IF;
  RETURN jsonb_build_object('native_run_id',native_id) || CASE WHEN dispatch IS NULL THEN '{}'::jsonb
    ELSE jsonb_build_object('dispatch',dispatch) END;
END $$;
REVOKE ALL ON FUNCTION harniqo.audit_input(),harniqo.invalidate_inputs(),harniqo.input_view(harniqo.input_requests),
 harniqo.input_current(harniqo.input_requests),harniqo.sync_input(uuid,uuid,text,jsonb,uuid),
 harniqo.worker_question(uuid,uuid,text,jsonb,uuid),harniqo.runner_question(text,uuid,text,text,uuid,jsonb,text,jsonb,uuid),
 harniqo.pending_inputs(uuid),harniqo.input_inbox(uuid,integer),harniqo.answer_input(uuid,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.worker_question(uuid,uuid,text,jsonb,uuid) TO harniqo_worker;
GRANT EXECUTE ON FUNCTION harniqo.runner_question(text,uuid,text,text,uuid,jsonb,text,jsonb,uuid) TO harniqo_runner_api;
GRANT EXECUTE ON FUNCTION harniqo.pending_inputs(uuid),harniqo.input_inbox(uuid,integer),
 harniqo.answer_input(uuid,uuid,text,jsonb) TO harniqo_control;
