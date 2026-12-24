-- No provider URLs, credentials or response bodies cross into the control plane.
CREATE TABLE harniqo.model_checks (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  check_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, deployment_id uuid NOT NULL,
  revision bigint NOT NULL, option_id uuid NOT NULL, requested_by uuid NOT NULL,
  platform_epoch uuid NOT NULL, execution_target_id uuid NOT NULL, host_grant uuid NOT NULL, runner_id uuid,
  request_key text NOT NULL CHECK(request_key ~ '^[A-Za-z0-9._:-]{16,128}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease uuid, completed_at timestamptz,
  result text CHECK(result IN ('passed','credential_rejected','model_mismatch','invalid_response','route_unavailable','unreachable','throttled')),
  CHECK ((result IS NULL)=(completed_at IS NULL) AND (result IS NULL OR lease IS NOT NULL)),
  FOREIGN KEY (organization_id,project_id,deployment_id,option_id)
    REFERENCES harniqo.deployment_configuration_options(organization_id,project_id,deployment_id,option_id),
  UNIQUE(organization_id,project_id,requested_by,request_key)
);
ALTER TABLE harniqo.model_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.model_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.model_checks TO CURRENT_USER USING (true);
REVOKE ALL ON harniqo.model_checks FROM PUBLIC;
CREATE INDEX latest_model_check ON harniqo.model_checks (organization_id,project_id,deployment_id,revision,seq DESC);
CREATE INDEX model_check_jobs ON harniqo.model_checks (execution_target_id,runner_id,created_at) WHERE lease IS NULL;
CREATE INDEX model_check_rate ON harniqo.model_checks (organization_id,project_id,created_at);

CREATE FUNCTION harniqo.current_model_authority(c harniqo.model_checks) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (SELECT FROM harniqo.deployment_preparation_hosts h
    JOIN harniqo.deployment_configuration_state s USING(organization_id,project_id)
    JOIN harniqo.deployment_configuration_options o ON (o.organization_id,o.project_id,o.deployment_id,o.option_id)=
      (s.organization_id,s.project_id,s.deployment_id,s.draft_option_id)
    JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(s.organization_id,s.project_id,c.requested_by)
    LEFT JOIN harniqo.vm_preparation_hosts v ON (v.organization_id,v.project_id,v.execution_target_id,v.platform_epoch)=
      (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)
    WHERE h.login_role='harniqo_provisioner' AND
      (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch,h.grant_id)=
      (c.organization_id,c.project_id,c.execution_target_id,c.platform_epoch,c.host_grant)
      AND (s.deployment_id,s.revision,s.draft_option_id)=(c.deployment_id,c.revision,c.option_id)
      AND o.enabled AND m.can_read AND m.can_manage_deployments
      AND v.runner_id IS NOT DISTINCT FROM c.runner_id
      AND (c.runner_id IS NULL OR EXISTS (SELECT FROM harniqo.runner_registrations r
        WHERE r.runner_id=c.runner_id AND r.revoked_at IS NULL AND r.certificate_expires_at>statement_timestamp())))
$$;

CREATE FUNCTION harniqo.model_check_view(c harniqo.model_checks) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('id',c.check_id,'revision',c.revision,'option_id',c.option_id,
    'status',CASE WHEN c.platform_epoch IS DISTINCT FROM nullif(current_setting('app.platform_epoch',true),'')::uuid
      OR NOT harniqo.current_model_authority(c) THEN 'expired'
      WHEN c.result IS NULL THEN CASE WHEN c.created_at+interval '45 seconds'<=statement_timestamp() THEN 'timeout' ELSE 'pending' END
      WHEN c.result='passed' AND c.completed_at+interval '10 minutes'<=statement_timestamp() THEN 'expired'
      ELSE c.result END,
    'started_at',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'valid_until',CASE WHEN c.result='passed' THEN to_char((c.completed_at+interval '10 minutes') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END)
$$;

CREATE FUNCTION harniqo.request_model_check(proj uuid,dep uuid,expected bigint,choice uuid,k text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  epoch uuid:=nullif(current_setting('app.platform_epoch',true),'')::uuid;
  prior harniqo.model_checks; h harniqo.deployment_preparation_hosts; runner uuid;
BEGIN
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
    AND can_read AND can_manage_deployments FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('model_check:'||org::text||proj::text,0));
  SELECT * INTO prior FROM harniqo.model_checks WHERE
    (organization_id,project_id,requested_by,request_key)=(org,proj,actor,k);
  IF FOUND THEN
    IF (prior.deployment_id,prior.revision,prior.option_id) IS DISTINCT FROM (dep,expected,choice)
      THEN RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT'); END IF;
    RETURN harniqo.model_check_view(prior);
  END IF;
  PERFORM FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=(org,proj,dep) FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
  IF NOT EXISTS (SELECT FROM harniqo.deployment_configuration_state WHERE
    (organization_id,project_id,deployment_id,revision,draft_option_id)=(org,proj,dep,expected,choice))
    THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
  SELECT g.* INTO h FROM harniqo.deployment_configuration_options o
    JOIN harniqo.deployment_preparation_hosts g USING(organization_id,project_id,execution_target_id)
    JOIN harniqo.workbench_project_budgets b USING(organization_id,project_id,budget_policy_id)
    WHERE (o.organization_id,o.project_id,o.deployment_id,o.option_id)=(org,proj,dep,choice)
      AND o.enabled AND g.login_role='harniqo_provisioner' AND g.platform_epoch=epoch FOR SHARE OF g,o,b;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','CONFIGURATION_UNAVAILABLE'); END IF;
  SELECT runner_id INTO runner FROM harniqo.vm_preparation_hosts WHERE
    (organization_id,project_id,execution_target_id,platform_epoch)=(org,proj,h.execution_target_id,epoch);
  SELECT * INTO prior FROM harniqo.model_checks WHERE (organization_id,project_id,deployment_id,revision)=(org,proj,dep,expected)
    ORDER BY seq DESC LIMIT 1;
  IF FOUND AND harniqo.model_check_view(prior)->>'status'='pending'
    THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
  IF (SELECT count(*) FROM harniqo.model_checks WHERE organization_id=org AND project_id=proj
    AND created_at>clock_timestamp()-interval '1 minute')>=10 THEN RETURN jsonb_build_object('error','QUOTA_EXCEEDED'); END IF;
  INSERT INTO harniqo.model_checks(organization_id,project_id,deployment_id,revision,option_id,requested_by,request_key,
    platform_epoch,execution_target_id,host_grant,runner_id)
    VALUES(org,proj,dep,expected,choice,actor,k,epoch,h.execution_target_id,h.grant_id,runner) RETURNING * INTO prior;
  RETURN harniqo.model_check_view(prior);
END $$;


-- Claim once. Loss of the verifier after dispatch must not repeat a billable call.
CREATE FUNCTION harniqo.claim_model_check(org uuid,proj uuid,target uuid,epoch uuid,runner uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE c harniqo.model_checks; token uuid:=gen_random_uuid(); payload jsonb;
BEGIN
  SELECT * INTO c FROM harniqo.model_checks q WHERE lease IS NULL AND created_at>clock_timestamp()-interval '45 seconds'
    AND ((session_user='harniqo_provisioner' AND runner IS NULL AND q.runner_id IS NULL
      AND (q.organization_id,q.project_id,q.execution_target_id,q.platform_epoch)=(org,proj,target,epoch))
      OR (session_user='harniqo_model_gateway' AND runner=q.runner_id))
    AND harniqo.current_model_authority(q)
    ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE harniqo.model_checks SET lease=token WHERE seq=c.seq;
  SELECT jsonb_build_object('id',c.check_id,'lease',token,'model',o.model,'endpointRef',o.endpoint_ref,
    'secretRef',o.secret_ref) INTO payload FROM harniqo.deployment_configuration_options o WHERE
    (o.organization_id,o.project_id,o.deployment_id,o.option_id)=(c.organization_id,c.project_id,c.deployment_id,c.option_id);
  RETURN payload;
END $$;

CREATE FUNCTION harniqo.confirm_model_check(id uuid,token uuid,outcome text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE c harniqo.model_checks;
BEGIN
  SELECT * INTO c FROM harniqo.model_checks WHERE check_id=id AND lease=token AND result IS NULL
    AND created_at>clock_timestamp()-interval '45 seconds' FOR UPDATE;
  IF NOT FOUND OR (CASE WHEN c.runner_id IS NULL THEN 'harniqo_provisioner' ELSE 'harniqo_model_gateway' END)<>session_user
    OR NOT harniqo.current_model_authority(c) THEN RETURN false; END IF;
  IF outcome IS NOT NULL THEN
    UPDATE harniqo.model_checks SET completed_at=clock_timestamp(),result=outcome WHERE seq=c.seq;
  END IF;
  RETURN true;
END $$;

-- Expose only the newest check for the current draft. Old write receipts remain immutable.
ALTER FUNCTION harniqo.read_deployment_configuration(uuid,uuid) RENAME TO configuration_without_checks;
REVOKE ALL ON FUNCTION harniqo.configuration_without_checks(uuid,uuid) FROM harniqo_control;
CREATE FUNCTION harniqo.read_deployment_configuration(p_project uuid,p_deployment uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE head jsonb:=harniqo.configuration_without_checks(p_project,p_deployment); report jsonb;
BEGIN
  IF head->'draft'->>'option_id' IS NULL THEN RETURN head; END IF;
  SELECT harniqo.model_check_view(c) INTO report FROM harniqo.model_checks c WHERE
    (organization_id,project_id,deployment_id,revision)=(current_setting('app.organization_id')::uuid,p_project,p_deployment,(head->>'revision')::bigint)
    ORDER BY seq DESC LIMIT 1;
  RETURN CASE WHEN report IS NULL THEN head ELSE head||jsonb_build_object('model_check',report) END;
END $$;

CREATE FUNCTION harniqo.guard_model_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE c harniqo.model_checks;
BEGIN
  SELECT q.* INTO c FROM harniqo.model_checks q JOIN harniqo.deployment_configuration_state s
    USING(organization_id,project_id,deployment_id,revision)
    WHERE (q.organization_id,q.project_id,q.deployment_id,q.option_id)=
      (NEW.organization_id,NEW.project_id,NEW.deployment_id,NEW.option_id)
    ORDER BY q.seq DESC LIMIT 1 FOR SHARE OF q;
  IF NOT FOUND OR c.result IS DISTINCT FROM 'passed' OR c.completed_at+interval '10 minutes'<=clock_timestamp()
    OR c.platform_epoch IS DISTINCT FROM nullif(current_setting('app.platform_epoch',true),'')::uuid
    OR NOT harniqo.current_model_authority(c)
    THEN RAISE EXCEPTION USING ERRCODE='HQ064',MESSAGE='MODEL_CHECK_REQUIRED'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER require_model_check BEFORE INSERT ON harniqo.deployment_configuration_revisions
  FOR EACH ROW EXECUTE FUNCTION harniqo.guard_model_publication();
REVOKE ALL ON FUNCTION harniqo.current_model_authority(harniqo.model_checks),harniqo.model_check_view(harniqo.model_checks),
  harniqo.guard_model_publication(),harniqo.claim_model_check(uuid,uuid,uuid,uuid,uuid),harniqo.confirm_model_check(uuid,uuid,text),
  harniqo.request_model_check(uuid,uuid,bigint,uuid,text),harniqo.read_deployment_configuration(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.request_model_check(uuid,uuid,bigint,uuid,text),
  harniqo.read_deployment_configuration(uuid,uuid) TO harniqo_control;
GRANT EXECUTE ON FUNCTION harniqo.claim_model_check(uuid,uuid,uuid,uuid,uuid),harniqo.confirm_model_check(uuid,uuid,text)
  TO harniqo_provisioner,harniqo_model_gateway;
