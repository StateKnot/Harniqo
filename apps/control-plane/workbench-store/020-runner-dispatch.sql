-- A published personal Session has one immutable transport. Existing Runs keep their original worker.
CREATE TABLE harniqo.runner_routes (
    route_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, project_id uuid NOT NULL,
    session_id uuid NOT NULL UNIQUE REFERENCES harniqo.run_targets(session_id), execution_target_id uuid NOT NULL,
    pool_id uuid NOT NULL, platform_epoch uuid NOT NULL, runtime_instance_id uuid NOT NULL UNIQUE REFERENCES harniqo.hermes_execution_bindings(runtime_instance_id)
);
ALTER TABLE harniqo.runs ADD COLUMN runner_route_id uuid REFERENCES harniqo.runner_routes;
CREATE INDEX runner_queue ON harniqo.runs(runner_route_id,accepted_at,id) WHERE ended_at IS NULL AND runner_route_id IS NOT NULL;
CREATE POLICY separate_runner_transport ON harniqo.runs AS RESTRICTIVE TO harniqo_worker USING (runner_route_id IS NULL);

CREATE TABLE harniqo.runner_offers (
    runner_id uuid PRIMARY KEY REFERENCES harniqo.runner_registrations, build_id text NOT NULL, policy_hash text NOT NULL,
    proofs jsonb NOT NULL, offered_until timestamptz NOT NULL
);
-- A receipt-only lookup fences concurrent long polls carrying the same earlier request.
CREATE TABLE harniqo.runner_closed_claims (
    runner_id uuid NOT NULL REFERENCES harniqo.runner_registrations, request_id uuid NOT NULL,
    PRIMARY KEY (runner_id,request_id)
);
CREATE TABLE harniqo.runner_assignments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), runner_id uuid NOT NULL REFERENCES harniqo.runner_registrations,
    route_id uuid NOT NULL REFERENCES harniqo.runner_routes, request_id uuid NOT NULL, offered_proofs jsonb NOT NULL,
    run_id uuid UNIQUE NOT NULL REFERENCES harniqo.runs(id), attempt_id uuid UNIQUE NOT NULL REFERENCES harniqo.hermes_attempts(attempt_id),
    resource_identity uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), grant_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
    terminal_result jsonb, UNIQUE(runner_id,request_id)
);
CREATE INDEX runner_active_assignments ON harniqo.runner_assignments(runner_id) WHERE terminal_result IS NULL;

CREATE FUNCTION harniqo.configure_runner_route(org uuid,proj uuid,sess uuid,pool uuid,epoch uuid) RETURNS uuid
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets%ROWTYPE; route harniqo.runner_routes%ROWTYPE; runtime uuid;
BEGIN
    SELECT * INTO STRICT t FROM harniqo.run_targets WHERE (organization_id,project_id,session_id)=(org,proj,sess);
    -- Same serialization point as publish, intake and managed preparation.
    PERFORM FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=(org,proj,t.deployment_id) FOR UPDATE;
    SELECT * INTO route FROM harniqo.runner_routes WHERE session_id=sess;
    IF FOUND THEN
        IF (route.pool_id,route.platform_epoch) IS DISTINCT FROM (pool,epoch) THEN RAISE EXCEPTION 'route_conflict' USING ERRCODE='HQ409'; END IF;
        RETURN route.route_id;
    END IF;
    SELECT b.runtime_instance_id INTO runtime FROM harniqo.run_targets t2
      JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,workspace_id,deployment_revision_id,execution_target_id)
      JOIN harniqo.deployment_configuration_state s USING(organization_id,project_id,deployment_id)
      JOIN harniqo.deployment_configuration_revisions v USING(organization_id,project_id,deployment_id,deployment_revision_id,configuration_revision_id)
      JOIN harniqo.deployment_configuration_options o USING(organization_id,project_id,deployment_id,option_id)
      WHERE t2.session_id=sess AND t2.enabled AND b.enabled AND b.platform_epoch=epoch AND o.enabled
        AND s.published_deployment_revision_id=v.deployment_revision_id AND b.expected_configuration_sha256=v.configuration_sha256
        AND t2.execution_target_id=o.execution_target_id AND t2.budget_policy_id=o.budget_policy_id AND b.harness_release_id=o.harness_release_id
        AND NOT EXISTS (SELECT FROM harniqo.deployment_preparations p WHERE p.session_id=sess)
        AND NOT EXISTS (SELECT FROM harniqo.runs r WHERE r.session_id=sess)
      FOR SHARE OF b,o;
    IF runtime IS NULL THEN RAISE EXCEPTION 'fresh_published_dedicated_binding_required' USING ERRCODE='HQ409'; END IF;
    INSERT INTO harniqo.runner_routes(organization_id,project_id,session_id,execution_target_id,pool_id,platform_epoch,runtime_instance_id)
       VALUES(org,proj,sess,t.execution_target_id,pool,epoch,runtime) RETURNING route_id INTO route.route_id;
    UPDATE harniqo.run_targets SET accepts_files=false WHERE session_id=sess;
    RETURN route.route_id;
