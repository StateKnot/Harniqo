-- A deployment has one primary personal session plus independent, explicitly provisioned branches.
ALTER TABLE harniqo.run_targets ADD COLUMN is_branch boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX run_targets_primary_session ON harniqo.run_targets
  (organization_id,principal_id,deployment_id) WHERE enabled AND NOT is_branch;
DROP INDEX harniqo.run_targets_one_enabled_session_per_deployment;
