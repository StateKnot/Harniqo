-- One verified backup per incompatible rollout. Store only identifiers and
-- digests here. Archives and qualification reports stay on private storage.
ALTER TABLE harniqo.rollout_data_checks ADD COLUMN transfer jsonb;
ALTER TABLE harniqo.deployment_preparations ADD COLUMN installation jsonb,
  ADD CHECK (installation IS NULL OR vm_runner_id IS NULL);

CREATE FUNCTION harniqo.rollout_sessions(revision uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('principal_id',t.principal_id,'session_id',t.session_id,
    'workspace_id',t.workspace_id,'input_snapshot_id',t.input_snapshot_id,'runtime_instance_id',b.runtime_instance_id,
    'preparation_id',p.preparation_id) ORDER BY t.workspace_id,t.session_id),'[]'::jsonb)
  FROM harniqo.run_targets t
  LEFT JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,workspace_id,
    execution_target_id,deployment_revision_id)
  LEFT JOIN harniqo.deployment_preparations p ON p.runtime_instance_id=b.runtime_instance_id
  JOIN harniqo.deployment_configuration_revisions r ON
    (r.organization_id,r.project_id,r.deployment_id,r.deployment_revision_id)=
    (t.organization_id,t.project_id,t.deployment_id,t.deployment_revision_id)
  WHERE t.deployment_revision_id=$1
$$;
REVOKE ALL ON FUNCTION harniqo.rollout_sessions(uuid) FROM PUBLIC;

