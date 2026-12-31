-- Allow the same installation pin on a fresh VM slot. Never mix host profiles.
DO $$
DECLARE restriction name;
BEGIN
  SELECT conname INTO STRICT restriction FROM pg_constraint
    WHERE conrelid='harniqo.deployment_preparations'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%installation IS NULL%vm_runner_id IS NULL%';
  EXECUTE format('ALTER TABLE harniqo.deployment_preparations DROP CONSTRAINT %I',restriction);
END $$;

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
  IF coalesce(NEW.subject#>>'{releases,target,profile}','') NOT IN ('dedicated','workspace_vm')
    OR NEW.subject#>>'{releases,source,profile}' IS DISTINCT FROM NEW.subject#>>'{releases,target,profile}'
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

-- Keep the original runner, lease, image, template and budget checks intact.
ALTER FUNCTION harniqo.bind_prepared_vm(uuid,uuid,jsonb) RENAME TO bind_prepared_vm_base;
REVOKE ALL ON FUNCTION harniqo.bind_prepared_vm_base(uuid,uuid,jsonb) FROM PUBLIC,harniqo_provisioner;
CREATE FUNCTION harniqo.bind_prepared_vm(id uuid,token uuid,receipt jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE spec jsonb;
BEGIN
  SELECT installation INTO spec FROM harniqo.deployment_preparations
    WHERE preparation_id=id AND lease_token=token AND vm_runner_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND OR jsonb_typeof(receipt) IS DISTINCT FROM 'object'
    OR receipt->'installation' IS DISTINCT FROM spec THEN RETURN false; END IF;
  RETURN harniqo.bind_prepared_vm_base(id,token,receipt-'installation');
END $$;
REVOKE ALL ON FUNCTION harniqo.bind_prepared_vm(uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.bind_prepared_vm(uuid,uuid,jsonb) TO harniqo_provisioner;
