-- Rebuildable operator state only. Never used as authority for deletion or billing.
CREATE TABLE harniqo.object_inspections (
    object_id uuid PRIMARY KEY REFERENCES harniqo.workbench_objects(id) ON DELETE CASCADE,
    checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    unavailable boolean NOT NULL,
    observation text CHECK (observation IN ('verified','missing','corrupt')),
    CHECK (unavailable OR observation IS NOT NULL)
);
REVOKE ALL ON harniqo.object_inspections FROM PUBLIC, harniqo_control, harniqo_worker, harniqo_runner_api, harniqo_runner_operator;
CREATE INDEX site_uploads_expire ON harniqo.workbench_uploads(expires_at,id) WHERE state<>'expired';
CREATE INDEX site_model_unconfirmed ON harniqo.workspace_model_requests(authorized_at) WHERE response_at IS NULL;
CREATE INDEX object_published ON harniqo.workbench_objects(id)
  WHERE state='registered' AND published_at IS NOT NULL;
