-- Preserve root provisioning, retry and cleanup. A submitter may only prepare a branch
-- for themselves. Both claim and bind still require their live submit permission.
ALTER TABLE harniqo.deployment_preparations ADD COLUMN is_branch boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT branch_binds_only_own_workspace CHECK (NOT is_branch OR source_session_id=session_id);
CREATE UNIQUE INDEX managed_preparation_primary ON harniqo.deployment_preparations
  (organization_id,project_id,deployment_id,deployment_revision_id,principal_id,platform_epoch)
  WHERE state<>'cleaned' AND NOT is_branch;
DROP INDEX harniqo.managed_preparation_active;

CREATE OR REPLACE FUNCTION harniqo.preparation_denial(p harniqo.deployment_preparations) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT CASE
      WHEN (p.state<>'ready' AND NOT (p.is_branch AND p.requested_by=p.principal_id) AND NOT EXISTS (SELECT FROM harniqo.project_memberships m WHERE
        (m.organization_id,m.project_id,m.principal_id)=(p.organization_id,p.project_id,p.requested_by)
        AND m.can_read AND m.can_manage_deployments))
        OR NOT EXISTS (SELECT FROM harniqo.project_memberships m JOIN harniqo.run_targets t
        USING (organization_id,project_id,principal_id) WHERE
        (t.organization_id,t.project_id,t.deployment_id,t.principal_id)=(p.organization_id,p.project_id,p.deployment_id,p.principal_id)
        AND t.session_id IN (p.session_id,p.source_session_id) AND t.enabled AND m.can_read AND m.can_submit)
        THEN 'permission_revoked'
      WHEN NOT EXISTS (SELECT FROM harniqo.deployment_configuration_state s
        JOIN harniqo.deployment_configuration_revisions r ON r.deployment_revision_id=s.published_deployment_revision_id
        JOIN harniqo.deployment_configuration_options o ON (o.organization_id,o.project_id,o.deployment_id,o.option_id)=(r.organization_id,r.project_id,r.deployment_id,r.option_id)
        JOIN harniqo.workbench_project_budgets b ON (b.organization_id,b.project_id,b.budget_policy_id)=
          (o.organization_id,o.project_id,o.budget_policy_id)
        WHERE (s.organization_id,s.project_id,s.deployment_id,s.published_deployment_revision_id)=
          (p.organization_id,p.project_id,p.deployment_id,p.deployment_revision_id) AND o.enabled)
        THEN 'configuration_changed' END
$$;

CREATE OR REPLACE FUNCTION harniqo.preparation_directory(proj uuid,dep uuid,mode text,pos uuid,page_size int,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid; err text; items jsonb; id_field text; next_id text;
BEGIN
    err:=harniqo.configuration_read_access(proj,dep);
    IF err IS NOT NULL THEN RETURN jsonb_build_object('error',err); END IF;
    IF page_size IS NULL OR page_size NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
    IF mode='one' THEN
      SELECT harniqo.preparation_view(p,epoch) INTO items FROM harniqo.deployment_preparations p
        WHERE (organization_id,project_id,deployment_id,preparation_id)=(org,proj,dep,pos);
      RETURN coalesce(items,jsonb_build_object('error','NOT_FOUND'));
    ELSIF mode='members' THEN
      id_field:='principal_id';
      SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.principal_id),'[]') INTO items FROM (
        SELECT t.principal_id FROM harniqo.run_targets t JOIN harniqo.project_memberships m USING (organization_id,project_id,principal_id)
        WHERE (t.organization_id,t.project_id,t.deployment_id)=(org,proj,dep) AND t.enabled AND NOT t.is_branch AND m.can_read AND m.can_submit
          AND (pos IS NULL OR t.principal_id>pos) ORDER BY t.principal_id LIMIT page_size+1) m;
    ELSIF mode='preparations' THEN
      id_field:='preparation_id';
      SELECT coalesce(jsonb_agg(v ORDER BY id),'[]') INTO items FROM (
        SELECT p.preparation_id AS id,harniqo.preparation_view(p,epoch) AS v FROM harniqo.deployment_preparations p
        WHERE (organization_id,project_id,deployment_id)=(org,proj,dep) AND (pos IS NULL OR preparation_id>pos)
        ORDER BY preparation_id LIMIT page_size+1) batch;
    ELSE RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
    IF jsonb_array_length(items)>page_size THEN items:=items-page_size; next_id:=items->-1->>id_field; END IF;
    RETURN jsonb_build_object(mode,items,'next_cursor',next_id);
