ALTER TABLE harniqo.run_targets ADD COLUMN accepts_files boolean NOT NULL DEFAULT false;
GRANT UPDATE (accepts_files) ON harniqo.run_targets TO harniqo_worker;

CREATE TABLE harniqo.workbench_uploads (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  id uuid NOT NULL UNIQUE, request_key text NOT NULL, request_hash text NOT NULL,
  filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
  media_type text NOT NULL, size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 0 AND 67108864),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  state text NOT NULL CHECK (state IN ('prepared','uploading','uploaded','ready')),
  object_key text UNIQUE, transfer_id uuid, transfer_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  PRIMARY KEY (organization_id, project_id, principal_id, id),
  UNIQUE (organization_id, project_id, principal_id, request_key),
  FOREIGN KEY (organization_id, project_id, principal_id)
    REFERENCES harniqo.project_memberships (organization_id, project_id, principal_id),
  CHECK ((state = 'ready') = (verified_at IS NOT NULL)),
  CHECK (state NOT IN ('uploaded','ready') OR object_key IS NOT NULL)
);

CREATE TABLE harniqo.input_snapshots (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  id uuid NOT NULL, request_key text, request_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id, principal_id, id),
  UNIQUE (organization_id, project_id, principal_id, request_key),
  FOREIGN KEY (organization_id, project_id, principal_id)
    REFERENCES harniqo.project_memberships (organization_id, project_id, principal_id)
);
CREATE TABLE harniqo.input_snapshot_files (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  snapshot_id uuid NOT NULL, file_id uuid NOT NULL, ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 15),
  PRIMARY KEY (organization_id, project_id, principal_id, snapshot_id, file_id),
  UNIQUE (organization_id, project_id, principal_id, snapshot_id, ordinal),
  FOREIGN KEY (organization_id, project_id, principal_id, snapshot_id)
    REFERENCES harniqo.input_snapshots (organization_id, project_id, principal_id, id),
  FOREIGN KEY (organization_id, project_id, principal_id, file_id)
    REFERENCES harniqo.workbench_uploads (organization_id, project_id, principal_id, id)
);
-- Preserve provisioned empty defaults and historical Run bindings.
INSERT INTO harniqo.input_snapshots (organization_id, project_id, principal_id, id)
  SELECT organization_id, project_id, principal_id, input_snapshot_id FROM harniqo.run_targets
  UNION SELECT organization_id, project_id, principal_id, input_snapshot_id FROM harniqo.runs;
ALTER TABLE harniqo.run_targets ADD CONSTRAINT run_targets_execution_binding UNIQUE
  (organization_id, project_id, principal_id, session_id, workspace_id,
    deployment_revision_id, configuration_revision_id, budget_policy_id, execution_target_id);
DO $migration$
DECLARE old_name text;
BEGIN
  SELECT conname INTO STRICT old_name FROM pg_constraint WHERE conrelid = 'harniqo.runs'::regclass
    AND confrelid = 'harniqo.run_targets'::regclass AND contype = 'f';
  EXECUTE format('ALTER TABLE harniqo.runs DROP CONSTRAINT %I', old_name);
END $migration$;
ALTER TABLE harniqo.runs ADD CONSTRAINT runs_execution_binding FOREIGN KEY
  (organization_id, project_id, principal_id, session_id, workspace_id,
    deployment_revision_id, configuration_revision_id, budget_policy_id, execution_target_id)
  REFERENCES harniqo.run_targets (organization_id, project_id, principal_id, session_id, workspace_id,
    deployment_revision_id, configuration_revision_id, budget_policy_id, execution_target_id);
ALTER TABLE harniqo.runs ADD CONSTRAINT runs_input_snapshot FOREIGN KEY
  (organization_id, project_id, principal_id, input_snapshot_id)
  REFERENCES harniqo.input_snapshots (organization_id, project_id, principal_id, id);

CREATE TABLE harniqo.workbench_artifacts (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  id uuid NOT NULL UNIQUE, run_id uuid NOT NULL, attempt_id uuid NOT NULL,
  filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
  media_type text NOT NULL, size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 0 AND 67108864),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'), object_key text NOT NULL UNIQUE,
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id, principal_id, id),
  UNIQUE (organization_id, project_id, principal_id, run_id, attempt_id, filename),
  FOREIGN KEY (organization_id, project_id, principal_id, run_id)
    REFERENCES harniqo.runs (organization_id, project_id, principal_id, id)
);
DO $migration$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['workbench_uploads','input_snapshots','input_snapshot_files','workbench_artifacts'] LOOP
    EXECUTE format('ALTER TABLE harniqo.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE harniqo.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY migration_owner ON harniqo.%I TO CURRENT_USER USING (true)', relation);
    EXECUTE format('CREATE POLICY control_scope ON harniqo.%I TO harniqo_control USING (
      organization_id = nullif(current_setting(''app.organization_id'',true),'''')::uuid
      AND principal_id = nullif(current_setting(''app.principal_id'',true),'''')::uuid)', relation);
    EXECUTE format('CREATE POLICY worker_scope ON harniqo.%I TO harniqo_worker USING (
      organization_id = nullif(current_setting(''app.organization_id'',true),'''')::uuid
      AND project_id = nullif(current_setting(''app.project_id'',true),'''')::uuid
      AND principal_id = nullif(current_setting(''app.principal_id'',true),'''')::uuid)', relation);
    EXECUTE format('GRANT SELECT ON harniqo.%I TO harniqo_control, harniqo_worker', relation);
  END LOOP;
END $migration$;
GRANT INSERT, UPDATE ON harniqo.workbench_uploads TO harniqo_control;
GRANT INSERT ON harniqo.input_snapshots, harniqo.input_snapshot_files TO harniqo_control;
GRANT INSERT ON harniqo.workbench_artifacts TO harniqo_worker;
CREATE INDEX workbench_uploads_pending ON harniqo.workbench_uploads
  (organization_id, project_id, principal_id, expires_at) WHERE state <> 'ready';
