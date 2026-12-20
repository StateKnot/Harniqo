-- The responder can be a project approver without access to the writer's session.
ALTER TABLE harniqo.project_memberships
  ADD COLUMN can_approve boolean NOT NULL DEFAULT false,
  ADD COLUMN approval_grant uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD CHECK (NOT can_approve OR can_read);
CREATE FUNCTION harniqo.rotate_approval_grant() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT NEW.can_read THEN NEW.can_approve:=false; END IF;
  NEW.approval_grant:=gen_random_uuid();
  RETURN NEW;
END $$;
CREATE TRIGGER rotate_approval_grant BEFORE UPDATE OF can_read,can_approve,can_manage_deployments
  ON harniqo.project_memberships FOR EACH ROW EXECUTE FUNCTION harniqo.rotate_approval_grant();

CREATE TABLE harniqo.output_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  run_id uuid NOT NULL REFERENCES harniqo.runs(id), attempt_id uuid NOT NULL,
  runtime_instance_id uuid NOT NULL, instance_generation bigint NOT NULL,
  platform_epoch uuid NOT NULL, lease_generation bigint NOT NULL, native_run_id text NOT NULL,
  prompt_id text NOT NULL CHECK(prompt_id ~ '^[0-9a-f]{32}$'), generation bigint NOT NULL CHECK(generation>0),
  parameters_sha256 text NOT NULL CHECK(parameters_sha256 ~ '^[0-9a-f]{64}$'),
  summary text NOT NULL CHECK(length(summary) BETWEEN 1 AND 2048),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','allowed','denied','superseded','expired')),
  actor uuid, grant_id uuid, decided_at timestamptz, command_id uuid, request_key text, response jsonb,
  claimed_at timestamptz, received_at timestamptz,
  UNIQUE(attempt_id,prompt_id), UNIQUE(organization_id,actor,request_key)
);
CREATE INDEX output_approvals_inbox ON harniqo.output_approvals(organization_id,project_id,state,id);
CREATE UNIQUE INDEX one_output_request ON harniqo.output_approvals(run_id)
  WHERE state IN ('pending','allowed','denied') AND claimed_at IS NULL;

-- No application role can rewrite an audited decision, even after its grant is revoked.
CREATE TABLE harniqo.output_approval_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  approval_id uuid NOT NULL REFERENCES harniqo.output_approvals(id),
  action text NOT NULL, actor uuid, command_id uuid
);
CREATE FUNCTION harniqo.audit_output_approval() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO harniqo.output_approval_audit(approval_id,action,actor,command_id)
    VALUES(NEW.id,CASE WHEN NEW.received_at IS NOT NULL THEN 'received'
      WHEN NEW.claimed_at IS NOT NULL THEN 'dispatched' ELSE NEW.state END,NEW.actor,NEW.command_id);
  RETURN NEW;
END $$;
CREATE TRIGGER audit_output_approval AFTER INSERT OR UPDATE ON harniqo.output_approvals
  FOR EACH ROW EXECUTE FUNCTION harniqo.audit_output_approval();

CREATE FUNCTION harniqo.invalidate_output_approvals() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE harniqo.output_approvals SET state='superseded' WHERE run_id=NEW.id
    AND claimed_at IS NULL AND state IN ('pending','allowed','denied');
  RETURN NEW;
END $$;
CREATE TRIGGER invalidate_output_approvals AFTER UPDATE OF state,active_attempt_id ON harniqo.runs
  FOR EACH ROW WHEN (OLD.state='waiting_approval' AND
    (NEW.state<>'waiting_approval' OR NEW.active_attempt_id IS DISTINCT FROM OLD.active_attempt_id))
  EXECUTE FUNCTION harniqo.invalidate_output_approvals();

