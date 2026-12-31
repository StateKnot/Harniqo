-- A dedicated target is assigned to one registered VM host by the operator.
-- A member can select only published options. Neither desktop nor preparation
-- worker chooses a Runner, base image, model limits or recovery authority.
CREATE TABLE harniqo.vm_preparation_hosts (
  runner_id uuid PRIMARY KEY REFERENCES harniqo.runner_registrations,
  organization_id uuid NOT NULL, project_id uuid NOT NULL, execution_target_id uuid NOT NULL,
  platform_epoch uuid NOT NULL, slots integer NOT NULL CHECK (slots BETWEEN 1 AND 50),
  pins jsonb NOT NULL, UNIQUE (organization_id,project_id,execution_target_id,platform_epoch)
);
REVOKE ALL ON harniqo.vm_preparation_hosts FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_provisioner;
ALTER TABLE harniqo.deployment_preparations
  ADD COLUMN vm_runner_id uuid REFERENCES harniqo.vm_preparation_hosts,
  ADD COLUMN vm_slot integer CHECK (vm_slot IS NULL OR (vm_slot BETWEEN 1 AND 50 AND vm_runner_id IS NOT NULL));
-- Uncertain host operations still own capacity. Release only after the
-- provisioner acknowledges cleanup, keeping the old placement in history.
CREATE UNIQUE INDEX vm_preparation_occupancy ON harniqo.deployment_preparations(vm_runner_id,vm_slot)
  WHERE state<>'cleaned' AND vm_slot IS NOT NULL;

CREATE FUNCTION harniqo.register_vm_preparer(spec jsonb) RETURNS uuid
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE r harniqo.runner_registrations; limits jsonb;
BEGIN
  limits:=coalesce(spec->'model_limits','{"max_requests":32,"max_request_tokens":4096,"max_output_tokens":65536}'::jsonb);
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
    OR jsonb_typeof(limits)<>'object' OR limits-ARRAY['max_requests','max_request_tokens','max_output_tokens']<>'{}'
    OR EXISTS(SELECT FROM unnest(ARRAY['max_requests','max_request_tokens','max_output_tokens']) f
      WHERE jsonb_typeof(limits->f) IS DISTINCT FROM 'number' OR limits->>f !~ '^[1-9][0-9]{0,9}$')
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
REVOKE ALL ON FUNCTION harniqo.register_vm_preparer(jsonb) FROM PUBLIC;

-- Freeze transport when the user requests preparation, including first access.
CREATE FUNCTION harniqo.pin_vm_preparer() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  SELECT h.runner_id INTO NEW.vm_runner_id FROM harniqo.vm_preparation_hosts h
    WHERE (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)=
      (NEW.organization_id,NEW.project_id,NEW.execution_target_id,NEW.platform_epoch) FOR SHARE;
  IF NOT FOUND AND EXISTS(SELECT FROM harniqo.vm_preparation_hosts h WHERE
    (h.organization_id,h.project_id,h.execution_target_id)=(NEW.organization_id,NEW.project_id,NEW.execution_target_id))
    THEN RAISE EXCEPTION 'vm_host_epoch_unavailable' USING ERRCODE='HQ409'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.pin_vm_preparer() FROM PUBLIC;
CREATE TRIGGER pin_vm_preparer BEFORE INSERT ON harniqo.deployment_preparations
  FOR EACH ROW EXECUTE FUNCTION harniqo.pin_vm_preparer();

