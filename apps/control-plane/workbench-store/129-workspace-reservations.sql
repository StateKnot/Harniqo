-- Reservations are fixed at registration, alongside the operator's host pins.
-- Legacy profiles keep all slots flexible. Adopt a policy only on an idle host.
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
      'issuer_id','recovery_generation','model_limits','interactive_reserve','trial_reserve']<>'{}'
    OR EXISTS(SELECT FROM unnest(ARRAY['interactive_reserve','trial_reserve']) k WHERE spec ? k
      AND (jsonb_typeof(spec->k) IS DISTINCT FROM 'number' OR spec->>k !~ '^(0|[1-9][0-9]?)$'))
    OR coalesce((spec->>'interactive_reserve')::int,0)+coalesce((spec->>'trial_reserve')::int,0)>(spec->>'slots')::int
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
  IF spec ?| ARRAY['interactive_reserve','trial_reserve'] THEN
    IF (spec->>'slots')::int>r.max_capacity THEN
      RAISE EXCEPTION 'invalid_vm_host_profile' USING ERRCODE='22023';
    END IF;
    PERFORM 1 FROM harniqo.vm_preparation_hosts WHERE runner_id=r.runner_id FOR UPDATE;
    IF FOUND THEN
      UPDATE harniqo.vm_preparation_hosts h SET pins=spec||jsonb_build_object('model_limits',limits)
        WHERE h.runner_id=r.runner_id AND
          h.pins=(spec-ARRAY['interactive_reserve','trial_reserve'])||jsonb_build_object('model_limits',limits)
          AND NOT EXISTS(SELECT FROM harniqo.deployment_preparations d WHERE d.vm_runner_id=h.runner_id
            AND d.vm_slot IS NOT NULL AND d.state<>'cleaned');
    END IF;
  END IF;
  INSERT INTO harniqo.vm_preparation_hosts AS host
    VALUES (r.runner_id,r.organization_id,r.project_id,r.execution_target_id,r.platform_epoch,
      (spec->>'slots')::integer,spec||jsonb_build_object('model_limits',limits))
    ON CONFLICT (runner_id) DO UPDATE SET pins=EXCLUDED.pins WHERE host.pins=EXCLUDED.pins;
  IF NOT FOUND THEN RAISE EXCEPTION 'vm_host_profile_conflict' USING ERRCODE='HQ409'; END IF;
  RETURN r.runner_id;
END $$;

CREATE OR REPLACE FUNCTION harniqo.claim_runtime_preparation(org uuid,proj uuid,target uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb; p harniqo.deployment_preparations; h harniqo.vm_preparation_hosts; reason text;
  interactive integer; batch integer; is_trial boolean;
BEGIN
  result:=harniqo.claim_scoped_preparation(org,proj,target,epoch);
  IF result IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO STRICT p FROM harniqo.deployment_preparations WHERE preparation_id=(result->>'preparation_id')::uuid;
  IF p.vm_runner_id IS NULL THEN RETURN result; END IF;
  SELECT * INTO STRICT h FROM harniqo.vm_preparation_hosts WHERE runner_id=p.vm_runner_id FOR UPDATE;
  IF p.state<>'cleaning' THEN
    IF result->'option'->>'image_digest' IS DISTINCT FROM h.pins->>'image_digest'
      OR NOT (result->'option'->'limits' @> '{"vcpus":1,"memory_mib":1024,"disk_mib":8192}')
      OR (result->'option'->'limits'->>'wall_time_seconds')::int NOT BETWEEN 1 AND 120 THEN reason:='configuration_changed';
    ELSIF NOT EXISTS (SELECT FROM harniqo.runner_registrations WHERE runner_id=h.runner_id AND revoked_at IS NULL
      AND certificate_expires_at>clock_timestamp()) THEN reason:='target_offline';
    ELSIF p.vm_slot IS NULL THEN
      -- As in provider admission, interactive requests include a single-task
      -- comparison. Only an actual Trial may consume the batch reservation.
      interactive:=coalesce((h.pins->>'interactive_reserve')::int,0);
      batch:=coalesce((h.pins->>'trial_reserve')::int,0);
      is_trial:=EXISTS(SELECT FROM harniqo.comparison_workspaces w
        WHERE w.session_id=p.session_id AND w.workspace_id=p.workspace_id AND w.experiment_id IS NOT NULL);
      SELECT idx INTO p.vm_slot FROM generate_series(1,h.slots) idx
        WHERE (idx>interactive+batch OR (is_trial AND idx>interactive) OR (NOT is_trial AND idx<=interactive))
        AND NOT EXISTS(
        SELECT FROM harniqo.deployment_preparations held WHERE held.vm_runner_id=h.runner_id AND held.vm_slot=idx
          AND held.state<>'cleaned') ORDER BY idx LIMIT 1;
      IF NOT FOUND THEN
        -- A matrix can outnumber its slots. Yield to pending cleanup and keep
        -- the same identity until the dispatcher's preparation deadline.
        IF p.is_branch AND EXISTS(SELECT FROM harniqo.comparison_workspaces w
          WHERE w.session_id=p.session_id AND w.workspace_id=p.workspace_id
            AND (w.comparison_id IS NOT NULL OR w.experiment_id IS NOT NULL)) THEN
          UPDATE harniqo.deployment_preparations SET state='queued',revision=revision+1,
            lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=clock_timestamp()
            WHERE preparation_id=p.preparation_id;
          RETURN NULL;
        END IF;
        reason:='capacity_unavailable';
      ELSE UPDATE harniqo.deployment_preparations SET vm_slot=p.vm_slot WHERE preparation_id=p.preparation_id; END IF;
    END IF;
    IF reason IS NOT NULL THEN
      UPDATE harniqo.deployment_preparations SET state='failed',diagnostic_code=reason,revision=revision+1,
        lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp()
        WHERE preparation_id=p.preparation_id;
      RETURN NULL;
    END IF;
  END IF;
  RETURN result||jsonb_build_object('vm',(h.pins-ARRAY['interactive_reserve','trial_reserve'])||jsonb_build_object('slot',p.vm_slot,'resource_id',p.preparation_id,
    'template_id','managed-'||p.preparation_id::text));
END $$;
