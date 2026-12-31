-- Only the submitter with current read access can export a personal task.
-- Never expose worker grants, credentials, internal endpoints or object keys.
CREATE FUNCTION harniqo.task_export_context(pid uuid,rid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object(
    'comparison_id',(SELECT comparison_id FROM harniqo.comparison_jobs WHERE run_id=r.id),
    'experiment_id',(SELECT experiment_id FROM harniqo.trial_jobs WHERE run_id=r.id),
    'audit',coalesce((SELECT jsonb_agg(jsonb_build_object('kind',kind,'id',item,
      'attempt_id',attempt,'action',action,'actor',actor,'command_id',command_id,
      'recorded_at',to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
      ORDER BY recorded_at,kind,seq) FROM (
        SELECT 'approval' AS kind,b.id AS item,b.attempt_id AS attempt,a.action,a.actor,a.command_id,a.recorded_at,a.seq
          FROM harniqo.output_approvals b JOIN harniqo.output_approval_audit a ON a.approval_id=b.id WHERE b.run_id=r.id
        UNION ALL SELECT 'clarification',b.id,b.attempt_id,a.action,a.actor,a.command_id,a.recorded_at,a.seq
          FROM harniqo.input_requests b JOIN harniqo.input_audit a ON a.request_id=b.id WHERE b.run_id=r.id
      ) records),'[]'::jsonb))
  FROM harniqo.runs r JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
  WHERE r.organization_id=current_setting('app.organization_id')::uuid AND r.project_id=pid
    AND r.principal_id=current_setting('app.principal_id')::uuid AND r.id=rid AND m.can_read
$$;
REVOKE ALL ON FUNCTION harniqo.task_export_context(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.task_export_context(uuid,uuid) TO harniqo_control;
