-- Read the final native capture outcome without granting the API access to
-- execution leases. A terminal attempt with an open feed has no proof of EOF.
CREATE FUNCTION harniqo.terminal_activity_state(p_run uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
  SELECT CASE WHEN h.native_event_state IN ('closed','truncated','limited') THEN h.native_event_state
              ELSE 'unavailable' END
  FROM harniqo.hermes_attempts h JOIN harniqo.runs r
    ON (r.organization_id,r.project_id,r.principal_id,r.id) =
       (h.organization_id,h.project_id,h.principal_id,h.run_id)
  JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id) =
    (r.organization_id,r.project_id,r.principal_id)
  WHERE r.id=p_run AND r.ended_at IS NOT NULL AND m.can_read AND h.native_run_id IS NOT NULL
    AND r.organization_id=nullif(current_setting('app.organization_id', true),'')::uuid
    AND r.principal_id=nullif(current_setting('app.principal_id', true),'')::uuid
$function$;
REVOKE ALL ON FUNCTION harniqo.terminal_activity_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.terminal_activity_state(uuid) TO harniqo_control;

CREATE INDEX retained_tool_summaries ON harniqo.run_events (organization_id,project_id,principal_id,run_id,seq DESC)
    WHERE source->>'type'='tool.completed';