-- A previously accepted report ceases to match if the workspace list changes.
ALTER FUNCTION harniqo.rollout_data_subject(uuid) RENAME TO rollout_release_subject;
CREATE FUNCTION harniqo.rollout_data_subject(job uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT harniqo.rollout_release_subject(job) WHERE NOT EXISTS(
    SELECT FROM harniqo.rollout_data_checks d WHERE d.job_id=job AND d.procedure<>'compatible'
      AND d.transfer->'sessions' IS DISTINCT FROM harniqo.rollout_sessions(d.source_id))
$$;
REVOKE ALL ON FUNCTION harniqo.rollout_data_subject(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION harniqo.guard_rollout_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE j harniqo.deployment_rollouts; original harniqo.rollout_data_checks;
BEGIN
  SELECT * INTO j FROM harniqo.deployment_rollouts WHERE id=NEW.job_id AND state='awaiting_data'
    AND (source_id,digest,platform_epoch)=(NEW.source_id,NEW.target_sha256,NEW.platform_epoch) FOR UPDATE;
  IF NOT FOUND OR NEW.subject IS NULL OR NEW.subject IS DISTINCT FROM harniqo.rollout_data_subject(NEW.job_id) THEN
    RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='ROLLOUT_EVIDENCE_MISMATCH';
  END IF;
  IF NEW.procedure='compatible' AND NEW.transfer IS NULL THEN RETURN NEW; END IF;
  IF NEW.subject#>>'{releases,target,profile}' IS DISTINCT FROM 'dedicated'
    OR NEW.subject#>>'{releases,source,profile}' IS DISTINCT FROM 'dedicated'
    OR NEW.transfer->'sessions' IS DISTINCT FROM harniqo.rollout_sessions(j.source_id)
    OR jsonb_typeof(NEW.transfer->'moves') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='ROLLOUT_TRANSFER_MISMATCH';
  END IF;
  IF j.rollback_id IS NULL AND NEW.procedure='migration' AND jsonb_typeof(NEW.transfer->'files')='array'
    AND NEW.transfer->>'archive_revision_id'=j.source_id::text THEN RETURN NEW; END IF;
  IF j.rollback_id IS NOT NULL AND NEW.procedure='restore' THEN
    SELECT d.* INTO original FROM harniqo.rollout_data_checks d
      JOIN harniqo.deployment_rollouts prev ON prev.id=d.job_id
      WHERE prev.id=(NEW.transfer->>'origin_job_id')::uuid AND prev.target_id IS NOT NULL
        AND (prev.organization_id,prev.project_id,prev.deployment_id,prev.platform_epoch,prev.source_id)=
            (j.organization_id,j.project_id,j.deployment_id,j.platform_epoch,j.rollback_id)
        AND d.procedure='migration' AND d.backup_sha256=NEW.backup_sha256
        AND d.subject->>'source_sha256'=j.digest AND d.subject#>'{releases,source}'=NEW.subject#>'{releases,target}';
    IF FOUND AND NEW.transfer->>'archive_revision_id'=j.rollback_id::text
      AND NEW.transfer->'files'=original.transfer->'files' AND NEW.transfer->'moves'='[]'::jsonb THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='ROLLOUT_BACKUP_MISMATCH';
END $$;

CREATE FUNCTION harniqo.pin_workspace_installation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE d harniqo.rollout_data_checks; source uuid; archive jsonb;
BEGIN
  SELECT checks.* INTO d FROM harniqo.deployment_rollouts j
    JOIN harniqo.rollout_data_checks checks ON checks.job_id=j.id
    WHERE j.target_id=NEW.deployment_revision_id AND j.platform_epoch=NEW.platform_epoch
      AND checks.procedure<>'compatible' AND EXISTS(SELECT FROM harniqo.deployment_rollouts active
        WHERE active.target_id=j.target_id AND active.state='preparing');
  IF NOT FOUND THEN RETURN NEW; END IF;
  source:=(d.transfer->>'archive_revision_id')::uuid;
  -- A branch is never used as the source of another member's primary session.
  SELECT (array_agg(f))[1] INTO archive FROM jsonb_array_elements(d.transfer->'files') f
    JOIN harniqo.deployment_preparations p ON p.workspace_id=(f->>'workspace_id')::uuid
    WHERE (p.organization_id,p.project_id,p.deployment_id,p.deployment_revision_id,p.principal_id,p.platform_epoch)=
      (NEW.organization_id,NEW.project_id,NEW.deployment_id,source,NEW.principal_id,NEW.platform_epoch)
      AND NOT p.is_branch AND (d.procedure='restore' OR p.session_id=NEW.source_session_id)
    HAVING count(*)=1;
  IF archive IS NULL THEN RAISE EXCEPTION USING ERRCODE='HQ062',MESSAGE='MISSING_MEMBER_BACKUP'; END IF;
  NEW.installation:=jsonb_build_object('job_id',d.job_id,'procedure',d.procedure,'source_revision_id',source,
    'backup_sha256',d.backup_sha256,'report_sha256',d.report_sha256,'archive',archive,'moves',d.transfer->'moves',
    'target_sha256',d.target_sha256,'principal_id',NEW.principal_id,'workspace_id',NEW.workspace_id,
    'preparation_id',NEW.preparation_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.pin_workspace_installation() FROM PUBLIC;
CREATE TRIGGER pin_workspace_installation BEFORE INSERT ON harniqo.deployment_preparations
  FOR EACH ROW WHEN (NOT NEW.is_branch) EXECUTE FUNCTION harniqo.pin_workspace_installation();

ALTER FUNCTION harniqo.claim_preparation(uuid,uuid,uuid,uuid) RENAME TO claim_preparation_base;
REVOKE ALL ON FUNCTION harniqo.claim_preparation_base(uuid,uuid,uuid,uuid) FROM PUBLIC,harniqo_provisioner;
CREATE FUNCTION harniqo.claim_preparation(org uuid,proj uuid,target uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb:=harniqo.claim_preparation_base(org,proj,target,epoch); spec jsonb;
BEGIN
  SELECT installation INTO spec FROM harniqo.deployment_preparations
    WHERE preparation_id=(result->>'preparation_id')::uuid;
  IF spec IS NOT NULL AND result->>'state'<>'cleaning' THEN
    result:=result||jsonb_build_object('installation',spec);
  END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION harniqo.claim_preparation(uuid,uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.claim_preparation(uuid,uuid,uuid,uuid) TO harniqo_provisioner;

-- Older hosts omit the receipt. They must never bind an empty workspace.
CREATE OR REPLACE FUNCTION harniqo.advance_preparation(id uuid,token uuid,action text,diagnostic text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF action='bind' AND EXISTS(SELECT FROM harniqo.deployment_preparations WHERE preparation_id=id
    AND (vm_runner_id IS NOT NULL OR installation IS NOT NULL)) THEN RETURN false; END IF;
  RETURN harniqo.advance_scoped_preparation(id,token,action,diagnostic);
END $$;

CREATE FUNCTION harniqo.bind_restored_workspace(id uuid,token uuid,receipt jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.deployment_preparations WHERE preparation_id=id AND lease_token=token
    AND vm_runner_id IS NULL AND installation=receipt) THEN RETURN false; END IF;
  RETURN harniqo.advance_scoped_preparation(id,token,'bind',NULL);
END $$;
REVOKE ALL ON FUNCTION harniqo.bind_restored_workspace(uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.bind_restored_workspace(uuid,uuid,jsonb) TO harniqo_provisioner;
