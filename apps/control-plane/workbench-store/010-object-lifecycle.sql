-- Apply after 009 as the same migration owner, in one migration transaction.
-- Every new object is journaled before PUT. The owner-only maintenance process
-- deletes exact registered keys; API/Worker never receive DELETE privileges.
ALTER TABLE harniqo.workbench_uploads
  DROP CONSTRAINT workbench_uploads_state_check,
  ADD COLUMN expired_at timestamptz,
  ADD CONSTRAINT workbench_uploads_state_check
    CHECK (state IN ('prepared','uploading','uploaded','ready','expired')),
  ADD CONSTRAINT workbench_uploads_expired_check
    CHECK ((state = 'expired') = (expired_at IS NOT NULL)
      AND (state <> 'expired' OR (transfer_id IS NULL AND transfer_until IS NULL AND verified_at IS NULL)));

CREATE TABLE harniqo.workbench_objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  object_key text NOT NULL UNIQUE,
  purpose text NOT NULL CHECK (purpose IN ('input','artifact')),
  upload_id uuid, run_id uuid, attempt_id uuid,
  filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
  size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 0 AND 67108864),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'registered' CHECK (state IN ('registered','deleting','deleted')),
  registered_at timestamptz NOT NULL DEFAULT now(),
  writer_token uuid,
  writer_until timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  gc_after timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  published_at timestamptz,
  delete_attempts integer NOT NULL DEFAULT 0 CHECK (delete_attempts >= 0),
  last_delete_at timestamptz, deleted_at timestamptz,
  UNIQUE (organization_id, project_id, principal_id, object_key),
  FOREIGN KEY (organization_id, project_id, principal_id)
    REFERENCES harniqo.project_memberships (organization_id, project_id, principal_id),
  FOREIGN KEY (organization_id, project_id, principal_id, upload_id)
    REFERENCES harniqo.workbench_uploads (organization_id, project_id, principal_id, id),
  FOREIGN KEY (organization_id, project_id, principal_id, run_id)
    REFERENCES harniqo.runs (organization_id, project_id, principal_id, id),
  CHECK ((purpose = 'input' AND upload_id IS NOT NULL AND run_id IS NULL AND attempt_id IS NULL)
    OR (purpose = 'artifact' AND upload_id IS NULL AND run_id IS NOT NULL AND attempt_id IS NOT NULL)),
  CHECK (object_key ~ ('^harniqo/' || organization_id::text || '/' || project_id::text || '/'
    || principal_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')),
  CHECK ((state = 'deleted') = (deleted_at IS NOT NULL)),
  CHECK (isfinite(registered_at) AND isfinite(writer_until) AND isfinite(gc_after))
);

ALTER TABLE harniqo.workbench_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.workbench_objects FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.workbench_objects TO CURRENT_USER USING (true);
CREATE POLICY control_scope ON harniqo.workbench_objects TO harniqo_control USING (
  organization_id = nullif(current_setting('app.organization_id',true),'')::uuid
  AND principal_id = nullif(current_setting('app.principal_id',true),'')::uuid);
CREATE POLICY worker_scope ON harniqo.workbench_objects TO harniqo_worker USING (
  organization_id = nullif(current_setting('app.organization_id',true),'')::uuid
  AND project_id = nullif(current_setting('app.project_id',true),'')::uuid
  AND principal_id = nullif(current_setting('app.principal_id',true),'')::uuid);
GRANT SELECT ON harniqo.workbench_objects TO harniqo_control, harniqo_worker;
GRANT INSERT (id, organization_id, project_id, principal_id, object_key, purpose,
  upload_id, run_id, attempt_id, filename, size_bytes, sha256, writer_token)
  ON harniqo.workbench_objects TO harniqo_control, harniqo_worker;
GRANT UPDATE (published_at, writer_until, writer_token)
  ON harniqo.workbench_objects TO harniqo_control, harniqo_worker;

-- Preserve all exact keys known by 009. Unknown legacy bucket objects cannot be
-- reconstructed safely and are deliberately not guessed or scanned here.
INSERT INTO harniqo.workbench_objects
  (organization_id, project_id, principal_id, object_key, purpose, upload_id,
    filename, size_bytes, sha256, registered_at, writer_until, gc_after, published_at)
  SELECT organization_id, project_id, principal_id, object_key, 'input', id,
    filename, size_bytes, sha256, created_at,
    greatest(coalesce(transfer_until, now()), now() + interval '15 minutes'),
    greatest(expires_at, now() + interval '24 hours'),
    CASE WHEN state IN ('uploaded','ready') THEN coalesce(verified_at, created_at) END
  FROM harniqo.workbench_uploads WHERE object_key IS NOT NULL;
INSERT INTO harniqo.workbench_objects
  (organization_id, project_id, principal_id, object_key, purpose, run_id, attempt_id,
    filename, size_bytes, sha256, registered_at, writer_until, gc_after, published_at)
  SELECT organization_id, project_id, principal_id, object_key, 'artifact', run_id, attempt_id,
    filename, size_bytes, sha256, published_at, now() + interval '15 minutes', now() + interval '24 hours', published_at
  FROM harniqo.workbench_artifacts;

ALTER TABLE harniqo.workbench_uploads ADD CONSTRAINT workbench_uploads_registered_object
  FOREIGN KEY (organization_id, project_id, principal_id, object_key)
  REFERENCES harniqo.workbench_objects (organization_id, project_id, principal_id, object_key);
ALTER TABLE harniqo.workbench_artifacts ADD CONSTRAINT workbench_artifacts_registered_object
  FOREIGN KEY (organization_id, project_id, principal_id, object_key)
  REFERENCES harniqo.workbench_objects (organization_id, project_id, principal_id, object_key);

CREATE INDEX workbench_objects_reconcile ON harniqo.workbench_objects
  (organization_id, project_id, principal_id, id) WHERE state <> 'deleted';
CREATE INDEX workbench_objects_revisit_deleted ON harniqo.workbench_objects
  (organization_id, project_id, principal_id, last_delete_at, id) WHERE state = 'deleted';
CREATE INDEX workbench_objects_upload ON harniqo.workbench_objects
  (organization_id, project_id, principal_id, upload_id) WHERE upload_id IS NOT NULL;
CREATE INDEX workbench_objects_artifact_identity ON harniqo.workbench_objects
  (organization_id, project_id, principal_id, run_id, attempt_id, filename, registered_at, id)
  WHERE purpose = 'artifact';
CREATE INDEX workbench_uploads_expire ON harniqo.workbench_uploads
  (organization_id, project_id, principal_id, expires_at, id) WHERE state <> 'expired';
CREATE INDEX input_snapshot_files_upload_reference ON harniqo.input_snapshot_files
  (organization_id, project_id, principal_id, file_id);

CREATE FUNCTION harniqo.workbench_object_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, harniqo AS $function$
DECLARE owner_role boolean;
BEGIN
  SELECT current_user = pg_get_userbyid(relowner) INTO owner_role
    FROM pg_class WHERE oid = 'harniqo.workbench_objects'::regclass;
  IF (NEW.id, NEW.organization_id, NEW.project_id, NEW.principal_id, NEW.object_key,
      NEW.purpose, NEW.upload_id, NEW.run_id, NEW.attempt_id, NEW.filename, NEW.size_bytes, NEW.sha256)
    IS DISTINCT FROM
    (OLD.id, OLD.organization_id, OLD.project_id, OLD.principal_id, OLD.object_key,
      OLD.purpose, OLD.upload_id, OLD.run_id, OLD.attempt_id, OLD.filename, OLD.size_bytes, OLD.sha256) THEN
    RAISE EXCEPTION 'immutable_object_identity' USING ERRCODE = '23514';
  END IF;
  IF NOT owner_role AND
    (NEW.state, NEW.registered_at, NEW.gc_after, NEW.delete_attempts, NEW.last_delete_at, NEW.deleted_at)
    IS DISTINCT FROM
    (OLD.state, OLD.registered_at, OLD.gc_after, OLD.delete_attempts, OLD.last_delete_at, OLD.deleted_at) THEN
    RAISE EXCEPTION 'object_maintenance_owner_required' USING ERRCODE = '42501';
  END IF;
  IF OLD.state <> 'registered' AND
    (NEW.writer_until, NEW.writer_token, NEW.published_at)
      IS DISTINCT FROM (OLD.writer_until, OLD.writer_token, OLD.published_at) THEN
    RAISE EXCEPTION 'object_already_reclaiming' USING ERRCODE = '23514';
  END IF;
  IF NOT owner_role AND OLD.published_at IS NOT NULL AND NEW.published_at IS DISTINCT FROM OLD.published_at THEN
    RAISE EXCEPTION 'immutable_object_publication' USING ERRCODE = '23514';
  END IF;
  IF NOT owner_role AND NEW.writer_until IS DISTINCT FROM OLD.writer_until
    AND (NEW.writer_until < OLD.writer_until OR NEW.writer_until > statement_timestamp() + interval '15 minutes') THEN
    RAISE EXCEPTION 'invalid_object_writer_renewal' USING ERRCODE = '23514';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT ((OLD.state = 'registered' AND NEW.state = 'deleting')
      OR (OLD.state = 'deleting' AND NEW.state = 'deleted')) THEN
      RAISE EXCEPTION 'invalid_object_lifecycle_transition' USING ERRCODE = '23514';
    END IF;
    IF NEW.state = 'deleting' AND (OLD.writer_until > statement_timestamp()
      OR EXISTS (SELECT 1 FROM harniqo.workbench_uploads u WHERE
        (u.organization_id,u.project_id,u.principal_id,u.object_key) =
        (OLD.organization_id,OLD.project_id,OLD.principal_id,OLD.object_key) AND u.state <> 'expired')
      OR EXISTS (SELECT 1 FROM harniqo.workbench_artifacts a WHERE
        (a.organization_id,a.project_id,a.principal_id,a.object_key) =
        (OLD.organization_id,OLD.project_id,OLD.principal_id,OLD.object_key))) THEN
      RAISE EXCEPTION 'object_has_authoritative_reference_or_writer' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION harniqo.workbench_object_guard() FROM PUBLIC;
CREATE TRIGGER workbench_object_guard BEFORE UPDATE ON harniqo.workbench_objects
  FOR EACH ROW EXECUTE FUNCTION harniqo.workbench_object_guard();

CREATE FUNCTION harniqo.workbench_upload_object_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, harniqo AS $function$
DECLARE registered harniqo.workbench_objects%ROWTYPE; owner_role boolean;
BEGIN
  SELECT current_user = pg_get_userbyid(relowner) INTO owner_role
    FROM pg_class WHERE oid = 'harniqo.workbench_uploads'::regclass;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state = 'expired' AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'immutable_upload_tombstone' USING ERRCODE = '23514';
    END IF;
    IF (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.id,NEW.request_key,NEW.request_hash,
      NEW.filename,NEW.media_type,NEW.size_bytes,NEW.sha256) IS DISTINCT FROM
      (OLD.organization_id,OLD.project_id,OLD.principal_id,OLD.id,OLD.request_key,OLD.request_hash,
      OLD.filename,OLD.media_type,OLD.size_bytes,OLD.sha256) THEN
      RAISE EXCEPTION 'immutable_upload_identity' USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'ready' AND (NEW.object_key IS DISTINCT FROM OLD.object_key
      OR NEW.state NOT IN ('ready','expired')) THEN
      RAISE EXCEPTION 'immutable_ready_upload' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.state = 'expired' THEN
    IF NOT owner_role THEN
      RAISE EXCEPTION 'upload_maintenance_owner_required' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM harniqo.input_snapshot_files f WHERE
      (f.organization_id,f.project_id,f.principal_id,f.file_id) =
      (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.id)) THEN
      RAISE EXCEPTION 'upload_is_referenced_by_snapshot' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.object_key IS NOT NULL THEN
    SELECT * INTO registered FROM harniqo.workbench_objects o WHERE
      (o.organization_id,o.project_id,o.principal_id,o.object_key) =
      (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.object_key) FOR UPDATE;
    IF NOT FOUND OR registered.state <> 'registered' OR registered.purpose <> 'input'
      OR registered.upload_id IS DISTINCT FROM NEW.id
      OR registered.filename <> NEW.filename
      OR registered.size_bytes <> NEW.size_bytes OR registered.sha256 <> NEW.sha256 THEN
      RAISE EXCEPTION 'invalid_registered_upload_object' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION harniqo.workbench_upload_object_guard() FROM PUBLIC;