END $$;

CREATE OR REPLACE FUNCTION harniqo.change_preparation(proj uuid,dep uuid,operation text,subject uuid,published uuid,
    expected bigint,request_key text,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
    actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
    p harniqo.deployment_preparations%ROWTYPE; prior harniqo.deployment_preparation_commands%ROWTYPE;
    source uuid; target uuid; params jsonb; result jsonb; denial text;
BEGIN
    IF operation IS NULL OR operation NOT IN ('create','retry','cleanup') OR subject IS NULL OR epoch IS NULL
      OR request_key IS NULL OR request_key !~ '^[A-Za-z0-9._:-]{16,128}$'
      OR (operation='create' AND (published IS NULL OR expected IS NOT NULL))
      OR (operation<>'create' AND (published IS NOT NULL OR expected IS NULL OR expected NOT BETWEEN 1 AND 9007199254740991))
      THEN RETURN jsonb_build_object('error','VALIDATION_FAILED'); END IF;
    PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
      AND can_read AND can_manage_deployments FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('managed_preparation',org,proj,actor,request_key)::text,0));
    params:=jsonb_build_array(dep,operation,subject,published,expected);
    SELECT * INTO prior FROM harniqo.deployment_preparation_commands
      WHERE (organization_id,project_id,actor_id,command_key)=(org,proj,actor,request_key);
    IF FOUND THEN
      IF params<>prior.request THEN RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT'); END IF;
      RETURN prior.receipt;
    END IF;
    PERFORM FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=(org,proj,dep) FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
    IF operation='create' THEN
      SELECT session_id INTO source FROM harniqo.run_targets t JOIN harniqo.project_memberships m USING (organization_id,project_id,principal_id)
        WHERE (t.organization_id,t.project_id,t.deployment_id,t.principal_id)=(org,proj,dep,subject)
          AND t.enabled AND NOT t.is_branch AND m.can_read AND m.can_submit FOR SHARE OF m,t;
      IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
      SELECT (r.snapshot->>'execution_target_id')::uuid INTO target FROM harniqo.deployment_configuration_state s
        JOIN harniqo.deployment_configuration_revisions r ON r.deployment_revision_id=s.published_deployment_revision_id
        JOIN harniqo.deployment_configuration_options o ON (r.organization_id,r.project_id,r.deployment_id,r.option_id)=
          (o.organization_id,o.project_id,o.deployment_id,o.option_id)
        JOIN harniqo.workbench_project_budgets b ON (b.organization_id,b.project_id,b.budget_policy_id)=
          (o.organization_id,o.project_id,o.budget_policy_id)
        WHERE (s.organization_id,s.project_id,s.deployment_id,r.deployment_revision_id)=(org,proj,dep,published)
          AND o.enabled FOR SHARE OF o,b;
      IF NOT FOUND THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
      SELECT * INTO p FROM harniqo.deployment_preparations WHERE
        (organization_id,project_id,deployment_id,deployment_revision_id,principal_id,platform_epoch)=(org,proj,dep,published,subject,epoch)
        AND NOT is_branch AND state<>'cleaned' FOR UPDATE;
      IF NOT FOUND THEN
        INSERT INTO harniqo.deployment_preparations (organization_id,project_id,deployment_id,deployment_revision_id,principal_id,
          requested_by,execution_target_id,platform_epoch,source_session_id) VALUES (org,proj,dep,published,subject,actor,target,epoch,source)
          RETURNING * INTO p;
      END IF;
    ELSE
      SELECT * INTO p FROM harniqo.deployment_preparations WHERE
        (organization_id,project_id,deployment_id,preparation_id)=(org,proj,dep,subject) FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
      IF p.revision<>expected THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
      IF operation='retry' THEN
        IF p.state<>'failed' AND NOT(p.state='awaiting_binding' AND p.binding_deadline<=clock_timestamp())
          THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
        p.requested_by:=actor;
        denial:=harniqo.preparation_denial(p);
        IF p.platform_epoch<>epoch OR denial='configuration_changed' THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
        IF denial IS NOT NULL THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
        UPDATE harniqo.deployment_preparations SET state='queued',requested_by=actor,diagnostic_code=NULL,binding_deadline=NULL,
          lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,revision=revision+1,changed_at=statement_timestamp()
          WHERE preparation_id=p.preparation_id RETURNING * INTO p;
      ELSE
        IF p.state IN ('cleaned','cleaning','cleanup_queued') OR (p.state='preparing' AND p.lease_until>clock_timestamp())
          THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
        -- Holding the deployment admission lock linearizes this check against acceptRun.
        -- Gate new Runs through ready_configuration_targets; keep the worker binding until active Runs finish.
        IF EXISTS (SELECT FROM harniqo.runs WHERE session_id=p.session_id AND ended_at IS NULL) THEN
          UPDATE harniqo.deployment_preparations SET state='cleanup_failed',diagnostic_code='active_runs',revision=revision+1,
            lease_until=NULL,lease_token=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp() WHERE preparation_id=p.preparation_id RETURNING * INTO p;
        ELSE
          UPDATE harniqo.hermes_execution_bindings SET enabled=false,ready_until=NULL,configuration_confirmed_until=NULL
            WHERE runtime_instance_id=p.runtime_instance_id;
          UPDATE harniqo.deployment_preparations SET state='cleanup_queued',diagnostic_code=NULL,revision=revision+1,
            lease_until=NULL,lease_token=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp() WHERE preparation_id=p.preparation_id RETURNING * INTO p;
        END IF;
      END IF;
    END IF;
    result:=harniqo.preparation_view(p,epoch);
    INSERT INTO harniqo.deployment_preparation_commands VALUES (org,proj,actor,request_key,p.preparation_id,params,result,statement_timestamp());
    RETURN result;
