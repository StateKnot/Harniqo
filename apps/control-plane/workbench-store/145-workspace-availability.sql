-- Read-only projection of the dedicated pool used by allocate_execution_workspace
-- (143). Do not lock, allocate, return child identities or expose provider URLs.
CREATE FUNCTION harniqo.workspace_availability(pid uuid,epoch uuid,pin jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE root uuid:=(pin->>'session_id')::uuid; source jsonb; candidate jsonb;
  ready integer; files integer;
BEGIN
  -- The same membership, root ownership and active release checks as dispatch.
  source:=harniqo.comparison_source(pid,root,epoch);
  IF source IS NULL THEN RETURN NULL; END IF;
  candidate:=source->'candidate';
  IF candidate IS NULL OR NOT candidate @> pin OR source->'missing'<>'[]'::jsonb
      OR candidate->>'stage'='incompatible' THEN
    RETURN jsonb_build_object('session_id',root,'mode','unavailable');
  END IF;
  IF harniqo.handoff_mode(root,epoch)='managed' THEN
    RETURN jsonb_build_object('session_id',root,'mode','managed');
  END IF;
  SELECT count(*), count(*) FILTER(WHERE r.accepts_files AND l.session_id IS NOT NULL)
    INTO ready,files
    FROM harniqo.comparison_workspaces w
    JOIN harniqo.run_targets r USING(session_id,workspace_id)
    LEFT JOIN harniqo.legacy_runtime_links l USING(session_id,release_id,deployment_revision_id)
    LEFT JOIN harniqo.plugin_comparison_slots s USING(session_id,workspace_id,root_id,release_id)
    JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,execution_target_id,deployment_revision_id,workspace_id)
    WHERE w.root_id=root AND w.release_id=(candidate->>'release_id')::uuid
      AND w.comparison_id IS NULL AND w.experiment_id IS NULL AND r.enabled AND b.enabled
      AND b.platform_epoch=epoch AND b.ready_until>statement_timestamp()
      AND (l.session_id IS NOT NULL OR (s.session_id IS NOT NULL AND r.is_branch
        AND r.harness=candidate->>'harness' AND candidate->>'integration_mode'='external_native'
        AND candidate->>'stage'='preview'))
      AND NOT EXISTS(SELECT FROM harniqo.runs q WHERE q.session_id=w.session_id);
  RETURN jsonb_build_object('session_id',root,'mode','dedicated','ready',ready,'files_ready',files);
END $$;
REVOKE ALL ON FUNCTION harniqo.workspace_availability(uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.workspace_availability(uuid,uuid,jsonb) TO harniqo_control;
