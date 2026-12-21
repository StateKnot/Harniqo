-- An operator may pin the effective model and resource policy of a pre-bound
-- service. A desktop cannot declare those facts or change a published profile.
CREATE TABLE harniqo.comparison_profiles (
  session_id uuid PRIMARY KEY REFERENCES harniqo.run_targets(session_id),
  configuration_revision_id uuid NOT NULL,
  release_id uuid NOT NULL REFERENCES harniqo.runtime_releases(id),
  profile jsonb NOT NULL CHECK(jsonb_typeof(profile)='object')
);
REVOKE ALL ON harniqo.comparison_profiles FROM PUBLIC;

CREATE TABLE harniqo.comparisons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  request_key text NOT NULL, plan jsonb NOT NULL,
  input_snapshot_id uuid GENERATED ALWAYS AS ((plan#>>'{draft,input_snapshot_id}')::uuid) STORED,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE(organization_id,project_id,principal_id,request_key),
  FOREIGN KEY(organization_id,project_id,principal_id) REFERENCES harniqo.project_memberships,
  FOREIGN KEY(organization_id,project_id,principal_id,input_snapshot_id) REFERENCES harniqo.input_snapshots,
  CHECK ((plan->>'organization_id'=organization_id::text AND plan->>'project_id'=project_id::text
    AND plan->'blockers'='[]'::jsonb AND plan->>'snapshot_sha256' ~ '^[0-9a-f]{64}$') IS TRUE)
);
CREATE INDEX comparison_project_page ON harniqo.comparisons(organization_id,project_id,created_at DESC,id DESC);
ALTER TABLE harniqo.comparisons ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.comparisons FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.comparisons TO CURRENT_USER USING(true);
CREATE POLICY project_read ON harniqo.comparisons FOR SELECT TO harniqo_control USING (
  organization_id=current_setting('app.organization_id')::uuid AND EXISTS (
    SELECT FROM harniqo.project_memberships m WHERE m.organization_id=comparisons.organization_id
      AND m.project_id=comparisons.project_id AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read));
CREATE POLICY project_create ON harniqo.comparisons FOR INSERT TO harniqo_control WITH CHECK (
  organization_id=current_setting('app.organization_id')::uuid AND principal_id=current_setting('app.principal_id')::uuid
  AND EXISTS (SELECT FROM harniqo.project_memberships m WHERE m.organization_id=comparisons.organization_id
    AND m.project_id=comparisons.project_id AND m.principal_id=comparisons.principal_id AND m.can_submit));
GRANT SELECT,INSERT ON harniqo.comparisons TO harniqo_control;

-- Project members may inspect a resolved candidate, never the secret reference
-- or another member's binding. Snapshot and policy are re-read on create.
CREATE FUNCTION harniqo.comparison_source(pid uuid,sid uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; r harniqo.deployment_configuration_revisions; caps jsonb; rel jsonb;
  spec jsonb; observed jsonb; price uuid; scope_hash text; disabled text[]; mode text;
BEGIN
  SELECT rt.* INTO t FROM harniqo.run_targets rt JOIN harniqo.project_memberships m
    USING(organization_id,project_id,principal_id)
    WHERE rt.organization_id=current_setting('app.organization_id')::uuid AND rt.project_id=pid
      AND rt.principal_id=current_setting('app.principal_id')::uuid AND rt.session_id=sid
      AND rt.enabled AND NOT rt.is_branch AND m.can_submit AND m.can_read FOR SHARE OF rt,m;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM harniqo.hermes_execution_bindings b WHERE
    (b.organization_id,b.project_id,b.principal_id,b.workspace_id,b.execution_target_id,b.deployment_revision_id,b.platform_epoch)=
    (t.organization_id,pid,t.principal_id,t.workspace_id,t.execution_target_id,t.deployment_revision_id,epoch)
    AND b.enabled) THEN RETURN '{"error":"CONFIGURATION_UNAVAILABLE"}'; END IF;
  SELECT a.mode INTO mode FROM harniqo.deployment_admissions a WHERE (a.organization_id,a.project_id,a.deployment_id)=
    (t.organization_id,pid,t.deployment_id) FOR SHARE;
  IF mode IS DISTINCT FROM 'accepting' THEN RETURN '{"error":"DEPLOYMENT_DRAINING"}'; END IF;
  caps:=harniqo.member_session_capabilities(pid,sid);
  rel:=caps->'release';
  IF rel->>'id' IS NULL THEN RETURN '{"error":"CAPABILITY_UNSUPPORTED"}'; END IF;
  SELECT d.* INTO r FROM harniqo.deployment_configuration_revisions d
    JOIN harniqo.deployment_configuration_state h USING(organization_id,project_id,deployment_id)
    WHERE (d.organization_id,d.project_id,d.deployment_id,d.deployment_revision_id,d.configuration_revision_id)=
      (t.organization_id,pid,t.deployment_id,t.deployment_revision_id,t.configuration_revision_id)
      AND h.published_deployment_revision_id=d.deployment_revision_id FOR SHARE OF h;
  IF FOUND THEN
    spec:=r.snapshot-'secret_ref';
  ELSIF NOT EXISTS(SELECT FROM harniqo.deployment_configuration_revisions WHERE deployment_revision_id=t.deployment_revision_id) THEN
    SELECT p.profile INTO spec FROM harniqo.comparison_profiles p WHERE p.session_id=sid
      AND p.configuration_revision_id=t.configuration_revision_id AND p.release_id=(rel->>'id')::uuid;
  END IF;
  IF spec IS NULL THEN RETURN '{"error":"CONFIGURATION_UNAVAILABLE"}'; END IF;
  SELECT c.price_version INTO price FROM harniqo.deployment_rate_cards c
    WHERE c.deployment_revision_id=t.deployment_revision_id ORDER BY c.ordinal DESC LIMIT 1;
  SELECT h.pins INTO observed FROM harniqo.vm_preparation_hosts h WHERE
    (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)=(t.organization_id,pid,t.execution_target_id,epoch);
  scope_hash:=encode(sha256(convert_to(jsonb_build_array(t.execution_target_id,rel->>'profile',observed)::text,'UTF8')),'hex');
  disabled:=ARRAY(SELECT DISTINCT f FROM jsonb_array_elements_text(coalesce(caps->'disabled_by_policy','[]')) f ORDER BY f);
  RETURN jsonb_build_object('missing',caps->'missing','budget',t.budget_policy_id,'files',t.accepts_files,
    'candidate',jsonb_build_object(
      'session_id',sid,'deployment_id',t.deployment_id,'name',t.deployment_name,
      'deployment_revision_id',t.deployment_revision_id,'configuration_revision_id',t.configuration_revision_id,
      'configuration_sha256',coalesce(r.configuration_sha256,encode(sha256(convert_to(spec::text,'UTF8')),'hex')),
      'execution_target_id',t.execution_target_id,'release_id',rel->'id','harness',rel->'harness',
      'harness_release_id',rel->'harness_release_id','adapter_release_id',rel->'adapter_release_id',
      'harness_version',rel->'harness_version','adapter_version',rel->'adapter_version','image_digest',rel->'image_digest',
      'integration_mode',rel->'integration_mode','profile',rel->'profile','stage',rel->'stage','stop_guarantee',rel->'stop_guarantee',
      'model',spec->'model','endpoint_ref',spec->'endpoint_ref','limits',spec->'limits','tool_policy',spec->'tool_policy',
      'memory_policy',coalesce(spec->>'memory_policy','disabled'),'skills',coalesce(spec->'skills','[]'),'mcp',spec->'mcp',
      'environment_sha256',coalesce(spec->>'environment_sha256',scope_hash),
      'network_sha256',coalesce(spec->>'network_sha256',scope_hash),
      'parameters_sha256',coalesce(spec->>'parameters_sha256',
        encode(sha256(convert_to(jsonb_build_array('runtime_defaults',rel->>'image_digest',rel->>'adapter_release_id')::text,'UTF8')),'hex')),
      'rate_version',price,'approval_enabled',coalesce(spec#>>'{tool_policy,write_output}'='approval',t.output_approval)
        AND (t.harness='hermes' OR t.output_approval),
      'capabilities',ARRAY(SELECT k FROM jsonb_each(rel->'features') e(k,v) WHERE v->>'status'='supported'
        AND NOT k=ANY(disabled) ORDER BY k),'required_capabilities',caps->'required_capabilities','disabled_by_policy',disabled));
END $$;

CREATE FUNCTION harniqo.comparison_budget(pid uuid,n integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('budget_policy_id',b.budget_policy_id,'concurrent_limit',b.concurrent_limit,
    'run_limit',b.run_limit,'planned_runs',n,'spend',CASE WHEN a.revision_id IS NOT NULL THEN jsonb_build_object(
      'revision_id',a.revision_id,'currency',a.currency,'amount_limit',trim_scale(v.amount_limit)::text,
      'per_run_hold',trim_scale(v.per_run_hold)::text,'planned_hold',trim_scale(v.per_run_hold*n)::text) END)
    FROM harniqo.workbench_project_budgets b JOIN harniqo.project_memberships m USING(organization_id,project_id)
    LEFT JOIN harniqo.project_spend_accounts a USING(organization_id,project_id)
    LEFT JOIN harniqo.project_spend_revisions v ON v.revision_id=a.revision_id
    WHERE b.organization_id=current_setting('app.organization_id')::uuid AND b.project_id=pid
      AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_submit AND n BETWEEN 2 AND 16
$$;
REVOKE ALL ON FUNCTION harniqo.comparison_source(uuid,uuid,uuid),harniqo.comparison_budget(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.comparison_source(uuid,uuid,uuid),harniqo.comparison_budget(uuid,integer) TO harniqo_control;
