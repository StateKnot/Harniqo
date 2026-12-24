-- One login can read only the currently delegated scope of explicitly installed
-- slots. Keep connection credentials and the upstream provider key outside the VM.
CREATE TABLE harniqo.workspace_model_gateways (
    resource_id uuid PRIMARY KEY REFERENCES harniqo.runner_vm_slots(resource_id),
    gateway_login name NOT NULL
);
REVOKE ALL ON harniqo.workspace_model_gateways FROM PUBLIC;

CREATE FUNCTION harniqo.current_workspace_model(resource uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT jsonb_build_object(
      'organizationId',r.organization_id,'workspaceId',r.workspace_id,'runId',r.id,
      'attemptId',a.attempt_id,'runtimeInstanceId',route.runtime_instance_id,'platformEpoch',h.platform_epoch,
      'leaseGeneration',h.lease_generation,'configurationSha256',r.configuration_sha256,
      'model',v.snapshot->>'model','endpointRef',v.snapshot->>'endpoint_ref','secretRef',v.snapshot->>'secret_ref',
      'expiresAtMs',floor(extract(epoch FROM least(a.expires_at,reg.certificate_expires_at,to_timestamp((a.vm_current->>'expires_at')::bigint)))*1000)::bigint)
    FROM harniqo.workspace_model_gateways gw
    JOIN harniqo.runner_vm_slots slot USING(resource_id)
    JOIN harniqo.runner_routes route USING(route_id)
    JOIN harniqo.runner_assignments a ON a.route_id=slot.route_id AND a.resource_identity=slot.resource_id
      AND a.runner_id=slot.runner_id
    JOIN harniqo.runner_registrations reg ON reg.runner_id=slot.runner_id
    JOIN harniqo.runs r ON r.id=a.run_id AND r.active_attempt_id=a.attempt_id
    JOIN harniqo.hermes_attempts h ON h.attempt_id=a.attempt_id AND h.released_at IS NULL
    JOIN harniqo.deployment_configuration_revisions v ON v.deployment_revision_id=r.deployment_revision_id
    WHERE gw.gateway_login=session_user AND slot.resource_id=resource AND a.terminal_result IS NULL
      AND a.vm_stop IS NULL AND a.vm_launch IS NOT NULL AND a.expires_at>clock_timestamp()
      AND reg.revoked_at IS NULL AND reg.certificate_expires_at>clock_timestamp()
      AND r.state IN ('provisioning','running') AND harniqo.runner_execution_allowed(r)
$$;
REVOKE ALL ON FUNCTION harniqo.current_workspace_model(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA harniqo TO harniqo_model_gateway;
GRANT EXECUTE ON FUNCTION harniqo.current_workspace_model(uuid) TO harniqo_model_gateway;
