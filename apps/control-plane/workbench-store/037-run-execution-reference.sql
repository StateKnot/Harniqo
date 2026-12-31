-- Only the native receipt can establish a native Run. A prepared Session
-- alone proves neither dispatch nor successful recovery.
CREATE FUNCTION harniqo.run_execution_reference(p_run uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('attempt_id',h.attempt_id,'native_run_id',h.native_run_id))
    FROM harniqo.runs r
    JOIN harniqo.hermes_attempts h
      ON (h.organization_id,h.project_id,h.principal_id,h.run_id,h.workspace_id,h.deployment_revision_id)
       = (r.organization_id,r.project_id,r.principal_id,r.id,r.workspace_id,r.deployment_revision_id)
    JOIN harniqo.project_memberships m
      ON (m.organization_id,m.project_id,m.principal_id)=(r.organization_id,r.project_id,r.principal_id)
    WHERE r.id=p_run AND m.can_read
      AND r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND r.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
      AND (r.active_attempt_id IS NULL OR r.active_attempt_id=h.attempt_id)
      AND (h.native_run_id IS NULL OR r.native_session @> jsonb_build_object(
        'native_id',h.native_session_id,'runtime_instance_id',h.runtime_instance_id,
        'instance_generation',h.instance_generation,'harness_release_id',h.harness_release_id,'workspace_id',h.workspace_id))
$$;
REVOKE ALL ON FUNCTION harniqo.run_execution_reference(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.run_execution_reference(uuid) TO harniqo_control;
