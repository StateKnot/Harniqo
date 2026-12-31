-- A platform operator can offer a pinned, identity-bound external connector
-- without granting execution. The manager confirms the exact release. An
-- ordinary resume, even from an older desktop, cannot perform this transition.
ALTER TABLE harniqo.deployment_admissions ADD COLUMN connection_pending boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT connection_pending OR mode='draining');
ALTER TABLE harniqo.deployment_admission_commands ADD COLUMN connected_release_id uuid
  REFERENCES harniqo.runtime_releases(id);
CREATE UNIQUE INDEX one_external_confirmation ON harniqo.deployment_admission_commands
  (organization_id,project_id,deployment_id) WHERE connected_release_id IS NOT NULL;

-- Only project managers can inspect this projection. Return no other
-- member's identifiers, service address, upstream session or credentials.
CREATE FUNCTION harniqo.external_connection(proj uuid,dep uuid,epoch uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object(
    'pending',a.connection_pending,'assigned_to_me',t.principal_id=m.principal_id,
    'harness',t.harness,'harness_version',c.manifest->>'harness_version',
    'adapter_version',c.manifest->>'adapter_version','license',c.manifest->>'license',
    'image_digest',c.manifest->>'image_digest','stage',c.manifest->>'stage',
    'missing',policy.missing,'status',CASE
      WHEN c.retired_at IS NOT NULL OR c.manifest->>'stage'='incompatible'
        OR c.manifest->>'harness' IS DISTINCT FROM t.harness
        OR c.manifest->>'harness_release_id' IS DISTINCT FROM b.harness_release_id::text
        OR cardinality(policy.missing)>0 THEN 'incompatible'
      WHEN NOT (t.enabled AND b.enabled AND member.can_read AND member.can_submit) THEN 'disabled'
      WHEN b.platform_epoch=epoch AND b.ready_until>clock_timestamp() THEN 'ready'
      ELSE 'offline' END)
  FROM harniqo.external_deployments x
  JOIN harniqo.deployment_admissions a USING(organization_id,project_id,deployment_id)
  JOIN harniqo.run_targets t USING(organization_id,project_id,deployment_id,deployment_revision_id,session_id)
  JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,execution_target_id,deployment_revision_id,workspace_id)
  JOIN harniqo.runtime_releases c ON c.id=x.release_id
  JOIN harniqo.project_memberships member ON (member.organization_id,member.project_id,member.principal_id)=
    (t.organization_id,t.project_id,t.principal_id)
  JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=
    (x.organization_id,proj,nullif(current_setting('app.principal_id',true),'')::uuid)
  CROSS JOIN LATERAL (
    SELECT ARRAY(SELECT DISTINCT f FROM unnest(a.required_features || ARRAY['new_session'] ||
      CASE WHEN t.output_approval THEN ARRAY['tool_approval'] ELSE '{}'::text[] END ||
      CASE WHEN t.output_approval AND t.harness='octop' THEN ARRAY['files'] ELSE '{}'::text[] END) f
      WHERE f IN ('workspace_memory','mcp_tools')
        OR (f='tool_approval' AND NOT t.output_approval AND t.harness IN ('openclaw','opencode','octop'))
        OR cardinality(harniqo.missing_features(c.manifest,ARRAY[f],t.accepts_files))>0 ORDER BY f) AS missing
  ) policy
  WHERE (x.organization_id,x.project_id,x.deployment_id)=
    (nullif(current_setting('app.organization_id',true),'')::uuid,proj,dep)
    AND m.can_read AND m.can_manage_deployments
