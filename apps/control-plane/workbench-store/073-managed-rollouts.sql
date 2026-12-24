-- Managed replacements are durable jobs. The admission row serializes submissions,
-- publication, preparation binding and these transitions for a single deployment.
CREATE TABLE harniqo.deployment_rollouts (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, deployment_id uuid NOT NULL,
  requested_by uuid NOT NULL, platform_epoch uuid NOT NULL,
  source_id uuid NOT NULL, draft_revision bigint NOT NULL, option_id uuid NOT NULL, digest text NOT NULL,
  rollback_id uuid, target_id uuid, requires_data_check boolean NOT NULL,
  state text NOT NULL CHECK (state IN ('draining','awaiting_data','preparing','completed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(organization_id,project_id,deployment_id,source_id) REFERENCES harniqo.deployment_configuration_revisions,
  FOREIGN KEY(organization_id,project_id,deployment_id,rollback_id) REFERENCES harniqo.deployment_configuration_revisions,
  FOREIGN KEY(organization_id,project_id,deployment_id,target_id) REFERENCES harniqo.deployment_configuration_revisions,
  FOREIGN KEY(organization_id,project_id,deployment_id,option_id) REFERENCES harniqo.deployment_configuration_options
);
CREATE INDEX rollout_history ON harniqo.deployment_rollouts(organization_id,project_id,deployment_id,seq DESC);
CREATE UNIQUE INDEX one_rollout ON harniqo.deployment_rollouts(organization_id,project_id,deployment_id)
  WHERE state NOT IN ('completed','cancelled');
CREATE TABLE harniqo.rollout_commands (
  organization_id uuid NOT NULL,project_id uuid NOT NULL,principal_id uuid NOT NULL,command_key text NOT NULL,
  job_id uuid NOT NULL REFERENCES harniqo.deployment_rollouts(id),request jsonb NOT NULL,receipt jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,project_id,principal_id,command_key)
);
-- Only the operator may attach independent data compatibility/restore evidence.
CREATE TABLE harniqo.rollout_data_checks (
  job_id uuid PRIMARY KEY REFERENCES harniqo.deployment_rollouts(id),
  source_id uuid NOT NULL, target_sha256 text NOT NULL CHECK(target_sha256 ~ '^[0-9a-f]{64}$'),
  platform_epoch uuid NOT NULL, procedure text NOT NULL CHECK(procedure IN ('compatible','migration','restore')),
  report_sha256 text NOT NULL CHECK(report_sha256 ~ '^[0-9a-f]{64}$'),
  backup_sha256 text CHECK(backup_sha256 ~ '^[0-9a-f]{64}$'),
  checked_by name NOT NULL DEFAULT session_user, checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK(procedure='compatible' OR backup_sha256 IS NOT NULL)
);
REVOKE ALL ON harniqo.deployment_rollouts,harniqo.rollout_commands,harniqo.rollout_data_checks
  FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_provisioner;

CREATE FUNCTION harniqo.guard_rollout() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j harniqo.deployment_rollouts;
BEGIN
  SELECT * INTO j FROM harniqo.deployment_rollouts WHERE
    (organization_id,project_id,deployment_id)=(NEW.organization_id,NEW.project_id,NEW.deployment_id)
    AND state NOT IN ('completed','cancelled');
  IF TG_TABLE_NAME='deployment_configuration_revisions' THEN
    IF NOT EXISTS(SELECT FROM harniqo.deployment_configuration_state WHERE
      (organization_id,project_id,deployment_id)=(NEW.organization_id,NEW.project_id,NEW.deployment_id)
      AND published_deployment_revision_id IS NOT NULL) THEN RETURN NEW; END IF;
    IF j.state='preparing' AND j.target_id IS NULL AND j.option_id=NEW.option_id
      AND j.digest=NEW.configuration_sha256 THEN RETURN NEW; END IF;
  ELSIF j.id IS NULL THEN RETURN NEW;
  ELSIF TG_TABLE_NAME='deployment_admissions' THEN
    IF NEW.mode='draining' THEN RETURN NEW; END IF;
  ELSIF j.state='preparing' AND j.target_id IS NULL AND NEW.revision=j.draft_revision+1
    AND NEW.draft_option_id IS NULL THEN RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='ROLLOUT_CONFLICT';
END $$;
REVOKE ALL ON FUNCTION harniqo.guard_rollout() FROM PUBLIC;
CREATE TRIGGER require_rollout BEFORE INSERT ON harniqo.deployment_configuration_revisions
  FOR EACH ROW EXECUTE FUNCTION harniqo.guard_rollout();
CREATE TRIGGER freeze_draft BEFORE UPDATE ON harniqo.deployment_configuration_state
  FOR EACH ROW EXECUTE FUNCTION harniqo.guard_rollout();
CREATE TRIGGER hold_drain BEFORE UPDATE OF mode ON harniqo.deployment_admissions
  FOR EACH ROW EXECUTE FUNCTION harniqo.guard_rollout();

CREATE FUNCTION harniqo.rollout_status(proj uuid,dep uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; problem text:=harniqo.configuration_read_access(proj,dep);
  j harniqo.deployment_rollouts; r harniqo.deployment_configuration_revisions;
  members integer:=0; ready integer:=0; result jsonb:=jsonb_build_object('deployment_id',dep);
BEGIN
  IF problem IS NOT NULL THEN RETURN jsonb_build_object('error',problem); END IF;
  SELECT * INTO j FROM harniqo.deployment_rollouts WHERE (organization_id,project_id,deployment_id)=(org,proj,dep)
    ORDER BY seq DESC LIMIT 1;
  IF NOT FOUND THEN RETURN result||'{"job":null}'::jsonb; END IF;
  SELECT * INTO r FROM harniqo.deployment_configuration_revisions WHERE deployment_revision_id=j.target_id;
  SELECT count(*),count(b.session_id) INTO members,ready FROM harniqo.run_targets t
    JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    LEFT JOIN harniqo.ready_configuration_targets(org,proj,dep,j.target_id,r.configuration_revision_id,j.digest,epoch) b
      ON b.session_id=t.session_id
    WHERE (t.organization_id,t.project_id,t.deployment_id)=(org,proj,dep)
      AND t.enabled AND NOT t.is_branch AND m.can_read AND m.can_submit;
  RETURN result||jsonb_build_object('job',jsonb_build_object(
    'id',j.id,'state',j.state,'source_revision_id',j.source_id,'option_id',j.option_id,'configuration_sha256',j.digest,
    'rollback_revision_id',j.rollback_id,'target_revision_id',j.target_id,
    'members',members,'ready_members',ready,'requires_data_check',j.requires_data_check,
    'data_checked',EXISTS(SELECT FROM harniqo.rollout_data_checks d WHERE
      (d.job_id,d.source_id,d.target_sha256,d.platform_epoch)=(j.id,j.source_id,j.digest,epoch) AND epoch=j.platform_epoch
      AND d.checked_at>=j.created_at AND (d.procedure='compatible' OR d.procedure=CASE WHEN j.rollback_id IS NULL THEN 'migration' ELSE 'restore' END))));
END $$;
REVOKE ALL ON FUNCTION harniqo.rollout_status(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.rollout_status(uuid,uuid,uuid) TO harniqo_control;

CREATE FUNCTION harniqo.change_rollout(proj uuid,dep uuid,k text,cmd jsonb,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; actor uuid:=current_setting('app.principal_id')::uuid;
  a harniqo.deployment_admissions; prior harniqo.rollout_commands; j harniqo.deployment_rollouts;
  h harniqo.deployment_configuration_state; o harniqo.deployment_configuration_options;
  src harniqo.deployment_configuration_revisions; previous uuid; result jsonb; stats jsonb; member uuid;
  conflict constant jsonb:='{"error":"REVISION_CONFLICT"}'; unavailable constant jsonb:='{"error":"CONFIGURATION_UNAVAILABLE"}';
BEGIN
  IF k IS NULL OR k !~ '^[A-Za-z0-9._:-]{16,128}$' OR epoch IS NULL OR cmd->>'action' IS NULL
    OR cmd->>'action' NOT IN ('start','advance','cancel') THEN RETURN '{"error":"VALIDATION_FAILED"}'; END IF;
  PERFORM FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(org,proj,actor)
    AND can_read AND can_manage_deployments FOR SHARE;
  IF NOT FOUND THEN RETURN '{"error":"FORBIDDEN"}'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('rollout',org,proj,actor,k)::text,0));
  SELECT * INTO prior FROM harniqo.rollout_commands WHERE
    (organization_id,project_id,principal_id,command_key)=(org,proj,actor,k);
  IF FOUND THEN
    IF prior.request<>jsonb_build_array(dep,cmd) THEN RETURN '{"error":"IDEMPOTENCY_CONFLICT"}'; END IF;
    RETURN prior.receipt;
  END IF;
  SELECT * INTO a FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=(org,proj,dep) FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"NOT_FOUND"}'; END IF;
  IF harniqo.is_external_deployment(proj,dep) THEN RETURN '{"error":"CAPABILITY_UNSUPPORTED"}'; END IF;
  SELECT * INTO h FROM harniqo.deployment_configuration_state WHERE (organization_id,project_id,deployment_id)=(org,proj,dep);
  IF h.published_deployment_revision_id IS NULL THEN RETURN unavailable; END IF;
  SELECT * INTO j FROM harniqo.deployment_rollouts WHERE (organization_id,project_id,deployment_id)=(org,proj,dep)
    AND state NOT IN ('completed','cancelled') FOR UPDATE;
  IF cmd->>'action'='start' THEN
    IF j.id IS NOT NULL OR h.revision IS DISTINCT FROM (cmd->>'expected_revision')::bigint OR h.draft_option_id IS NULL
      OR h.draft_option_id IS DISTINCT FROM (cmd->>'option_id')::uuid THEN RETURN conflict; END IF;
    SELECT * INTO STRICT src FROM harniqo.deployment_configuration_revisions WHERE deployment_revision_id=h.published_deployment_revision_id;
    SELECT * INTO o FROM harniqo.deployment_configuration_options WHERE
      (organization_id,project_id,deployment_id,option_id)=(org,proj,dep,h.draft_option_id) AND enabled FOR SHARE;
    IF NOT FOUND OR src.option_id=o.option_id THEN RETURN unavailable; END IF;
    SELECT deployment_revision_id INTO previous FROM harniqo.deployment_configuration_revisions WHERE
      (organization_id,project_id,deployment_id,option_id)=(org,proj,dep,o.option_id)
      AND snapshot=harniqo.configuration_option_snapshot(o) AND configuration_sha256=harniqo.configuration_digest(o)
      ORDER BY published_at DESC,deployment_revision_id DESC LIMIT 1;
    INSERT INTO harniqo.deployment_rollouts(organization_id,project_id,deployment_id,requested_by,platform_epoch,
      source_id,draft_revision,option_id,digest,rollback_id,requires_data_check,state)
      VALUES(org,proj,dep,actor,epoch,src.deployment_revision_id,h.revision,o.option_id,harniqo.configuration_digest(o),previous,
        (src.snapshot->>'harness_release_id',src.snapshot->>'adapter_release_id',src.snapshot->>'image_digest') IS DISTINCT FROM
        (o.harness_release_id::text,o.adapter_release_id::text,o.image_digest),'draining') RETURNING * INTO j;
    result:=harniqo.set_deployment_admission(proj,dep,gen_random_uuid()::text,'draining',a.revision);
    IF result?'error' THEN RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='DRAIN_FAILED'; END IF;
  ELSE
    IF j.id IS NULL OR j.id IS DISTINCT FROM (cmd->>'job_id')::uuid OR a.mode<>'draining'
      OR j.state IS DISTINCT FROM cmd->>'expected_state' THEN RETURN conflict; END IF;
    IF cmd->>'action'='cancel' THEN
      IF j.target_id IS NOT NULL THEN RETURN conflict; END IF;
      UPDATE harniqo.deployment_rollouts SET state='cancelled',changed_at=clock_timestamp() WHERE id=j.id;
    ELSE
      stats:=harniqo.deployment_lifecycle(proj,dep,epoch);
      IF (stats->>'active_runs')::int IS DISTINCT FROM 0 OR (stats->>'unreleased_attempts')::int IS DISTINCT FROM 0
        THEN RETURN '{"error":"DEPLOYMENT_DRAINING"}'; END IF;
      IF j.state='preparing' THEN
        stats:=harniqo.rollout_status(proj,dep,epoch)->'job';
        IF h.published_deployment_revision_id<>j.target_id OR stats->>'ready_members' IS DISTINCT FROM stats->>'members'
          THEN RETURN conflict; END IF;
        UPDATE harniqo.deployment_rollouts SET state='completed',changed_at=clock_timestamp() WHERE id=j.id;
      ELSIF j.requires_data_check AND j.state='draining' THEN
        UPDATE harniqo.deployment_rollouts SET state='awaiting_data',changed_at=clock_timestamp() WHERE id=j.id;
      ELSE
        IF j.platform_epoch<>epoch OR h.published_deployment_revision_id<>j.source_id OR h.revision<>j.draft_revision
          OR h.draft_option_id IS DISTINCT FROM j.option_id THEN RETURN conflict; END IF;
        IF j.requires_data_check AND (harniqo.rollout_status(proj,dep,epoch)#>>'{job,data_checked}') IS DISTINCT FROM 'true'
          THEN RETURN unavailable; END IF;
        -- The temporary state authorizes exactly this publication in this transaction.
        UPDATE harniqo.deployment_rollouts SET state='preparing',changed_at=clock_timestamp() WHERE id=j.id;
        PERFORM set_config('app.platform_epoch',epoch::text,true);
        result:=harniqo.change_deployment_configuration(proj,dep,gen_random_uuid()::text,'publish',j.draft_revision,NULL);
        IF result?'error' THEN RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='PUBLISH_FAILED'; END IF;
        j.target_id:=(result#>>'{published,deployment_revision_id}')::uuid;
        UPDATE harniqo.deployment_rollouts SET target_id=j.target_id WHERE id=j.id;
        FOR member IN SELECT t.principal_id FROM harniqo.run_targets t JOIN harniqo.project_memberships m
          USING(organization_id,project_id,principal_id) WHERE (t.organization_id,t.project_id,t.deployment_id)=(org,proj,dep)
            AND t.enabled AND NOT t.is_branch AND m.can_read AND m.can_submit ORDER BY t.principal_id
        LOOP
          result:=harniqo.change_preparation(proj,dep,'create',member,j.target_id,NULL,gen_random_uuid()::text,epoch);
          IF result?'error' THEN RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='PREPARATION_FAILED'; END IF;
        END LOOP;
      END IF;
    END IF;
  END IF;
  result:=harniqo.rollout_status(proj,dep,epoch);
  INSERT INTO harniqo.rollout_commands(organization_id,project_id,principal_id,command_key,job_id,request,receipt)
    VALUES(org,proj,actor,k,j.id,jsonb_build_array(dep,cmd),result);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION harniqo.change_rollout(uuid,uuid,text,jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.change_rollout(uuid,uuid,text,jsonb,uuid) TO harniqo_control;
