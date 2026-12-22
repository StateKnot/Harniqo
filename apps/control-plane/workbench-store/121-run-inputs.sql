-- Resolve through the Run, never through a caller-provided snapshot or object
-- key. Readers do not acquire permission to reuse uploads or create branches.
CREATE FUNCTION harniqo.run_inputs(pid uuid,rid uuid)
RETURNS TABLE(snapshot_id uuid,ordinal integer,id uuid,filename text,media_type text,
  size_bytes double precision,sha256 text,object_key text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.id,f.ordinal,f.file_id,u.filename,u.media_type,u.size_bytes::float8,u.sha256,o.object_key
  FROM harniqo.runs r JOIN harniqo.project_memberships m USING(organization_id,project_id)
    JOIN harniqo.input_snapshots s ON (s.organization_id,s.project_id,s.principal_id,s.id)=
      (r.organization_id,r.project_id,r.principal_id,r.input_snapshot_id)
    LEFT JOIN harniqo.input_snapshot_files f ON (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=
      (s.organization_id,s.project_id,s.principal_id,s.id)
    LEFT JOIN harniqo.workbench_uploads u ON (u.organization_id,u.project_id,u.principal_id,u.id)=
      (f.organization_id,f.project_id,f.principal_id,f.file_id) AND u.state='ready'
    LEFT JOIN harniqo.workbench_objects o ON (o.organization_id,o.project_id,o.principal_id,o.upload_id,o.object_key)=
      (u.organization_id,u.project_id,u.principal_id,u.id,u.object_key)
      AND o.purpose='input' AND o.state='registered' AND o.published_at IS NOT NULL
      AND (o.filename,o.size_bytes,o.sha256)=(u.filename,u.size_bytes,u.sha256)
  WHERE (r.organization_id,r.project_id,r.id)=(current_setting('app.organization_id')::uuid,pid,rid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
    AND (m.principal_id=r.principal_id OR harniqo.shared_reader(r.organization_id,pid))
    AND s.removed_at IS NULL AND r.history_removed_at IS NULL
    AND (m.can_manage_deployments OR NOT EXISTS(
      SELECT FROM harniqo.trial_jobs j JOIN harniqo.experiment_manifests e ON e.id=j.experiment_id
        JOIN harniqo.dataset_versions v ON v.id=e.dataset_id
      WHERE j.run_id=r.id AND v.confidential))
$$;
REVOKE ALL ON FUNCTION harniqo.run_inputs(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.run_inputs(uuid,uuid) TO harniqo_control;