$$;
REVOKE ALL ON FUNCTION harniqo.external_connection(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.external_connection(uuid,uuid,uuid) TO harniqo_control;

CREATE FUNCTION harniqo.set_deployment_admission(p_project uuid,p_deployment uuid,p_key text,p_mode text,p_expected bigint,
    connect_release uuid,epoch uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
    org uuid := nullif(current_setting('app.organization_id',true),'')::uuid;
    actor uuid := nullif(current_setting('app.principal_id',true),'')::uuid;
    prior harniqo.deployment_admission_commands%ROWTYPE;
    admission harniqo.deployment_admissions%ROWTYPE;
    previous text;
    connection jsonb;
BEGIN
    IF (connect_release IS NOT NULL AND (epoch IS NULL OR p_mode<>'accepting')) OR p_key IS NULL OR p_key !~ '^[A-Za-z0-9._:-]{16,128}$' OR p_mode IS NULL OR p_mode NOT IN ('accepting','draining')
        OR p_expected IS NULL OR p_expected NOT BETWEEN 1 AND 9007199254740991 THEN
        RETURN jsonb_build_object('error','VALIDATION_FAILED');
    END IF;
    -- Revocation and mutation have a defined order, including idempotent replay.
    PERFORM FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=(org,p_project,actor)
        AND m.can_read AND m.can_manage_deployments FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','FORBIDDEN'); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('deployment_admission',org,p_project,actor,p_key)::text,0));
    SELECT * INTO prior FROM harniqo.deployment_admission_commands c
        WHERE (c.organization_id,c.project_id,c.principal_id,c.idempotency_key)=(org,p_project,actor,p_key);
    IF FOUND THEN
        IF (prior.deployment_id,prior.mode,prior.expected_revision,prior.connected_release_id)
            IS DISTINCT FROM (p_deployment,p_mode,p_expected,connect_release) THEN
            RETURN jsonb_build_object('error','IDEMPOTENCY_CONFLICT');
        END IF;
        RETURN jsonb_build_object('deployment_id',prior.deployment_id,'mode',prior.mode,'revision',prior.revision,'can_manage',true);
    END IF;
    SELECT * INTO admission FROM harniqo.deployment_admissions a
        WHERE (a.organization_id,a.project_id,a.deployment_id)=(org,p_project,p_deployment) FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','NOT_FOUND'); END IF;
    IF admission.revision <> p_expected THEN RETURN jsonb_build_object('error','REVISION_CONFLICT'); END IF;
    IF connect_release IS NOT NULL THEN
        IF NOT admission.connection_pending THEN RETURN '{"error":"REVISION_CONFLICT"}'; END IF;
        -- Keep the execution identity, capability evidence and current grant
        -- fixed while checking the live mTLS worker lease under the admission lock.
        PERFORM FROM harniqo.external_deployments x
          JOIN harniqo.run_targets t USING(organization_id,project_id,deployment_id,session_id,deployment_revision_id)
          JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,execution_target_id,deployment_revision_id,workspace_id)
          JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
          JOIN harniqo.runtime_releases c ON c.id=x.release_id
          WHERE (x.organization_id,x.project_id,x.deployment_id,x.release_id)=(org,p_project,p_deployment,connect_release)
          FOR SHARE OF t,b,m,c;
        IF NOT FOUND THEN RETURN '{"error":"REVISION_CONFLICT"}'; END IF;
        connection:=harniqo.external_connection(p_project,p_deployment,epoch);
        IF connection->>'status'='incompatible' THEN RETURN '{"error":"CAPABILITY_UNSUPPORTED"}'; END IF;
        IF connection->>'status' IS DISTINCT FROM 'ready' THEN RETURN '{"error":"CONFIGURATION_UNAVAILABLE"}'; END IF;
    ELSIF admission.connection_pending AND p_mode='accepting' THEN
        RETURN '{"error":"REVISION_CONFLICT"}';
    END IF;
    previous := admission.mode;
    IF previous <> p_mode THEN
        UPDATE harniqo.deployment_admissions a SET mode=p_mode, revision=a.revision+1, connection_pending=false
            WHERE (a.organization_id,a.project_id,a.deployment_id)=(org,p_project,p_deployment) RETURNING * INTO admission;
    END IF;
    INSERT INTO harniqo.deployment_admission_commands
        (organization_id,project_id,principal_id,deployment_id,idempotency_key,expected_revision,previous_mode,mode,revision,connected_release_id)
        VALUES (org,p_project,actor,p_deployment,p_key,p_expected,previous,admission.mode,admission.revision,connect_release);
    RETURN jsonb_build_object('deployment_id',p_deployment,'mode',admission.mode,'revision',admission.revision,'can_manage',true);
END
$function$;
REVOKE ALL ON FUNCTION harniqo.set_deployment_admission(uuid,uuid,text,text,bigint,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.set_deployment_admission(uuid,uuid,text,text,bigint,uuid,uuid) TO harniqo_control;

CREATE OR REPLACE FUNCTION harniqo.set_deployment_admission(p_project uuid,p_deployment uuid,p_key text,p_mode text,p_expected bigint)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT harniqo.set_deployment_admission(p_project,p_deployment,p_key,p_mode,p_expected,NULL,NULL)
$$;