CREATE TRIGGER workbench_upload_object_guard BEFORE INSERT OR UPDATE ON harniqo.workbench_uploads
  FOR EACH ROW EXECUTE FUNCTION harniqo.workbench_upload_object_guard();

CREATE FUNCTION harniqo.workbench_artifact_object_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, harniqo AS $function$
DECLARE registered harniqo.workbench_objects%ROWTYPE;
BEGIN
  SELECT * INTO registered FROM harniqo.workbench_objects o WHERE
    (o.organization_id,o.project_id,o.principal_id,o.object_key) =
    (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.object_key) FOR UPDATE;
  IF NOT FOUND OR registered.state <> 'registered' OR registered.purpose <> 'artifact'
    OR registered.run_id IS DISTINCT FROM NEW.run_id OR registered.attempt_id IS DISTINCT FROM NEW.attempt_id
    OR registered.filename <> NEW.filename
    OR registered.size_bytes <> NEW.size_bytes OR registered.sha256 <> NEW.sha256 THEN
    RAISE EXCEPTION 'invalid_registered_artifact_object' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION harniqo.workbench_artifact_object_guard() FROM PUBLIC;
CREATE TRIGGER workbench_artifact_object_guard BEFORE INSERT OR UPDATE ON harniqo.workbench_artifacts
  FOR EACH ROW EXECUTE FUNCTION harniqo.workbench_artifact_object_guard();