END $$;

CREATE OR REPLACE FUNCTION harniqo.advance_scoped_preparation(id uuid,token uuid,action text,diagnostic text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p harniqo.deployment_preparations%ROWTYPE; r harniqo.deployment_configuration_revisions%ROWTYPE;
    denial text; label text; current_session uuid; budget uuid; registered harniqo.deployment_preparation_hosts%ROWTYPE;
BEGIN
    IF action IS NULL OR action NOT IN ('renew','bind','ready','failed','cleaned') OR
      (action='failed' AND (diagnostic IS NULL OR diagnostic NOT IN ('capacity_unavailable','target_offline','configuration_changed',
        'permission_revoked','preparation_failed','binding_timeout','active_runs','cleanup_failed'))) OR
      (action<>'failed' AND diagnostic IS NOT NULL) THEN RETURN false; END IF;
    SELECT * INTO p FROM harniqo.deployment_preparations WHERE preparation_id=id;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO registered FROM harniqo.deployment_preparation_hosts h WHERE
      (h.login_role,h.organization_id,h.project_id,h.execution_target_id)=(session_user,p.organization_id,p.project_id,p.execution_target_id) FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unregistered_provisioner' USING ERRCODE='42501'; END IF;
    -- Same lock order as management commands and Run admission. Recheck the lease after waiting.
    PERFORM FROM harniqo.deployment_admissions a WHERE (a.organization_id,a.project_id,a.deployment_id)=
        (p.organization_id,p.project_id,p.deployment_id) FOR UPDATE;
    SELECT * INTO p FROM harniqo.deployment_preparations WHERE preparation_id=id AND lease_token=token
      AND lease_until>clock_timestamp() AND state IN ('preparing','awaiting_binding','cleaning') FOR UPDATE;
    IF NOT FOUND OR p.lease_epoch<>registered.platform_epoch OR p.lease_grant_id<>registered.grant_id THEN RETURN false; END IF;
    IF p.state<>'cleaning' AND p.platform_epoch<>registered.platform_epoch THEN RETURN false; END IF;
    IF p.state<>'cleaning' AND action='failed' AND diagnostic IN ('active_runs','cleanup_failed') THEN RETURN false; END IF;
    IF p.state<>'cleaning' THEN
      denial:=CASE WHEN p.state='awaiting_binding' AND p.binding_deadline<=clock_timestamp() THEN 'binding_timeout'
        ELSE harniqo.preparation_denial(p) END;
      IF denial IS NOT NULL THEN
        UPDATE harniqo.deployment_preparations SET state='failed',diagnostic_code=denial,revision=revision+1,
          lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp() WHERE preparation_id=id;
        RETURN false;
      END IF;
    END IF;
    IF action='renew' THEN
      UPDATE harniqo.deployment_preparations SET lease_until=clock_timestamp()+interval '90 seconds' WHERE preparation_id=id;
      RETURN true;
    ELSIF action='failed' THEN
      UPDATE harniqo.deployment_preparations SET state=CASE WHEN state='cleaning' THEN 'cleanup_failed' ELSE 'failed' END,
        diagnostic_code=diagnostic,revision=revision+1,lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp()
        WHERE preparation_id=id;
      RETURN true;
    ELSIF p.state='cleaning' THEN
      IF action<>'cleaned' THEN RETURN false; END IF;
      UPDATE harniqo.deployment_preparations SET state='cleaned',diagnostic_code=NULL,revision=revision+1,
        lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp() WHERE preparation_id=id;
      RETURN true;
    ELSIF action='ready' THEN
      IF p.state<>'awaiting_binding' OR NOT harniqo.preparation_proven(p) THEN RETURN false; END IF;
      UPDATE harniqo.deployment_preparations SET state='ready',diagnostic_code=NULL,revision=revision+1,
        lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp() WHERE preparation_id=id;
      RETURN true;
    ELSIF action<>'bind' THEN RETURN false; END IF;
    IF p.state='awaiting_binding' THEN RETURN true; END IF;
    -- The host supplies only a lease identity. All target, option, budget and member fields come from the frozen record.
    SELECT * INTO STRICT r FROM harniqo.deployment_configuration_revisions WHERE deployment_revision_id=p.deployment_revision_id;
    budget:=(r.snapshot->>'budget_policy_id')::uuid;
    PERFORM FROM harniqo.deployment_configuration_options o JOIN harniqo.workbench_project_budgets b ON
      (b.organization_id,b.project_id,b.budget_policy_id)=(o.organization_id,o.project_id,o.budget_policy_id)
      WHERE (o.organization_id,o.project_id,o.deployment_id,o.option_id)=(p.organization_id,p.project_id,p.deployment_id,r.option_id)
        AND o.enabled FOR SHARE OF o,b;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=
      (p.organization_id,p.project_id,p.requested_by) AND (can_manage_deployments OR (p.is_branch AND p.requested_by=p.principal_id AND can_submit)) AND can_read FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=
      (p.organization_id,p.project_id,p.principal_id) AND can_read AND can_submit FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT session_id INTO current_session FROM harniqo.run_targets WHERE (organization_id,project_id,deployment_id,principal_id)=
      (p.organization_id,p.project_id,p.deployment_id,p.principal_id) AND enabled AND is_branch=p.is_branch AND (NOT p.is_branch OR session_id=p.session_id) FOR UPDATE;
    IF current_session IS NULL OR current_session NOT IN (p.source_session_id,p.session_id) THEN RETURN false; END IF;
    IF current_session<>p.session_id THEN
      SELECT display_name INTO STRICT label FROM harniqo.deployment_directory_names WHERE (organization_id,project_id,deployment_id)=
        (p.organization_id,p.project_id,p.deployment_id);
      UPDATE harniqo.run_targets SET enabled=false,superseded=true WHERE session_id=current_session;
      INSERT INTO harniqo.run_targets (organization_id,project_id,deployment_id,principal_id,session_id,workspace_id,
          execution_target_id,deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,enabled)
        VALUES (p.organization_id,p.project_id,p.deployment_id,p.principal_id,p.session_id,p.workspace_id,p.execution_target_id,
          label,p.deployment_revision_id,r.configuration_revision_id,p.input_snapshot_id,budget,true);
      INSERT INTO harniqo.hermes_execution_bindings (organization_id,project_id,principal_id,workspace_id,execution_target_id,
          deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,expected_configuration_sha256,enabled)
        VALUES (p.organization_id,p.project_id,p.principal_id,p.workspace_id,p.execution_target_id,p.deployment_revision_id,
          p.runtime_instance_id,(r.snapshot->>'harness_release_id')::uuid,p.platform_epoch,1,r.configuration_sha256,true);
    ELSE
      PERFORM FROM harniqo.hermes_execution_bindings WHERE runtime_instance_id=p.runtime_instance_id AND enabled AND
        (workspace_id,execution_target_id,deployment_revision_id,expected_configuration_sha256,platform_epoch)=
        (p.workspace_id,p.execution_target_id,p.deployment_revision_id,r.configuration_sha256,p.platform_epoch);
      IF NOT FOUND THEN RETURN false; END IF;
    END IF;
    UPDATE harniqo.deployment_preparations SET state='awaiting_binding',binding_deadline=clock_timestamp()+interval '120 seconds',
      lease_until=clock_timestamp()+interval '90 seconds',revision=revision+1,changed_at=statement_timestamp() WHERE preparation_id=id;
    RETURN true;
END $$;
