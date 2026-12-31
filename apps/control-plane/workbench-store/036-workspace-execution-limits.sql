-- Existing sessions cannot acquire step-aware image bindings mid-flight.
DO $migration$
BEGIN
    IF EXISTS (SELECT FROM harniqo.runs r JOIN harniqo.runner_vm_slots s ON s.route_id=r.runner_route_id
                 WHERE r.ended_at IS NULL) THEN
        RAISE EXCEPTION 'drain_workspace_model_requests_before_upgrade';
    END IF;
END
$migration$;

ALTER TABLE harniqo.workspace_model_gateways
  ADD COLUMN max_tool_steps integer NOT NULL DEFAULT 32 CHECK (max_tool_steps BETWEEN 1 AND 10000),
  ADD COLUMN max_input_tokens integer NOT NULL DEFAULT 4194304 CHECK (max_input_tokens BETWEEN 1 AND 1000000000);

-- Unknown on older, closed runs. Do not backfill fictional counters.
ALTER TABLE harniqo.run_model_budgets
  ADD COLUMN max_tool_steps integer,
  ADD COLUMN authorized_tool_steps integer,
  ADD COLUMN max_input_tokens integer,
  ADD COLUMN reserved_input_tokens integer,
  ADD CHECK ((num_nonnulls(max_tool_steps,authorized_tool_steps,max_input_tokens,reserved_input_tokens)=0)
    OR (num_nonnulls(max_tool_steps,authorized_tool_steps,max_input_tokens,reserved_input_tokens)=4
        AND authorized_tool_steps BETWEEN 0 AND max_tool_steps AND reserved_input_tokens BETWEEN 0 AND max_input_tokens)),
  DROP CONSTRAINT run_model_budgets_last_denial_check,
  ADD CHECK (last_denial IN ('request_limit','output_limit','input_limit','step_limit'));
GRANT SELECT (max_tool_steps,authorized_tool_steps,max_input_tokens,reserved_input_tokens)
  ON harniqo.run_model_budgets TO harniqo_control;