END $$;

-- The service receives current, attested runtime IDs via authenticated pull. Capacity is per registration.
CREATE FUNCTION harniqo.runner_route_ready(route harniqo.runner_routes) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT FROM harniqo.runner_offers f CROSS JOIN LATERAL harniqo.available_runner_capacity(
    route.organization_id,route.project_id,route.execution_target_id,route.pool_id,route.platform_epoch,f.policy_hash) r
    JOIN harniqo.runner_registrations reg ON reg.runner_id=r.runner_id
    WHERE f.runner_id=r.runner_id AND f.build_id=reg.build_id AND f.offered_until>statement_timestamp()
      AND f.proofs @> jsonb_build_array(jsonb_build_object('runtime_instance_id',route.runtime_instance_id,'configuration_sha256',
        (SELECT expected_configuration_sha256 FROM harniqo.hermes_execution_bindings WHERE runtime_instance_id=route.runtime_instance_id)))
      AND r.capacity>(SELECT count(*) FROM harniqo.runner_assignments a WHERE a.runner_id=r.runner_id AND a.terminal_result IS NULL))
$$;

ALTER FUNCTION harniqo.ready_configuration_targets(uuid,uuid,uuid,uuid,uuid,text,uuid) RENAME TO dedicated_configuration_targets;
CREATE FUNCTION harniqo.ready_configuration_targets(org uuid,proj uuid,dep uuid,drev uuid,crev uuid,digest text,expected_epoch uuid DEFAULT NULL)
RETURNS SETOF harniqo.run_targets LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT t.* FROM harniqo.dedicated_configuration_targets(org,proj,dep,drev,crev,digest,expected_epoch) t
        WHERE NOT EXISTS(SELECT FROM harniqo.runner_routes rr WHERE rr.session_id=t.session_id)
    UNION ALL
    SELECT t.* FROM harniqo.run_targets t JOIN harniqo.runner_routes rr USING(session_id)
        JOIN harniqo.hermes_execution_bindings b ON b.runtime_instance_id=rr.runtime_instance_id
        JOIN harniqo.deployment_configuration_revisions v ON (v.organization_id,v.project_id,v.deployment_id,v.deployment_revision_id,v.configuration_revision_id)=
          (t.organization_id,t.project_id,t.deployment_id,t.deployment_revision_id,t.configuration_revision_id)
        JOIN harniqo.deployment_configuration_options o ON (o.organization_id,o.project_id,o.deployment_id,o.option_id)=(v.organization_id,v.project_id,v.deployment_id,v.option_id)
        WHERE (t.organization_id,t.project_id,t.deployment_id,t.deployment_revision_id,t.configuration_revision_id)=(org,proj,dep,drev,crev)
        AND t.enabled AND b.enabled AND o.enabled AND (expected_epoch IS NULL OR expected_epoch=rr.platform_epoch)
        AND b.platform_epoch=rr.platform_epoch AND b.expected_configuration_sha256=digest AND v.configuration_sha256=digest
        AND harniqo.runner_route_ready(rr)
$$;