ALTER FUNCTION harniqo.claim_preparation(uuid,uuid,uuid,uuid) RENAME TO claim_scoped_preparation;
REVOKE ALL ON FUNCTION harniqo.claim_scoped_preparation(uuid,uuid,uuid,uuid) FROM harniqo_provisioner;
CREATE FUNCTION harniqo.claim_preparation(org uuid,proj uuid,target uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb; p harniqo.deployment_preparations; h harniqo.vm_preparation_hosts; reason text;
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
      SELECT idx INTO p.vm_slot FROM generate_series(1,h.slots) idx WHERE NOT EXISTS(
        SELECT FROM harniqo.deployment_preparations held WHERE held.vm_runner_id=h.runner_id AND held.vm_slot=idx
          AND held.state<>'cleaned') ORDER BY idx LIMIT 1;
      IF NOT FOUND THEN reason:='capacity_unavailable';
      ELSE UPDATE harniqo.deployment_preparations SET vm_slot=p.vm_slot WHERE preparation_id=p.preparation_id; END IF;
    END IF;
    IF reason IS NOT NULL THEN
      UPDATE harniqo.deployment_preparations SET state='failed',diagnostic_code=reason,revision=revision+1,
        lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp()
        WHERE preparation_id=p.preparation_id;
      RETURN NULL;
    END IF;
  END IF;
  RETURN result||jsonb_build_object('vm',h.pins||jsonb_build_object('slot',p.vm_slot,'resource_id',p.preparation_id,
    'template_id','managed-'||p.preparation_id::text));
END $$;

-- Only the leased provisioner can install the slot receipt, atomically with
-- the existing personal Session transition. Preserve the old worker path.
ALTER FUNCTION harniqo.advance_preparation(uuid,uuid,text,text) RENAME TO advance_scoped_preparation;
REVOKE ALL ON FUNCTION harniqo.advance_scoped_preparation(uuid,uuid,text,text) FROM harniqo_provisioner;
CREATE FUNCTION harniqo.advance_preparation(id uuid,token uuid,action text,diagnostic text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF action='bind' AND EXISTS(SELECT FROM harniqo.deployment_preparations WHERE preparation_id=id AND vm_runner_id IS NOT NULL)
    THEN RETURN false; END IF;
  RETURN harniqo.advance_scoped_preparation(id,token,action,diagnostic);
END $$;

CREATE FUNCTION harniqo.bind_prepared_vm(id uuid,token uuid,receipt jsonb) RETURNS boolean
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
  INSERT INTO harniqo.workspace_model_gateways AS g(resource_id,gateway_login,max_requests,max_request_tokens,max_output_tokens)
    VALUES(p.preparation_id,'harniqo_model_gateway',(limits->>'max_requests')::int,
      (limits->>'max_request_tokens')::int,(limits->>'max_output_tokens')::int)
    ON CONFLICT(resource_id) DO UPDATE SET gateway_login=EXCLUDED.gateway_login
      WHERE (g.gateway_login,g.max_requests,g.max_request_tokens,g.max_output_tokens)=
        (EXCLUDED.gateway_login,EXCLUDED.max_requests,EXCLUDED.max_request_tokens,EXCLUDED.max_output_tokens);
  IF NOT FOUND THEN RAISE EXCEPTION 'vm_gateway_conflict' USING ERRCODE='HQ409'; END IF;
  RETURN true;
END $$;

-- A validated cold offer is the VM readiness proof. It cannot make a managed
-- target available before the ready transition or after draining begins.
ALTER FUNCTION harniqo.runner_route_ready(harniqo.runner_routes) RENAME TO runner_route_proven;
CREATE FUNCTION harniqo.runner_route_ready(route harniqo.runner_routes) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT harniqo.runner_route_proven(route) AND NOT EXISTS(SELECT FROM harniqo.deployment_preparations p
    WHERE p.session_id=route.session_id AND p.state<>'ready')
$$;
ALTER FUNCTION harniqo.preparation_proven(harniqo.deployment_preparations) RENAME TO dedicated_preparation_proven;
CREATE FUNCTION harniqo.preparation_proven(p harniqo.deployment_preparations) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN p.vm_runner_id IS NULL THEN harniqo.dedicated_preparation_proven(p)
   ELSE EXISTS(SELECT FROM harniqo.runner_routes rr JOIN harniqo.runner_vm_slots s USING(route_id)
    JOIN harniqo.hermes_execution_bindings b ON b.runtime_instance_id=rr.runtime_instance_id
    WHERE (rr.session_id,rr.runtime_instance_id,s.runner_id,s.resource_id,s.workspace_id,rr.platform_epoch)=
      (p.session_id,p.runtime_instance_id,p.vm_runner_id,p.preparation_id,p.workspace_id,p.platform_epoch)
      AND b.enabled AND harniqo.runner_route_proven(rr)) END
$$;
REVOKE ALL ON FUNCTION harniqo.runner_route_ready(harniqo.runner_routes),harniqo.preparation_proven(harniqo.deployment_preparations),
  harniqo.claim_preparation(uuid,uuid,uuid,uuid),harniqo.advance_preparation(uuid,uuid,text,text),
  harniqo.bind_prepared_vm(uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.claim_preparation(uuid,uuid,uuid,uuid),harniqo.advance_preparation(uuid,uuid,text,text),
  harniqo.bind_prepared_vm(uuid,uuid,jsonb) TO harniqo_provisioner;