CREATE FUNCTION harniqo.workbench_snapshot_upload_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, harniqo AS $function$
DECLARE uploaded harniqo.workbench_uploads%ROWTYPE;
BEGIN
  -- The same row lock is held by expiry. A waiter must re-read the winner's state.
  SELECT * INTO uploaded FROM harniqo.workbench_uploads u WHERE
    (u.organization_id,u.project_id,u.principal_id,u.id) =
    (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.file_id) FOR UPDATE;
  IF NOT FOUND OR uploaded.state <> 'ready' THEN
    RAISE EXCEPTION 'snapshot_upload_not_ready' USING ERRCODE = '23514';
  END IF;
  IF uploaded.expires_at <= statement_timestamp() AND NOT EXISTS (
    SELECT 1 FROM harniqo.input_snapshot_files f WHERE
      (f.organization_id,f.project_id,f.principal_id,f.file_id) =
      (NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.file_id)) THEN
    RAISE EXCEPTION 'snapshot_upload_expired' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION harniqo.workbench_snapshot_upload_guard() FROM PUBLIC;
CREATE TRIGGER workbench_snapshot_upload_guard BEFORE INSERT OR UPDATE ON harniqo.input_snapshot_files
  FOR EACH ROW EXECUTE FUNCTION harniqo.workbench_snapshot_upload_guard();
