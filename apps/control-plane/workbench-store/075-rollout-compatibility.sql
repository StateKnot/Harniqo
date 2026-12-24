-- A release tuple can be retired and re-imported with a new catalog ID.
-- Pin both declarations as well as the immutable deployment inputs.
ALTER TABLE harniqo.rollout_data_checks ADD COLUMN subject jsonb;

CREATE FUNCTION harniqo.rollout_data_subject(job uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('organization_id',j.organization_id,'project_id',j.project_id,
    'deployment_id',j.deployment_id,'job_id',j.id,'platform_epoch',j.platform_epoch,
    'source_id',j.source_id,'source_sha256',src.configuration_sha256,'rollback_id',j.rollback_id,
    'option_id',j.option_id,'target_sha256',j.digest,'releases',pair.releases)
  FROM harniqo.deployment_rollouts j
  JOIN harniqo.deployment_configuration_state h USING(organization_id,project_id,deployment_id)
  JOIN harniqo.deployment_configuration_options o USING(organization_id,project_id,deployment_id,option_id)
  JOIN harniqo.deployment_configuration_revisions src ON src.deployment_revision_id=j.source_id
  CROSS JOIN LATERAL (
    SELECT jsonb_object_agg(side,jsonb_build_object('id',c.id,'profile',c.manifest->>'profile',
      'harness_release_id',pins->>'harness_release_id','adapter_release_id',pins->>'adapter_release_id',
      'image_digest',pins->>'image_digest')) AS releases
    FROM (VALUES ('source',src.snapshot),('target',harniqo.configuration_option_snapshot(o))) v(side,pins)
    JOIN harniqo.runtime_releases c ON c.retired_at IS NULL AND c.manifest->>'harness'='hermes'
      AND c.manifest->>'integration_mode'='managed_native' AND c.manifest->>'stage' IN ('stable','preview')
      AND (c.manifest->>'harness_release_id',c.manifest->>'adapter_release_id',c.manifest->>'image_digest')=
          (pins->>'harness_release_id',pins->>'adapter_release_id',pins->>'image_digest')
      AND c.manifest->>'profile'=CASE WHEN EXISTS(SELECT FROM harniqo.vm_preparation_hosts p
        WHERE (p.organization_id,p.project_id,p.execution_target_id,p.platform_epoch)=
          (j.organization_id,j.project_id,(pins->>'execution_target_id')::uuid,j.platform_epoch))
        THEN 'workspace_vm' ELSE 'dedicated' END
    HAVING count(*)=2
  ) pair
  WHERE j.id=job AND j.requires_data_check AND j.state='awaiting_data'
    AND (h.published_deployment_revision_id,h.draft_option_id,h.revision)=(j.source_id,j.option_id,j.draft_revision)
    AND o.enabled AND harniqo.configuration_digest(o)=j.digest
$$;
REVOKE ALL ON FUNCTION harniqo.rollout_data_subject(uuid) FROM PUBLIC;

CREATE FUNCTION harniqo.guard_rollout_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM 1 FROM harniqo.deployment_rollouts WHERE id=NEW.job_id AND state='awaiting_data'
    AND (source_id,digest,platform_epoch)=(NEW.source_id,NEW.target_sha256,NEW.platform_epoch) FOR UPDATE;
  IF NOT FOUND OR NEW.procedure<>'compatible' OR NEW.subject IS NULL
    OR NEW.subject IS DISTINCT FROM harniqo.rollout_data_subject(NEW.job_id) THEN
    RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='ROLLOUT_EVIDENCE_MISMATCH';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.guard_rollout_check() FROM PUBLIC;
CREATE TRIGGER check_rollout_evidence BEFORE INSERT ON harniqo.rollout_data_checks
  FOR EACH ROW EXECUTE FUNCTION harniqo.guard_rollout_check();
CREATE TRIGGER keep_rollout_evidence BEFORE UPDATE OR DELETE ON harniqo.rollout_data_checks
  FOR EACH ROW EXECUTE FUNCTION harniqo.keep_configuration_record();

CREATE OR REPLACE FUNCTION harniqo.rollout_status(proj uuid,dep uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb:=harniqo.rollout_snapshot(proj,dep,epoch); links jsonb; job uuid:=(result#>>'{job,id}')::uuid;
BEGIN
  IF job IS NULL THEN RETURN result; END IF;
  IF result#>>'{job,state}'='awaiting_data' AND result#>>'{job,data_checked}'='true'
    AND NOT EXISTS(SELECT FROM harniqo.rollout_data_checks d
      WHERE d.job_id=job AND d.subject=harniqo.rollout_data_subject(job)) THEN
    result:=jsonb_set(result,'{job,data_checked}','false');
  END IF;
  SELECT jsonb_strip_nulls(jsonb_build_object('recovery_of',recovery_of,'resumed_from',resumed_from))
    INTO STRICT links FROM harniqo.deployment_rollouts WHERE id=job;
  RETURN jsonb_set(result,'{job}',(result->'job')||links);
END $$;

-- Hold catalog rows through publication even when retirement races advance.
CREATE FUNCTION harniqo.lock_checked_releases() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE evidence jsonb; locked integer;
BEGIN
  SELECT subject INTO evidence FROM harniqo.rollout_data_checks WHERE job_id=OLD.id;
  PERFORM 1 FROM harniqo.runtime_releases WHERE retired_at IS NULL
    AND id IN ((evidence#>>'{releases,source,id}')::uuid,(evidence#>>'{releases,target,id}')::uuid)
    ORDER BY id FOR SHARE;
  GET DIAGNOSTICS locked=ROW_COUNT;
  IF locked<>2 OR evidence IS DISTINCT FROM harniqo.rollout_data_subject(OLD.id) THEN
    RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='ROLLOUT_EVIDENCE_MISMATCH';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.lock_checked_releases() FROM PUBLIC;
CREATE TRIGGER require_checked_releases BEFORE UPDATE OF state ON harniqo.deployment_rollouts
  FOR EACH ROW WHEN (OLD.state='awaiting_data' AND NEW.state='preparing')
  EXECUTE FUNCTION harniqo.lock_checked_releases();