CREATE FUNCTION harniqo.output_request(a harniqo.output_approvals) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('id',a.id,'scope',jsonb_build_object('organization_id',a.organization_id,'project_id',a.project_id),
   'run_id',a.run_id,'attempt_id',a.attempt_id,'runtime_instance_id',a.runtime_instance_id,
   'binding',jsonb_build_object('platform_epoch',a.platform_epoch,'lease_generation',a.lease_generation),
   'revision',1,'expires_at',to_char(a.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'tool_call_id',a.prompt_id,'tool_name','harniqo_write_output','action_summary',a.summary,
   'parameters_sha256',a.parameters_sha256,'state',CASE WHEN a.state='pending' AND a.expires_at<=statement_timestamp()
     THEN 'expired' ELSE a.state END)
$$;
CREATE FUNCTION harniqo.pending_outputs(rid uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(jsonb_agg(harniqo.output_request(a)),'[]'::jsonb) FROM harniqo.output_approvals a
 WHERE a.organization_id=current_setting('app.organization_id')::uuid AND a.principal_id=current_setting('app.principal_id')::uuid
   AND a.run_id=rid AND a.state='pending' AND a.expires_at>statement_timestamp()
   AND EXISTS(SELECT FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=
     (a.organization_id,a.project_id,a.principal_id) AND m.can_read)
$$;
CREATE FUNCTION harniqo.output_inbox(pos uuid, n integer) RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('request',harniqo.output_request(a),
   'decided_by',a.actor,'decided_at',to_char(a.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'decision',a.response->>'decision','delivery',CASE WHEN a.received_at IS NOT NULL THEN 'received'
     WHEN a.claimed_at IS NOT NULL THEN 'unconfirmed' WHEN a.state IN ('expired','superseded')
     OR a.expires_at<=statement_timestamp() THEN 'invalidated' WHEN a.actor IS NOT NULL THEN 'accepted' ELSE 'waiting' END))
 FROM harniqo.output_approvals a JOIN harniqo.project_memberships m USING (organization_id,project_id)
 WHERE m.organization_id=current_setting('app.organization_id')::uuid AND m.principal_id=current_setting('app.principal_id')::uuid
   AND m.can_read AND (m.can_approve OR m.can_manage_deployments) AND (pos IS NULL OR a.id>pos)
   AND a.expires_at>statement_timestamp()-interval '5 minutes'
 ORDER BY a.id LIMIT least(101,greatest(1,n))
$$;

CREATE FUNCTION harniqo.output_current(a harniqo.output_approvals) RETURNS boolean LANGUAGE sql VOLATILE
SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT FROM harniqo.hermes_attempts h JOIN harniqo.runs r ON r.id=h.run_id
   JOIN harniqo.hermes_execution_bindings b ON b.runtime_instance_id=h.runtime_instance_id
   JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(r.organization_id,r.project_id,r.principal_id)
   WHERE (r.organization_id,r.project_id,r.principal_id,r.id,r.active_attempt_id,r.state)=
     (a.organization_id,a.project_id,a.principal_id,a.run_id,a.attempt_id,'waiting_approval')
     AND (h.attempt_id,h.runtime_instance_id,h.instance_generation,h.native_run_id,h.platform_epoch,h.lease_generation)=
       (a.attempt_id,a.runtime_instance_id,a.instance_generation,a.native_run_id,a.platform_epoch,a.lease_generation)
     AND h.released_at IS NULL AND m.can_submit AND b.enabled
     AND (b.organization_id,b.project_id,b.principal_id,b.workspace_id,b.execution_target_id,b.deployment_revision_id,
       b.harness_release_id,b.instance_generation,b.platform_epoch)=(h.organization_id,h.project_id,h.principal_id,
       h.workspace_id,h.execution_target_id,h.deployment_revision_id,h.harness_release_id,h.instance_generation,h.platform_epoch)
     AND (CASE WHEN r.runner_route_id IS NULL THEN b.ready_until>clock_timestamp() ELSE harniqo.runner_execution_allowed(r) END))
$$;

CREATE FUNCTION harniqo.decide_output(pid uuid, aid uuid, key text, answer jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; who uuid:=current_setting('app.principal_id')::uuid;
  a harniqo.output_approvals%ROWTYPE; grant_version uuid; rid uuid;
BEGIN
  SELECT approval_grant INTO grant_version FROM harniqo.project_memberships
    WHERE (organization_id,project_id,principal_id)=(org,pid,who) AND can_read AND (can_approve OR can_manage_deployments) FOR SHARE;
  IF NOT FOUND THEN RETURN '"FORBIDDEN"'; END IF;
  SELECT run_id INTO rid FROM harniqo.output_approvals WHERE id=aid AND organization_id=org AND project_id=pid;
  IF NOT FOUND THEN RETURN '"NOT_FOUND"'; END IF;
  PERFORM 1 FROM harniqo.runs WHERE id=rid FOR UPDATE;
  SELECT * INTO STRICT a FROM harniqo.output_approvals WHERE id=aid FOR UPDATE;
  IF a.actor=who AND a.request_key=key AND a.response=answer THEN
    NULL; -- exact replay returns the original receipt, never queues another delivery
  ELSIF EXISTS(SELECT FROM harniqo.output_approvals WHERE organization_id=org AND actor=who AND request_key=key) THEN
    RETURN '"IDEMPOTENCY_CONFLICT"';
  ELSIF a.state<>'pending' OR a.expires_at<=clock_timestamp() OR NOT harniqo.output_current(a)
    OR answer->>'decision' IS NULL OR answer->>'decision' NOT IN ('allow','deny') OR answer IS DISTINCT FROM
      jsonb_build_object('attempt_id',a.attempt_id,'expected_request_revision',1,'parameters_sha256',a.parameters_sha256,
        'binding',jsonb_build_object('platform_epoch',a.platform_epoch,'lease_generation',a.lease_generation),
        'decision',answer->>'decision') THEN
    INSERT INTO harniqo.output_approval_audit(approval_id,action,actor) VALUES(aid,'rejected',who);
    RETURN '"INTERACTION_EXPIRED"';
  ELSE
    UPDATE harniqo.output_approvals SET state=CASE WHEN answer->>'decision'='allow' THEN 'allowed' ELSE 'denied' END,
      actor=who,grant_id=grant_version,command_id=gen_random_uuid(),request_key=key,response=answer,decided_at=clock_timestamp()
      WHERE id=aid RETURNING * INTO STRICT a;
  END IF;
  RETURN jsonb_build_object('interaction_id',a.id,'run_id',a.run_id,'command_id',a.command_id,'decision_status','accepted',
    'accepted_at',to_char(a.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
EXCEPTION WHEN unique_violation THEN RETURN '"IDEMPOTENCY_CONFLICT"';
END $$;

-- A dispatch is claimed once. An uncertain reply never reopens an allow.
CREATE FUNCTION harniqo.sync_output(rid uuid, attempt uuid, native_id text, prompt jsonb, ack uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE r harniqo.runs%ROWTYPE; h harniqo.hermes_attempts%ROWTYPE; a harniqo.output_approvals%ROWTYPE;
BEGIN
  SELECT * INTO STRICT r FROM harniqo.runs WHERE id=rid FOR UPDATE;
  IF ack IS NOT NULL THEN
    UPDATE harniqo.output_approvals SET received_at=clock_timestamp()
      WHERE run_id=rid AND attempt_id=attempt AND native_run_id=native_id AND command_id=ack
        AND claimed_at IS NOT NULL AND received_at IS NULL;
    RETURN NULL;
  END IF;
  IF r.active_attempt_id IS DISTINCT FROM attempt OR r.state NOT IN ('running','waiting_approval') THEN RETURN NULL; END IF;
  SELECT * INTO h FROM harniqo.hermes_attempts WHERE attempt_id=attempt AND run_id=rid
    AND native_run_id=native_id AND released_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF prompt IS NULL THEN
    IF r.state='waiting_approval' THEN PERFORM harniqo.runner_status(rid,'running'); END IF;
    RETURN NULL;
  END IF;
  IF prompt->>'attemptId' IS DISTINCT FROM attempt::text THEN RETURN NULL; END IF;
  SELECT * INTO a FROM harniqo.output_approvals WHERE attempt_id=attempt AND prompt_id=prompt->>'promptId' FOR UPDATE;
  IF NOT FOUND THEN
    UPDATE harniqo.output_approvals SET state='superseded' WHERE run_id=rid
      AND claimed_at IS NULL AND state IN ('pending','allowed','denied');
    INSERT INTO harniqo.output_approvals(organization_id,project_id,principal_id,run_id,attempt_id,
      runtime_instance_id,instance_generation,platform_epoch,lease_generation,native_run_id,prompt_id,generation,
      parameters_sha256,summary,expires_at)
    VALUES(r.organization_id,r.project_id,r.principal_id,rid,attempt,h.runtime_instance_id,h.instance_generation,
      h.platform_epoch,h.lease_generation,native_id,prompt->>'promptId',(prompt->>'generation')::bigint,
      prompt->>'parametersSha256',format('发布或替换文件 %s · %s · %s 字节 · SHA-256 %s',
        prompt->'filename',prompt->>'mediaType',prompt->>'byteSize',prompt->>'contentSha256'),clock_timestamp()+interval '40 seconds');
    IF r.state='running' THEN PERFORM harniqo.runner_status(rid,'waiting_approval'); END IF;
    RETURN NULL;
  END IF;
  IF a.claimed_at IS NOT NULL OR a.state IN ('superseded','expired') THEN RETURN NULL; END IF;
  IF a.parameters_sha256 IS DISTINCT FROM prompt->>'parametersSha256'
    OR a.generation IS DISTINCT FROM (prompt->>'generation')::bigint OR NOT harniqo.output_current(a)
    OR a.expires_at<=clock_timestamp() THEN
    UPDATE harniqo.output_approvals SET state=CASE WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE 'superseded' END WHERE id=a.id;
    RETURN NULL;
  END IF;
  IF a.state='pending' THEN RETURN NULL; END IF;
  PERFORM 1 FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id,approval_grant)=
    (a.organization_id,a.project_id,a.actor,a.grant_id) AND can_read AND (can_manage_deployments OR can_approve) FOR SHARE;
  IF NOT FOUND OR a.expires_at<=clock_timestamp() THEN
    UPDATE harniqo.output_approvals SET state='superseded' WHERE id=a.id;
    RETURN NULL;
  END IF;
  UPDATE harniqo.output_approvals SET claimed_at=clock_timestamp() WHERE id=a.id;
  PERFORM harniqo.runner_status(rid,'running');
  RETURN jsonb_build_object('commandId',a.command_id,'decision',a.response->>'decision',
    'expiresAtMs',floor(extract(epoch FROM a.expires_at)*1000)::bigint);
END $$;

CREATE FUNCTION harniqo.worker_output(rid uuid, attempt uuid, native_id text, prompt jsonb, ack uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.runs WHERE id=rid AND runner_route_id IS NULL
    AND organization_id=current_setting('app.organization_id')::uuid AND project_id=current_setting('app.project_id')::uuid
    AND principal_id=current_setting('app.principal_id')::uuid) THEN RETURN NULL; END IF;
  RETURN harniqo.sync_output(rid,attempt,native_id,prompt,ack);
END $$;
REVOKE ALL ON harniqo.output_approvals,harniqo.output_approval_audit FROM PUBLIC,harniqo_control,harniqo_worker;
REVOKE ALL ON FUNCTION harniqo.rotate_approval_grant(),harniqo.audit_output_approval(),harniqo.invalidate_output_approvals(),
 harniqo.output_request(harniqo.output_approvals),harniqo.output_current(harniqo.output_approvals),
 harniqo.sync_output(uuid,uuid,text,jsonb,uuid),harniqo.worker_output(uuid,uuid,text,jsonb,uuid),
 harniqo.pending_outputs(uuid),harniqo.output_inbox(uuid,integer),harniqo.decide_output(uuid,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.worker_output(uuid,uuid,text,jsonb,uuid) TO harniqo_worker;
GRANT EXECUTE ON FUNCTION harniqo.pending_outputs(uuid),harniqo.output_inbox(uuid,integer),
  harniqo.decide_output(uuid,uuid,text,jsonb) TO harniqo_control;
