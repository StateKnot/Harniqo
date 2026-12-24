CREATE TABLE harniqo.dataset_versions(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, author_id uuid NOT NULL,
  name text NOT NULL, license text NOT NULL, confidential boolean NOT NULL,
  version integer NOT NULL CHECK(version>0), previous_id uuid,
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  task_count integer NOT NULL CHECK(task_count BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(organization_id,project_id,id),
  UNIQUE(organization_id,project_id,name,version),
  UNIQUE(organization_id,project_id,sha256),
  UNIQUE(previous_id), CHECK((version=1)=(previous_id IS NULL)),
  FOREIGN KEY(organization_id,project_id,previous_id) REFERENCES harniqo.dataset_versions(organization_id,project_id,id)
);
CREATE INDEX dataset_page ON harniqo.dataset_versions(organization_id,project_id,created_at DESC,id DESC);

-- Public summaries omit answers and bytes. Even a project reader cannot select the material.
CREATE TABLE harniqo.dataset_material(
  organization_id uuid NOT NULL,project_id uuid NOT NULL,id uuid PRIMARY KEY,
  samples jsonb NOT NULL,document jsonb NOT NULL,
  FOREIGN KEY(organization_id,project_id,id) REFERENCES harniqo.dataset_versions(organization_id,project_id,id)
);
CREATE TABLE harniqo.dataset_publications(
  organization_id uuid NOT NULL,project_id uuid NOT NULL,author_id uuid NOT NULL,request_key text NOT NULL,
  request_hash text NOT NULL,version_id uuid NOT NULL,
  PRIMARY KEY(organization_id,project_id,author_id,request_key),
  FOREIGN KEY(organization_id,project_id,version_id) REFERENCES harniqo.dataset_versions(organization_id,project_id,id)
);
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['dataset_versions','dataset_material','dataset_publications'] LOOP
    EXECUTE format('ALTER TABLE harniqo.%I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('ALTER TABLE harniqo.%I FORCE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY migration_owner ON harniqo.%I TO CURRENT_USER USING(true)',relation);
    EXECUTE format('CREATE POLICY maintainer ON harniqo.%1$I TO harniqo_control USING (
      organization_id=current_setting(''app.organization_id'')::uuid AND EXISTS(
        SELECT FROM harniqo.project_memberships m WHERE
        (m.organization_id,m.project_id,m.principal_id)=(%1$I.organization_id,%1$I.project_id,current_setting(''app.principal_id'')::uuid)
        AND m.can_manage_deployments AND m.can_read))',relation);
    EXECUTE format('GRANT SELECT,INSERT ON harniqo.%I TO harniqo_control',relation);
  END LOOP;
END $$;
CREATE POLICY readers ON harniqo.dataset_versions FOR SELECT TO harniqo_control USING(
  organization_id=current_setting('app.organization_id')::uuid AND EXISTS(
    SELECT FROM harniqo.project_memberships m WHERE
      (m.organization_id,m.project_id,m.principal_id)=(dataset_versions.organization_id,dataset_versions.project_id,current_setting('app.principal_id')::uuid)
      AND m.can_read));
CREATE FUNCTION harniqo.dataset_samples(pid uuid,vid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT d.samples FROM harniqo.dataset_versions v JOIN harniqo.dataset_material d USING(organization_id,project_id,id)
    JOIN harniqo.project_memberships m USING(organization_id,project_id)
  WHERE (v.organization_id,v.project_id,v.id)=(current_setting('app.organization_id')::uuid,pid,vid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read AND (NOT v.confidential OR m.can_manage_deployments)
$$;
REVOKE ALL ON FUNCTION harniqo.dataset_samples(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.dataset_samples(uuid,uuid) TO harniqo_control;