ALTER FUNCTION harniqo.hermes_execution_ready(uuid,uuid,uuid,uuid,uuid,uuid,uuid) RENAME TO dedicated_execution_ready;
CREATE FUNCTION harniqo.hermes_execution_ready(org uuid,proj uuid,actor uuid,target uuid,drev uuid,work uuid,epoch uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE entry record;
BEGIN
    IF org IS DISTINCT FROM nullif(current_setting('app.organization_id',true),'')::uuid
      OR actor IS DISTINCT FROM nullif(current_setting('app.principal_id',true),'')::uuid THEN RETURN false; END IF;
    SELECT t.*,r.platform_epoch INTO entry FROM harniqo.run_targets t JOIN harniqo.runner_routes r USING(session_id)
      WHERE (t.organization_id,t.project_id,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id)
        =(org,proj,actor,target,drev,work);
    IF NOT FOUND THEN RETURN harniqo.dedicated_execution_ready(org,proj,actor,target,drev,work,epoch); END IF;
    RETURN EXISTS(SELECT FROM harniqo.deployment_configuration_state s
      JOIN harniqo.deployment_configuration_revisions v ON v.deployment_revision_id=s.published_deployment_revision_id
      CROSS JOIN LATERAL harniqo.ready_configuration_targets(org,proj,entry.deployment_id,drev,entry.configuration_revision_id,v.configuration_sha256,epoch) t
      JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(t.organization_id,t.project_id,t.principal_id)
      WHERE (s.organization_id,s.project_id,s.deployment_id)=(org,proj,entry.deployment_id)
        AND v.deployment_revision_id=drev AND t.session_id=entry.session_id AND m.can_read AND m.can_submit);
END $$;

CREATE FUNCTION harniqo.pin_runner_transport() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE route harniqo.runner_routes%ROWTYPE;
BEGIN
    SELECT * INTO route FROM harniqo.runner_routes WHERE session_id=NEW.session_id;
    NEW.runner_route_id:=route.route_id;
    IF route.route_id IS NOT NULL AND (route.platform_epoch IS DISTINCT FROM nullif(current_setting('app.platform_epoch',true),'')::uuid
      OR EXISTS(SELECT FROM harniqo.input_snapshot_files f WHERE f.snapshot_id=NEW.input_snapshot_id)) THEN
        RAISE EXCEPTION 'runner_route_unavailable' USING ERRCODE='HQ017';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER runner_transport BEFORE INSERT ON harniqo.runs FOR EACH ROW EXECUTE FUNCTION harniqo.pin_runner_transport();

ALTER FUNCTION harniqo.reserve_workbench_run(uuid,uuid) RENAME TO reserve_workbench_budget;
CREATE FUNCTION harniqo.reserve_workbench_run(p_run uuid,p_command uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result text;
BEGIN
    result:=harniqo.reserve_workbench_budget(p_run,p_command);
    IF result='reserved' AND EXISTS(SELECT FROM harniqo.runs WHERE id=p_run AND runner_route_id IS NOT NULL) THEN RETURN 'reserved_runner'; END IF;
    RETURN result;
END $$;

CREATE FUNCTION harniqo.runner_status(rid uuid,new_state text, terminal_text text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior text; r harniqo.runs%ROWTYPE;
BEGIN
    SELECT state INTO STRICT prior FROM harniqo.runs WHERE id=rid FOR UPDATE;
    UPDATE harniqo.runs SET state=new_state, revision=revision+1,last_seq=last_seq+1,
      ended_at=CASE WHEN terminal_text IS NOT NULL THEN clock_timestamp() END,output_text=terminal_text,
      active_attempt_id=CASE WHEN terminal_text IS NULL THEN active_attempt_id END
      WHERE id=rid RETURNING * INTO STRICT r;
    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
      VALUES(r.organization_id,r.project_id,r.principal_id,gen_random_uuid(),r.id,r.last_seq,clock_timestamp(),jsonb_build_object(
        'type','run.status_changed','payload',jsonb_build_object('previous_state',prior,'state',new_state,'run_revision',r.revision)));
    IF terminal_text IS NOT NULL THEN
        UPDATE harniqo.workbench_budget_reservations SET finalized_at=clock_timestamp() WHERE run_id=rid AND finalized_at IS NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'missing_run_reservation'; END IF;
        UPDATE harniqo.commands SET state='applied' WHERE resource_id=rid AND operation IN ('submit_run','request_stop') AND state='accepted';
        UPDATE harniqo.hermes_attempts SET released_at=clock_timestamp() WHERE run_id=rid AND released_at IS NULL;
    END IF;
END $$;

CREATE FUNCTION harniqo.runner_execution_allowed(r harniqo.runs) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT FROM harniqo.runner_routes route
    JOIN harniqo.run_targets t USING(session_id)
    JOIN harniqo.hermes_execution_bindings b ON b.runtime_instance_id=route.runtime_instance_id
    JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(r.organization_id,r.project_id,r.principal_id)
    JOIN harniqo.deployment_configuration_revisions v ON v.deployment_revision_id=r.deployment_revision_id
    JOIN harniqo.deployment_configuration_options o ON (o.organization_id,o.project_id,o.deployment_id,o.option_id)=(v.organization_id,v.project_id,v.deployment_id,v.option_id)
    JOIN harniqo.workbench_project_budgets p ON (p.organization_id,p.project_id,p.budget_policy_id)=(r.organization_id,r.project_id,r.budget_policy_id)
    WHERE route.route_id=r.runner_route_id AND m.can_submit AND (t.enabled OR t.superseded) AND b.enabled AND o.enabled
      AND b.platform_epoch=route.platform_epoch AND b.expected_configuration_sha256=r.configuration_sha256
      AND EXISTS(SELECT FROM harniqo.workbench_budget_reservations WHERE run_id=r.id AND finalized_at IS NULL))
$$;

CREATE FUNCTION harniqo.runner_assignment_view(a harniqo.runner_assignments) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 WITH projection AS (SELECT r.*, h.lease_generation,h.platform_epoch,h.runtime_instance_id,c.snapshot,
      jsonb_build_object('organization_id',r.organization_id,'project_id',r.project_id) AS scope,
      jsonb_build_object('kind','agent_attempt','run_id',r.id,'attempt_id',a.attempt_id) AS owner,
      jsonb_build_object('platform_epoch',h.platform_epoch,'lease_generation',h.lease_generation) AS binding
   FROM harniqo.runs r JOIN harniqo.hermes_attempts h ON h.attempt_id=a.attempt_id
   JOIN harniqo.deployment_configuration_revisions c USING(configuration_revision_id) WHERE r.id=a.run_id)
 SELECT jsonb_build_object('id',a.id,'scope',scope,'owner',owner,'workspace_id',workspace_id,'runtime_instance_id',runtime_instance_id,
    'resource_identity',a.resource_identity,'configuration_revision_id',configuration_revision_id,'configuration_sha256',configuration_sha256,
    'input_snapshot_id',input_snapshot_id,'deployment_revision_id',deployment_revision_id,'image_digest',snapshot->>'image_digest',
    'binding',binding,'lease_expires_at',to_char(a.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'limits',snapshot->'limits',
    'network_policy',jsonb_build_object('policy_revision_id',configuration_revision_id,'default_egress','deny','allow_guest_management_network',false,
      'allowed_service_ids',jsonb_build_array(snapshot->>'endpoint_ref')),
    'execution_grants',jsonb_build_array(jsonb_build_object('credential_id',a.grant_id,'scope',scope,'owner',owner,'workspace_id',workspace_id,
      'runtime_instance_id',runtime_instance_id,'binding',binding,'audience','harniqo-model-egress','permissions',jsonb_build_array('model:invoke'),
      'issued_at',to_char(a.issued_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'expires_at',to_char(a.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))))
 FROM projection
$$;

CREATE FUNCTION harniqo.claim_runner_assignment(fp text,epoch uuid,build text,policy text,req uuid,proofs jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations%ROWTYPE; a harniqo.runner_assignments%ROWTYPE; r harniqo.runs%ROWTYPE;
    aid uuid; moment timestamptz; b harniqo.hermes_execution_bindings%ROWTYPE;
BEGIN
    reg:=harniqo.lock_runner(fp,epoch,build,policy);
    IF req IS NULL OR jsonb_typeof(proofs) IS DISTINCT FROM 'array' OR jsonb_array_length(proofs)>50
      OR EXISTS(SELECT FROM jsonb_array_elements(proofs) item WHERE jsonb_typeof(item)<>'object'
        OR NOT(item ?& ARRAY['runtime_instance_id','configuration_sha256']) OR item-'runtime_instance_id'-'configuration_sha256'<>'{}'::jsonb
        OR (item->>'runtime_instance_id') IS NULL OR (item->>'runtime_instance_id') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        OR (item->>'configuration_sha256') IS NULL OR (item->>'configuration_sha256') !~ '^[0-9a-f]{64}$')
      OR (SELECT count(DISTINCT item->>'runtime_instance_id') FROM jsonb_array_elements(proofs) item)<>jsonb_array_length(proofs)
      THEN RAISE EXCEPTION 'invalid_runner_offer' USING ERRCODE='22023'; END IF;
    SELECT * INTO a FROM harniqo.runner_assignments WHERE runner_id=reg.runner_id AND request_id=req;
    IF FOUND THEN
        IF proofs<>'[]'::jsonb AND NOT (a.offered_proofs @> proofs AND a.offered_proofs <@ proofs) THEN RAISE EXCEPTION 'request_id_conflict' USING ERRCODE='HQ409'; END IF;
        SELECT * INTO STRICT r FROM harniqo.runs WHERE id=a.run_id FOR UPDATE;
        IF r.ended_at IS NOT NULL THEN RAISE EXCEPTION 'assignment_terminal' USING ERRCODE='HQ410'; END IF;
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
    IF reg.capacity <= (SELECT count(*) FROM harniqo.runner_assignments WHERE runner_id=reg.runner_id AND terminal_result IS NULL) THEN RETURN NULL; END IF;
    SELECT task.* INTO r FROM harniqo.runs task JOIN harniqo.runner_routes route ON route.route_id=task.runner_route_id
      WHERE (route.organization_id,route.project_id,route.execution_target_id,route.pool_id,route.platform_epoch)=
        (reg.organization_id,reg.project_id,reg.execution_target_id,reg.pool_id,epoch)
        AND proofs @> jsonb_build_array(jsonb_build_object('runtime_instance_id',route.runtime_instance_id,'configuration_sha256',task.configuration_sha256))
        AND task.state='accepted' AND task.active_attempt_id IS NULL AND harniqo.runner_execution_allowed(task)
        AND NOT EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.workspace_id=task.workspace_id AND h.released_at IS NULL)
      ORDER BY task.accepted_at,task.id LIMIT 1 FOR UPDATE OF task SKIP LOCKED;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT binding.* INTO STRICT b FROM harniqo.hermes_execution_bindings binding JOIN harniqo.runner_routes route USING(runtime_instance_id)
      WHERE route.route_id=r.runner_route_id;
    INSERT INTO harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,execution_target_id,
      deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,native_session_id)
      VALUES(r.organization_id,r.project_id,r.principal_id,r.id,gen_random_uuid(),r.workspace_id,r.execution_target_id,
        r.deployment_revision_id,b.runtime_instance_id,b.harness_release_id,epoch,b.instance_generation,'harniqo_'||r.session_id)
      ON CONFLICT (workspace_id) WHERE released_at IS NULL DO NOTHING RETURNING attempt_id INTO aid;
    IF NOT FOUND THEN RETURN NULL; END IF;
    moment:=clock_timestamp();
    INSERT INTO harniqo.runner_assignments(runner_id,route_id,request_id,offered_proofs,run_id,attempt_id,issued_at,expires_at)
      VALUES(reg.runner_id,r.runner_route_id,req,proofs,r.id,aid,moment,least(reg.certificate_expires_at,moment+interval '30 seconds',
        moment+make_interval(secs=>(SELECT (v.snapshot->'limits'->>'wall_time_seconds')::integer
          FROM harniqo.deployment_configuration_revisions v WHERE v.deployment_revision_id=r.deployment_revision_id)))) RETURNING * INTO a;
    UPDATE harniqo.runs SET active_attempt_id=aid WHERE id=r.id;
    PERFORM harniqo.runner_status(r.id,'queued');
    PERFORM harniqo.runner_status(r.id,'provisioning');
    RETURN harniqo.runner_assignment_view(a);
END $$;

CREATE FUNCTION harniqo.access_runner_assignment(fp text,epoch uuid,build text,policy text,aid uuid,binding jsonb,action text,result jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE reg harniqo.runner_registrations%ROWTYPE; a harniqo.runner_assignments%ROWTYPE; r harniqo.runs%ROWTYPE;
    h harniqo.hermes_attempts%ROWTYPE; current_binding jsonb; command_id uuid; outcome text; reply text; resumed boolean;
    hard_deadline timestamptz; native_ref jsonb; authorized boolean; source_context jsonb; block_id uuid; prior_sequence bigint; event_count integer;
BEGIN
    reg:=harniqo.lock_runner(fp,epoch,build,policy);
    SELECT * INTO a FROM harniqo.runner_assignments WHERE id=aid AND runner_id=reg.runner_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown_runner_assignment' USING ERRCODE='42501'; END IF;
    -- All writers (maintenance, cancellation, completion) lock the Run first.
    SELECT * INTO STRICT r FROM harniqo.runs WHERE id=a.run_id FOR UPDATE;
    SELECT * INTO STRICT a FROM harniqo.runner_assignments WHERE id=aid FOR UPDATE;
    SELECT * INTO STRICT h FROM harniqo.hermes_attempts WHERE attempt_id=a.attempt_id;
    current_binding:=jsonb_build_object('platform_epoch',h.platform_epoch,'lease_generation',h.lease_generation);
    IF binding IS DISTINCT FROM current_binding OR h.platform_epoch<>epoch THEN RAISE EXCEPTION 'lease_mismatch' USING ERRCODE='HQ409'; END IF;
    IF a.terminal_result IS NOT NULL THEN
        IF action='complete' AND a.terminal_result=result THEN RETURN jsonb_build_object('state',r.state,'run_id',r.id); END IF;
        RAISE EXCEPTION 'assignment_terminal' USING ERRCODE='HQ410';
    END IF;
    SELECT a.issued_at+make_interval(secs=>(v.snapshot->'limits'->>'wall_time_seconds')::integer)
      INTO STRICT hard_deadline FROM harniqo.deployment_configuration_revisions v WHERE v.deployment_revision_id=r.deployment_revision_id;
    authorized:=a.expires_at>clock_timestamp() AND hard_deadline>clock_timestamp() AND r.state NOT IN ('stopping','reconciling')
      AND harniqo.runner_execution_allowed(r);
    IF action IN ('renew','input') AND NOT authorized THEN RAISE EXCEPTION 'assignment_execution_withdrawn' USING ERRCODE='HQ409'; END IF;
    IF action='renew' THEN
        UPDATE harniqo.runner_assignments SET expires_at=least(reg.certificate_expires_at,hard_deadline,clock_timestamp()+interval '30 seconds')
          WHERE id=aid RETURNING * INTO a;
        RETURN harniqo.runner_assignment_view(a);
    END IF;
    SELECT EXISTS(SELECT FROM harniqo.runs old WHERE old.session_id=r.session_id AND old.id<>r.id
      AND old.native_session->>'native_id'=h.native_session_id AND old.native_session->>'runtime_instance_id'=h.runtime_instance_id::text
      AND old.native_session->>'instance_generation'=h.instance_generation::text) INTO resumed;
    IF action='input' THEN
        SELECT id INTO STRICT command_id FROM harniqo.commands WHERE resource_id=r.id AND operation='submit_run';
        UPDATE harniqo.hermes_attempts SET start_authorized_at=coalesce(start_authorized_at,clock_timestamp()) WHERE attempt_id=h.attempt_id;
        RETURN jsonb_build_object('prompt',r.prompt,'session_id',r.session_id,'input_snapshot_id',r.input_snapshot_id,'native_resume',resumed,
          'assignment',jsonb_build_object('organizationId',r.organization_id,'projectId',r.project_id,'principalId',r.principal_id,'runId',r.id,
            'commandId',command_id,'attemptId',h.attempt_id,'workspaceId',h.workspace_id,'executionTargetId',h.execution_target_id,
            'deploymentRevisionId',r.deployment_revision_id,'configurationRevisionId',r.configuration_revision_id,'configurationSha256',r.configuration_sha256,
            'inputSnapshotId',r.input_snapshot_id,'budgetPolicyId',r.budget_policy_id,'runtimeInstanceId',h.runtime_instance_id,
            'harnessReleaseId',h.harness_release_id,'platformEpoch',h.platform_epoch,'instanceGeneration',h.instance_generation,
            'leaseGeneration',h.lease_generation,'nativeSessionId',h.native_session_id));
    END IF;
    native_ref:=jsonb_build_object('harness_release_id',h.harness_release_id,'workspace_id',r.workspace_id,'runtime_instance_id',h.runtime_instance_id,
        'instance_generation',h.instance_generation,'native_id',h.native_session_id,'recovery_kind',CASE WHEN resumed THEN 'native_resume' ELSE 'new' END);
    IF action='started' THEN
        IF h.start_authorized_at IS NULL OR result->>'native_session_id' IS DISTINCT FROM h.native_session_id
          OR result->>'native_run_id' IS NULL OR (result->>'native_run_id') !~ '^run_[0-9a-f]{32}$'
          OR (h.native_run_id IS NOT NULL AND h.native_run_id<>result->>'native_run_id')
          THEN RAISE EXCEPTION 'native_start_mismatch' USING ERRCODE='HQ409'; END IF;
        UPDATE harniqo.hermes_attempts SET native_run_id=result->>'native_run_id' WHERE attempt_id=h.attempt_id AND native_run_id IS NULL;
        UPDATE harniqo.runs SET native_session=native_ref,started_at=coalesce(started_at,clock_timestamp()) WHERE id=r.id;
        IF r.state='provisioning' AND authorized THEN PERFORM harniqo.runner_status(r.id,'running'); END IF;
        RETURN jsonb_build_object('run_id',r.id,'native_run_id',result->>'native_run_id');
    END IF;
    outcome:=result->>'state'; reply:=result->>'output_text';
    IF action IS DISTINCT FROM 'complete' OR h.start_authorized_at IS NULL OR outcome IS NULL OR outcome NOT IN ('succeeded','failed','cancelled')
      OR (outcome='cancelled' AND authorized) OR (h.native_run_id IS NOT NULL AND h.native_run_id<>result->>'native_run_id') OR result->>'native_session_id' IS DISTINCT FROM h.native_session_id
      OR result->>'native_run_id' IS NULL OR (result->>'native_run_id') !~ '^run_[0-9a-f]{32}$'
      OR jsonb_typeof(result->'output_text') IS DISTINCT FROM 'string' OR length(reply)>262144 OR octet_length(reply)>r.configuration_max_output_bytes
      OR result->'stop_proof' IS DISTINCT FROM jsonb_build_object('resource_identity',a.resource_identity,
        'runtime_instance_id',h.runtime_instance_id,'attempt_id',a.attempt_id,'writer_exited',true)
      THEN RAISE EXCEPTION 'invalid_terminal_observation' USING ERRCODE='HQ409'; END IF;
    UPDATE harniqo.runs SET native_session=native_ref,started_at=coalesce(started_at,h.start_authorized_at) WHERE id=r.id;
    IF r.state='provisioning' AND outcome='succeeded' THEN PERFORM harniqo.runner_status(r.id,'running'); END IF;
    IF r.state='running' AND outcome='cancelled' THEN PERFORM harniqo.runner_status(r.id,'reconciling'); END IF;
    UPDATE harniqo.hermes_attempts SET native_run_id=result->>'native_run_id' WHERE attempt_id=h.attempt_id;
    INSERT INTO harniqo.attempt_model_usage(usage_id,organization_id,project_id,principal_id,run_id,attempt_id,native_run_id,precision,source)
      VALUES(gen_random_uuid(),r.organization_id,r.project_id,r.principal_id,r.id,h.attempt_id,result->>'native_run_id','unknown','unavailable');
    -- The installed desktop follows text.delta and reconstructs replies from the same committed event stream.
    SELECT last_seq INTO STRICT prior_sequence FROM harniqo.runs WHERE id=r.id;
    block_id:=gen_random_uuid();
    source_context:=jsonb_build_object('contract_version','0.1.0','scope',jsonb_build_object('organization_id',r.organization_id,'project_id',r.project_id),
      'run_id',r.id,'attempt_id',h.attempt_id,'runtime_instance_id',h.runtime_instance_id,'binding',current_binding,
      'stream_id',h.attempt_id,'observed_at',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,source)
      SELECT r.organization_id,r.project_id,r.principal_id,gen_random_uuid(),r.id,prior_sequence+part,clock_timestamp(),
        source_context||jsonb_build_object('source_seq',part,'type','text.delta',
          'payload',jsonb_build_object('block_id',block_id,'text',substr(reply,first_char,16000)))
        FROM generate_series(1,length(reply),16000) WITH ORDINALITY AS blocks(first_char,part);
    GET DIAGNOSTICS event_count=ROW_COUNT;
    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,source)
      VALUES(r.organization_id,r.project_id,r.principal_id,gen_random_uuid(),r.id,prior_sequence+event_count+1,clock_timestamp(),
        source_context||jsonb_build_object('source_seq',event_count+1,'type','attempt.result_observed','payload',
          jsonb_build_object('outcome',CASE outcome WHEN 'succeeded' THEN 'completed' WHEN 'cancelled' THEN 'aborted' ELSE 'failed' END)));
    UPDATE harniqo.runs SET last_seq=prior_sequence+event_count+1 WHERE id=r.id;
    UPDATE harniqo.runner_assignments SET terminal_result=result WHERE id=aid;
    PERFORM harniqo.runner_status(r.id,outcome,reply);
    RETURN jsonb_build_object('state',outcome,'run_id',r.id);
END $$;

-- Sweep from the server process. Keep the writer and budget reserved if native start could have been authorized.
CREATE FUNCTION harniqo.reconcile_runner_assignments(epoch uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE task harniqo.runs%ROWTYPE; item harniqo.runner_assignments%ROWTYPE; started timestamptz; total integer:=0;
BEGIN
  FOR task IN SELECT r.* FROM harniqo.runs r JOIN harniqo.runner_routes route ON route.route_id=r.runner_route_id
    LEFT JOIN harniqo.runner_assignments a ON a.run_id=r.id LEFT JOIN harniqo.runner_registrations reg ON reg.runner_id=a.runner_id
    WHERE r.ended_at IS NULL AND r.state<>'reconciling' AND (r.state='stopping' OR route.platform_epoch<>epoch
      OR NOT harniqo.runner_execution_allowed(r) OR a.expires_at<=clock_timestamp() OR reg.revoked_at IS NOT NULL)
    ORDER BY r.accepted_at,r.id LIMIT 100 FOR UPDATE OF r SKIP LOCKED LOOP
      SELECT * INTO item FROM harniqo.runner_assignments WHERE run_id=task.id FOR UPDATE;
      SELECT start_authorized_at INTO started FROM harniqo.hermes_attempts WHERE attempt_id=item.attempt_id;
      IF started IS NULL THEN
          IF item.id IS NOT NULL THEN UPDATE harniqo.runner_assignments SET terminal_result='{"control_plane":"never_authorized"}'::jsonb WHERE id=item.id; END IF;
          PERFORM harniqo.runner_status(task.id,CASE WHEN task.state='stopping' THEN 'cancelled' ELSE 'failed' END,'');
      ELSE
          PERFORM harniqo.runner_status(task.id,'reconciling');
      END IF;
      total:=total+1;
  END LOOP;
  RETURN total;
END $$;

REVOKE ALL ON harniqo.runner_routes,harniqo.runner_offers,harniqo.runner_closed_claims,harniqo.runner_assignments FROM PUBLIC,harniqo_worker,harniqo_control,harniqo_runner_api;
REVOKE ALL ON FUNCTION harniqo.configure_runner_route(uuid,uuid,uuid,uuid,uuid),harniqo.runner_route_ready(harniqo.runner_routes),
  harniqo.ready_configuration_targets(uuid,uuid,uuid,uuid,uuid,text,uuid),harniqo.runner_status(uuid,text,text),
  harniqo.runner_execution_allowed(harniqo.runs),harniqo.runner_assignment_view(harniqo.runner_assignments),
  harniqo.pin_runner_transport(),harniqo.claim_runner_assignment(text,uuid,text,text,uuid,jsonb),
  harniqo.access_runner_assignment(text,uuid,text,text,uuid,jsonb,text,jsonb),harniqo.reconcile_runner_assignments(uuid),
  harniqo.hermes_execution_ready(uuid,uuid,uuid,uuid,uuid,uuid,uuid),harniqo.reserve_workbench_run(uuid,uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION harniqo.reserve_workbench_budget(uuid,uuid),harniqo.dedicated_execution_ready(uuid,uuid,uuid,uuid,uuid,uuid,uuid) FROM harniqo_control;
GRANT EXECUTE ON FUNCTION harniqo.hermes_execution_ready(uuid,uuid,uuid,uuid,uuid,uuid,uuid),harniqo.reserve_workbench_run(uuid,uuid) TO harniqo_control;
GRANT EXECUTE ON FUNCTION harniqo.claim_runner_assignment(text,uuid,text,text,uuid,jsonb),
  harniqo.access_runner_assignment(text,uuid,text,text,uuid,jsonb,text,jsonb),harniqo.reconcile_runner_assignments(uuid) TO harniqo_runner_api;
