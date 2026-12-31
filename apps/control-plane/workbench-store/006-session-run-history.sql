-- Scope filtering and a stable keyset order for authorized session history.
CREATE INDEX runs_session_history ON harniqo.runs
    (organization_id, project_id, principal_id, session_id, accepted_at DESC, id DESC);
