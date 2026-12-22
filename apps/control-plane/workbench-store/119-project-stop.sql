-- Commands are keyed to the original run principal. The actor, reason and
-- client retry key stay in this private ledger, never in the shared timeline.
CREATE TABLE harniqo.project_stop_audit (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, actor uuid NOT NULL,
  request_key text NOT NULL CHECK(request_key ~ '^[A-Za-z0-9._:-]{16,128}$'),
  submitter uuid NOT NULL, run_id uuid NOT NULL, command_id uuid UNIQUE NOT NULL REFERENCES harniqo.commands(id),
  expected_revision bigint NOT NULL, reason text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,project_id,actor,request_key),
  FOREIGN KEY(organization_id,project_id,submitter,run_id) REFERENCES harniqo.runs(organization_id,project_id,principal_id,id)
);
CREATE TRIGGER immutable_project_stop BEFORE UPDATE OR DELETE ON harniqo.project_stop_audit
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
REVOKE ALL ON harniqo.project_stop_audit FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;

CREATE FUNCTION harniqo.stop_project_run(pid uuid,rid uuid,client_key text,expected bigint,why text,digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid;
  who uuid:=current_setting('app.principal_id')::uuid;
  r harniqo.runs%ROWTYPE; previous harniqo.commands%ROWTYPE; cmd uuid; terminal boolean;
BEGIN
  IF why IS NULL OR length(btrim(why))=0 OR length(why)>240 OR why ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'invalid stop reason' USING ERRCODE='HQ400';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(org::text||pid::text||who::text||client_key,119));
  PERFORM FROM harniqo.project_memberships m
    WHERE (m.organization_id,m.project_id,m.principal_id)=(org,pid,who)
      AND m.can_read AND m.can_submit AND m.can_manage_deployments AND m.can_approve
      AND harniqo.shared_reader(org,pid) FOR SHARE OF m;
  IF NOT FOUND THEN RAISE EXCEPTION 'forbidden' USING ERRCODE='HQ403'; END IF;

  SELECT c.* INTO previous FROM harniqo.project_stop_audit a JOIN harniqo.commands c ON c.id=a.command_id
    WHERE (a.organization_id,a.project_id,a.actor,a.request_key)=(org,pid,who,client_key);
  IF FOUND AND (previous.canonical_request_sha256<>digest OR previous.resource_id<>rid) THEN
    RAISE EXCEPTION 'idempotency conflict' USING ERRCODE='HQ109';
  END IF;
  SELECT * INTO r FROM harniqo.runs WHERE (organization_id,project_id,id)=(org,pid,rid) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing run' USING ERRCODE='HQ404'; END IF;
  IF r.principal_id=who THEN RAISE EXCEPTION 'use personal stop' USING ERRCODE='HQ403'; END IF;
  cmd:=previous.id;
  IF cmd IS NULL THEN
    terminal:=r.state IN ('succeeded','failed','cancelled');
    IF NOT terminal AND r.revision IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'revision conflict' USING ERRCODE='HQ062';
    END IF;
    cmd:=gen_random_uuid();
    INSERT INTO harniqo.commands(organization_id,project_id,principal_id,id,operation,idempotency_key,
      canonical_request_sha256,state,resource_id,created_at)
      VALUES(org,pid,r.principal_id,cmd,'request_stop',gen_random_uuid()::text,digest,
        CASE WHEN terminal THEN 'applied' ELSE 'accepted' END,rid,statement_timestamp());
    INSERT INTO harniqo.project_stop_audit(organization_id,project_id,actor,request_key,submitter,run_id,command_id,expected_revision,reason)
      VALUES(org,pid,who,client_key,r.principal_id,rid,cmd,expected,why);
    IF NOT terminal AND r.state NOT IN ('stopping','reconciling') THEN
      UPDATE harniqo.runs SET state='stopping',revision=revision+1,last_seq=last_seq+1 WHERE id=rid;
      INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
        VALUES(org,pid,r.principal_id,gen_random_uuid(),rid,r.last_seq+1,statement_timestamp(),
          jsonb_build_object('type','run.status_changed','payload',jsonb_build_object(
            'previous_state',r.state,'state','stopping','run_revision',r.revision+1,'reason','administrator_requested')));
      r.state:='stopping';
    END IF;
  END IF;
  RETURN jsonb_build_object('run_id',rid,'command_id',cmd,'state',r.state,'stop_confirmed',r.state='cancelled');
END $$;
REVOKE ALL ON FUNCTION harniqo.stop_project_run(uuid,uuid,text,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.stop_project_run(uuid,uuid,text,bigint,text,text) TO harniqo_control;
