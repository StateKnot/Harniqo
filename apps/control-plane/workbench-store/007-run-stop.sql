-- Persist stop intent separately from the submit command. The coordinator owns
-- execution evidence and finalization; the API can only advance stop intake.
ALTER TABLE harniqo.commands DROP CONSTRAINT commands_operation_check;
ALTER TABLE harniqo.commands ADD CONSTRAINT commands_operation_check
    CHECK (operation IN ('submit_run', 'request_stop'));

GRANT UPDATE (state, revision, last_seq) ON harniqo.runs TO harniqo_control;
CREATE POLICY project_stop ON harniqo.runs FOR UPDATE TO harniqo_control
    USING (EXISTS (SELECT 1 FROM harniqo.project_memberships m
        WHERE (m.organization_id, m.project_id, m.principal_id) =
          (runs.organization_id, runs.project_id, runs.principal_id) AND m.can_read AND m.can_submit))
    WITH CHECK (EXISTS (SELECT 1 FROM harniqo.project_memberships m
        WHERE (m.organization_id, m.project_id, m.principal_id) =
          (runs.organization_id, runs.project_id, runs.principal_id) AND m.can_read AND m.can_submit));
GRANT UPDATE (state) ON harniqo.commands TO harniqo_worker;

CREATE INDEX commands_requested_stop_by_run
    ON harniqo.commands (organization_id, project_id, principal_id, resource_id)
    WHERE operation = 'request_stop' AND state IN ('accepted', 'applied');
