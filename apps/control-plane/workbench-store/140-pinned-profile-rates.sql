-- A pre-bound root has an immutable comparison profile but no published
-- configuration revision. Preserve the managed FK for every existing card.
-- Use the session as well as the revision: unrelated roots can reuse a UUID.
ALTER TABLE harniqo.run_targets ADD CONSTRAINT rate_profile_target
    UNIQUE (organization_id,project_id,deployment_id,deployment_revision_id,session_id);

DO $$
DECLARE old_fk name;
BEGIN
    -- Migration 029 used a generated (potentially truncated) constraint name.
    SELECT conname INTO STRICT old_fk FROM pg_catalog.pg_constraint
    WHERE conrelid='harniqo.deployment_rate_cards'::regclass AND contype='f'
      AND confrelid='harniqo.deployment_configuration_revisions'::regclass;
    EXECUTE format('ALTER TABLE harniqo.deployment_rate_cards DROP CONSTRAINT %I',old_fk);
END $$;

ALTER TABLE harniqo.deployment_rate_cards
    ADD COLUMN profile_session_id uuid REFERENCES harniqo.comparison_profiles(session_id),
    ADD COLUMN managed_revision_id uuid GENERATED ALWAYS AS
      (CASE WHEN profile_session_id IS NULL THEN deployment_revision_id END) STORED,
    ADD CONSTRAINT managed_card_target FOREIGN KEY
      (organization_id,project_id,deployment_id,managed_revision_id)
      REFERENCES harniqo.deployment_configuration_revisions
      (organization_id,project_id,deployment_id,deployment_revision_id),
    ADD CONSTRAINT pinned_card_target FOREIGN KEY
      (organization_id,project_id,deployment_id,deployment_revision_id,profile_session_id)
      REFERENCES harniqo.run_targets
      (organization_id,project_id,deployment_id,deployment_revision_id,session_id);

-- Select the head including a withdrawal. A withdrawn version must still
-- change a plan's identity, but must never revive an older price.
CREATE FUNCTION harniqo.rate_head(org uuid,pid uuid,deployment uuid,revision uuid,root uuid)
RETURNS SETOF harniqo.deployment_rate_cards LANGUAGE sql STABLE ROWS 1
SET search_path=pg_catalog,pg_temp AS $$
    SELECT * FROM harniqo.deployment_rate_cards c
    WHERE (c.organization_id,c.project_id,c.deployment_id,c.deployment_revision_id)=(org,pid,deployment,revision)
      AND c.profile_session_id IS NOT DISTINCT FROM root
    ORDER BY c.ordinal DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION harniqo.rate_head(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC;

-- A trial, comparison, or branch uses its source root's rates only for
-- the exact pinned configuration and release. No client-supplied model.
CREATE OR REPLACE FUNCTION harniqo.freeze_run_rates() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    INSERT INTO harniqo.run_rate_snapshots
        (organization_id,project_id,principal_id,run_id,price_version,model,
         currency,input_per_million,output_per_million,environment_per_second)
    SELECT r.organization_id,r.project_id,r.principal_id,r.id,card.price_version,
        coalesce(c.snapshot,p.profile)->>'model',card.currency,card.input_per_million,
        card.output_per_million,card.environment_per_second
    FROM harniqo.runs r JOIN harniqo.run_targets t ON t.session_id=r.session_id
    LEFT JOIN harniqo.deployment_configuration_revisions c
      ON (c.organization_id,c.project_id,c.deployment_id,c.deployment_revision_id,c.configuration_revision_id)=
         (r.organization_id,r.project_id,t.deployment_id,r.deployment_revision_id,r.configuration_revision_id)
    LEFT JOIN harniqo.comparison_workspaces w ON w.session_id=r.session_id
    LEFT JOIN harniqo.session_branches b ON b.session_id=r.session_id
    LEFT JOIN harniqo.comparison_profiles p ON c.deployment_revision_id IS NULL
      AND p.session_id=coalesce(w.root_id,b.target_session_id,r.session_id)
      AND p.configuration_revision_id=r.configuration_revision_id AND p.release_id=r.runtime_release_id
    JOIN LATERAL harniqo.rate_head(r.organization_id,r.project_id,t.deployment_id,
      r.deployment_revision_id,p.session_id) card ON card.currency IS NOT NULL
    WHERE r.id=NEW.run_id AND (c.deployment_revision_id IS NOT NULL OR p.session_id IS NOT NULL);
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION harniqo.comparison_source(pid uuid,sid uuid,epoch uuid) RETURNS jsonb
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
  SELECT c.price_version INTO price FROM harniqo.rate_head(t.organization_id,pid,t.deployment_id,
    t.deployment_revision_id,CASE WHEN r.deployment_revision_id IS NULL THEN sid END) c;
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