ALTER TABLE harniqo.workspace_model_requests ADD COLUMN input_tokens integer CHECK (input_tokens>0);
CREATE TABLE harniqo.workspace_tool_steps (
  step_id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES harniqo.run_model_budgets,
  attempt_id uuid NOT NULL REFERENCES harniqo.hermes_attempts(attempt_id),
  authorized_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON harniqo.workspace_tool_steps FROM PUBLIC;

UPDATE harniqo.vm_preparation_hosts
  SET pins=jsonb_set(pins,'{model_limits}',(pins->'model_limits')||'{"max_tool_steps":32,"max_input_tokens":4194304}'::jsonb);

CREATE OR REPLACE FUNCTION harniqo.register_vm_preparer(spec jsonb) RETURNS uuid
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE r harniqo.runner_registrations; limits jsonb;
BEGIN
  IF spec ? 'model_limits' AND jsonb_typeof(spec->'model_limits') IS DISTINCT FROM 'object'
    THEN RAISE EXCEPTION 'invalid_vm_host_profile' USING ERRCODE='22023'; END IF;
  limits:='{"max_tool_steps":32,"max_input_tokens":4194304}'::jsonb ||
    coalesce(spec->'model_limits','{"max_requests":32,"max_request_tokens":4096,"max_output_tokens":65536}'::jsonb);
  IF jsonb_typeof(spec) IS DISTINCT FROM 'object' OR NOT spec ?& ARRAY['runner_id','slots','base_sha256','base_manifest_sha256',
      'adapter_sha256','image_digest','issuer_id','recovery_generation']
    OR spec-ARRAY['runner_id','slots','base_sha256','base_manifest_sha256','adapter_sha256','image_digest',
      'issuer_id','recovery_generation','model_limits']<>'{}'
    OR EXISTS(SELECT FROM unnest(ARRAY['base_sha256','base_manifest_sha256','adapter_sha256','issuer_id']) f
      WHERE jsonb_typeof(spec->f)<>'string' OR spec->>f !~ '^[a-f0-9]{64}$')
    OR coalesce(spec->>'image_digest','') !~ '^sha256:[a-f0-9]{64}$'
    OR jsonb_typeof(spec->'slots')<>'number' OR spec->>'slots' !~ '^[1-9][0-9]?$'
    OR jsonb_typeof(spec->'recovery_generation')<>'number' OR spec->>'recovery_generation' !~ '^[1-9][0-9]{0,15}$'
    OR (spec->>'recovery_generation')::bigint>9007199254740991
    OR jsonb_typeof(limits)<>'object' OR limits-ARRAY['max_requests','max_request_tokens','max_output_tokens','max_input_tokens','max_tool_steps']<>'{}'
    OR EXISTS(SELECT FROM unnest(ARRAY['max_requests','max_request_tokens','max_output_tokens','max_input_tokens','max_tool_steps']) f
      WHERE jsonb_typeof(limits->f) IS DISTINCT FROM 'number' OR limits->>f !~ '^[1-9][0-9]{0,9}$')
    OR (limits->>'max_tool_steps')::bigint>10000 OR (limits->>'max_input_tokens')::bigint>1000000000
    OR (limits->>'max_requests')::bigint>10000 OR (limits->>'max_request_tokens')::bigint>1048576
    OR (limits->>'max_output_tokens')::bigint NOT BETWEEN (limits->>'max_request_tokens')::bigint AND 1000000000
    THEN RAISE EXCEPTION 'invalid_vm_host_profile' USING ERRCODE='22023'; END IF;
  SELECT * INTO STRICT r FROM harniqo.runner_registrations WHERE runner_id=(spec->>'runner_id')::uuid
    AND revoked_at IS NULL AND certificate_expires_at>clock_timestamp() FOR SHARE;
  INSERT INTO harniqo.vm_preparation_hosts AS host
    VALUES (r.runner_id,r.organization_id,r.project_id,r.execution_target_id,r.platform_epoch,
      (spec->>'slots')::integer,spec||jsonb_build_object('model_limits',limits))
    ON CONFLICT (runner_id) DO UPDATE SET pins=EXCLUDED.pins WHERE host.pins=EXCLUDED.pins;
  IF NOT FOUND THEN RAISE EXCEPTION 'vm_host_profile_conflict' USING ERRCODE='HQ409'; END IF;
  RETURN r.runner_id;
END $$;

CREATE OR REPLACE FUNCTION harniqo.bind_prepared_vm(id uuid,token uuid,receipt jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p harniqo.deployment_preparations; h harniqo.vm_preparation_hosts; reg harniqo.runner_registrations;
  template text:='managed-'||id::text; digest text:=receipt->>'configuration_sha256'; limits jsonb;
BEGIN
  SELECT * INTO p FROM harniqo.deployment_preparations WHERE preparation_id=id AND lease_token=token AND vm_slot IS NOT NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO STRICT h FROM harniqo.vm_preparation_hosts WHERE runner_id=p.vm_runner_id;
  IF jsonb_typeof(receipt->'configuration_sha256') IS DISTINCT FROM 'string' OR digest !~ '^[0-9a-f]{64}$'
    OR receipt IS DISTINCT FROM jsonb_build_object('workspace_id',p.workspace_id,'resource_id',p.preparation_id,
      'template_id',template,'configuration_sha256',digest,'base_sha256',h.pins->'base_sha256',
      'base_manifest_sha256',h.pins->'base_manifest_sha256','adapter_sha256',h.pins->'adapter_sha256',
      'image_id',h.pins->'image_digest') THEN RETURN false; END IF;
  IF NOT harniqo.advance_scoped_preparation(id,token,'bind',NULL) THEN RETURN false; END IF;
  SELECT * INTO STRICT reg FROM harniqo.runner_registrations WHERE runner_id=h.runner_id AND revoked_at IS NULL
    AND certificate_expires_at>clock_timestamp() FOR SHARE;
  INSERT INTO harniqo.runner_routes(organization_id,project_id,session_id,execution_target_id,pool_id,platform_epoch,runtime_instance_id)
    VALUES(p.organization_id,p.project_id,p.session_id,p.execution_target_id,reg.pool_id,p.platform_epoch,p.runtime_instance_id)
    ON CONFLICT(session_id) DO NOTHING;
  PERFORM harniqo.configure_vm_runner_route(p.organization_id,p.project_id,p.session_id,reg.pool_id,p.platform_epoch,
    h.runner_id,p.preparation_id,template,digest,h.pins->>'image_digest',h.pins->>'issuer_id',(h.pins->>'recovery_generation')::bigint);
  UPDATE harniqo.run_targets SET accepts_files=false WHERE session_id=p.session_id
    AND NOT EXISTS(SELECT FROM harniqo.workspace_model_gateways WHERE resource_id=p.preparation_id);
  limits:=h.pins->'model_limits';
  INSERT INTO harniqo.workspace_model_gateways AS g(resource_id,gateway_login,max_requests,max_request_tokens,max_output_tokens,max_tool_steps,max_input_tokens)
    VALUES(p.preparation_id,'harniqo_model_gateway',(limits->>'max_requests')::int,
      (limits->>'max_request_tokens')::int,(limits->>'max_output_tokens')::int,
      (limits->>'max_tool_steps')::int,(limits->>'max_input_tokens')::int)
    ON CONFLICT(resource_id) DO UPDATE SET gateway_login=EXCLUDED.gateway_login
      WHERE (g.gateway_login,g.max_requests,g.max_request_tokens,g.max_output_tokens,g.max_tool_steps,g.max_input_tokens)=
        (EXCLUDED.gateway_login,EXCLUDED.max_requests,EXCLUDED.max_request_tokens,EXCLUDED.max_output_tokens,EXCLUDED.max_tool_steps,EXCLUDED.max_input_tokens);
  IF NOT FOUND THEN RAISE EXCEPTION 'vm_gateway_conflict' USING ERRCODE='HQ409'; END IF;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION harniqo.freeze_model_budget() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $function$
BEGIN
    INSERT INTO harniqo.run_model_budgets(run_id,resource_id,max_requests,max_request_tokens,max_output_tokens,
      max_tool_steps,authorized_tool_steps,max_input_tokens,reserved_input_tokens)
      SELECT r.id,g.resource_id,g.max_requests,g.max_request_tokens,g.max_output_tokens,
        g.max_tool_steps,0,g.max_input_tokens,0
      FROM harniqo.runs r JOIN harniqo.runner_vm_slots s ON s.route_id=r.runner_route_id
      JOIN harniqo.workspace_model_gateways g USING(resource_id)
      WHERE r.id=NEW.run_id;
    IF NOT FOUND AND EXISTS (SELECT FROM harniqo.runs r JOIN harniqo.runner_vm_slots s
          ON s.route_id=r.runner_route_id WHERE r.id=NEW.run_id) THEN
        RAISE EXCEPTION 'workspace_gateway_unavailable' USING ERRCODE='HQ017';
    END IF;
    RETURN NULL;
END
$function$;


-- Cut off old binaries that only enforce request and output limits.
ALTER FUNCTION harniqo.metered_workspace_model(uuid) RENAME TO bounded_workspace_model;
DROP FUNCTION harniqo.reserve_model_dispatch(uuid,uuid,uuid,integer);

-- Both actions share a lock and a latched denial across workers and retries.
-- A lost grant may consume capacity but can never authorize a second execution.
CREATE FUNCTION harniqo.reserve_workspace_action(resource uuid, attempt uuid, action_id uuid,
  kind text, input_cap integer, output_cap integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE claim jsonb; b harniqo.run_model_budgets%ROWTYPE; denial text;
BEGIN
  IF attempt IS NULL OR action_id IS NULL OR kind IS NULL OR kind NOT IN ('step','model')
    OR (kind='model' AND (input_cap IS NULL OR output_cap IS NULL OR input_cap<1 OR output_cap<1))
    OR (kind='step' AND (input_cap IS NOT NULL OR output_cap IS NOT NULL)) THEN RETURN false; END IF;
  claim:=harniqo.workspace_model_authority(resource);
  IF (claim->>'attemptId')::uuid IS DISTINCT FROM attempt THEN RETURN false; END IF;
  SELECT * INTO b FROM harniqo.run_model_budgets
    WHERE run_id=(claim->>'runId')::uuid AND resource_id=resource FOR UPDATE;
  IF NOT FOUND OR b.max_tool_steps IS NULL OR b.last_denial IS NOT NULL
     OR (harniqo.workspace_model_authority(resource)->>'attemptId')::uuid IS DISTINCT FROM attempt
    THEN RETURN false; END IF;
  IF kind='step' THEN
    IF EXISTS (SELECT FROM harniqo.workspace_tool_steps WHERE step_id=action_id) THEN RETURN false; END IF;
    IF b.authorized_tool_steps>=b.max_tool_steps THEN
      denial:='step_limit';
    ELSE
      INSERT INTO harniqo.workspace_tool_steps(step_id,run_id,attempt_id)
        VALUES(action_id,b.run_id,attempt) ON CONFLICT DO NOTHING;
      IF NOT FOUND THEN RETURN false; END IF;
      UPDATE harniqo.run_model_budgets SET authorized_tool_steps=authorized_tool_steps+1 WHERE run_id=b.run_id;
    END IF;
  ELSE
    IF EXISTS (SELECT FROM harniqo.workspace_model_requests WHERE request_id=action_id) THEN RETURN false; END IF;
    denial:=CASE WHEN b.authorized_requests>=b.max_requests THEN 'request_limit'
      WHEN input_cap>b.max_input_tokens-b.reserved_input_tokens THEN 'input_limit'
      WHEN output_cap>b.max_request_tokens OR output_cap>b.max_output_tokens-b.reserved_output_tokens THEN 'output_limit' END;
    IF denial IS NULL THEN
      INSERT INTO harniqo.workspace_model_requests(request_id,run_id,attempt_id,output_tokens,input_tokens)
        VALUES(action_id,b.run_id,attempt,output_cap,input_cap) ON CONFLICT DO NOTHING;
      IF NOT FOUND THEN RETURN false; END IF;
      UPDATE harniqo.run_model_budgets SET authorized_requests=authorized_requests+1,
        reserved_input_tokens=reserved_input_tokens+input_cap,reserved_output_tokens=reserved_output_tokens+output_cap
        WHERE run_id=b.run_id;
    END IF;
  END IF;
  IF denial IS NULL THEN RETURN true; END IF;
  UPDATE harniqo.run_model_budgets SET last_denial=denial WHERE run_id=b.run_id;
  RETURN false;
END $$;
REVOKE ALL ON FUNCTION harniqo.reserve_workspace_action(uuid,uuid,uuid,text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.reserve_workspace_action(uuid,uuid,uuid,text,integer,integer) TO harniqo_model_gateway;
