CREATE INDEX comparison_directory ON harniqo.comparisons(organization_id,created_at DESC,id DESC);

-- Shared comparison readers may inspect only the Run admitted for this job.
-- Project known fields, never native receipts, tool arguments or storage keys.
CREATE FUNCTION harniqo.comparison_run(pid uuid,cid uuid,rid uuid,before_seq bigint)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH candidate AS (
  SELECT r.*,j.root_id,c.plan,m.principal_id=c.principal_id AS is_owner,
    r.input_snapshot_id=j.snapshot_id AND (c.input_snapshot_id IS NULL OR c.input_snapshot_id=j.snapshot_id)
    AND NOT EXISTS (SELECT FROM harniqo.comparison_jobs peer WHERE peer.comparison_id=c.id
      AND peer.snapshot_id<>r.input_snapshot_id)
    AND r.prompt=c.plan#>>'{draft,prompt}' AND c.plan->'files'=coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',u.id,'filename',u.filename,'size_bytes',u.size_bytes,
        'sha256',u.sha256) ORDER BY f.ordinal)
      FROM harniqo.input_snapshot_files f JOIN harniqo.workbench_uploads u
        ON (u.organization_id,u.project_id,u.principal_id,u.id)=(f.organization_id,f.project_id,f.principal_id,f.file_id)
      WHERE (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=
        (r.organization_id,r.project_id,r.principal_id,r.input_snapshot_id)),'[]') AS input_matches
  FROM harniqo.comparisons c JOIN harniqo.project_memberships m USING(organization_id,project_id)
  JOIN harniqo.comparison_jobs j ON (j.organization_id,j.project_id,j.principal_id,j.comparison_id)=
    (c.organization_id,c.project_id,c.principal_id,c.id)
  JOIN harniqo.runs r ON (r.organization_id,r.project_id,r.principal_id,r.session_id,r.id)=
    (j.organization_id,j.project_id,j.principal_id,j.session_id,j.run_id)
  WHERE c.organization_id=current_setting('app.organization_id')::uuid AND c.project_id=pid AND c.id=cid
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read AND j.run_id=rid
), journal AS NOT MATERIALIZED (
  SELECT e.seq,e.persisted_at,e.platform,e.source,coalesce(e.platform,e.source)->>'type' AS kind
  FROM candidate r JOIN harniqo.run_events e
    ON (e.organization_id,e.project_id,e.principal_id,e.run_id)=(r.organization_id,r.project_id,r.principal_id,r.id)
), page AS (
  SELECT seq,jsonb_strip_nulls(jsonb_build_object(
    'seq',seq,'at',to_char(persisted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'type',kind,'attempt_id',source->'attempt_id','state',platform#>'{payload,state}',
    'reason',CASE WHEN platform#>>'{payload,reason}' ~ '^[A-Za-z0-9_.-]{1,128}$' THEN platform#>'{payload,reason}' END,
    'call_id',source#>'{payload,tool_call_id}','name',source#>'{payload,tool_name}',
    'outcome',coalesce(source#>'{payload,outcome}',source#>'{payload,status}'),
    'elapsed_ms',source#>'{payload,elapsed_ms}')) AS item
  FROM journal WHERE kind NOT IN ('text.preview_delta','text.delta')
    AND (before_seq IS NULL OR seq<before_seq) ORDER BY seq DESC LIMIT 25
), files AS (
  SELECT a.id,a.attempt_id,a.filename,a.size_bytes,a.sha256 FROM candidate r JOIN harniqo.workbench_artifacts a
    ON (a.organization_id,a.project_id,a.principal_id,a.run_id)=(r.organization_id,r.project_id,r.principal_id,r.id)
    ORDER BY a.id LIMIT 65
)
SELECT jsonb_build_object('comparison_id',cid,'root_id',r.root_id,'session_id',r.session_id,'run_id',r.id,
  'workspace_id',r.workspace_id,'deployment_revision_id',r.deployment_revision_id,
  'configuration_revision_id',r.configuration_revision_id,'snapshot_sha256',r.plan->'snapshot_sha256',
  'input_snapshot_id',r.input_snapshot_id,'input_sha256',r.plan->'input_sha256','input_matches',r.input_matches,
  'is_owner',r.is_owner,'state',r.state,'revision',r.revision,
  'accepted_at',to_char(r.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'started_at',to_char(r.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'ended_at',to_char(r.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'attempt_id',coalesce(r.active_attempt_id,h.attempt_id),'served_model',u.served_model,
  'output_text',r.output_text,'preview',CASE WHEN nullif(r.output_text,'') IS NULL THEN
    (SELECT nullif(right(string_agg(chunk,'' ORDER BY seq),4096),'') FROM (
      SELECT seq,right(source#>>'{payload,text}',4096) AS chunk FROM journal
        WHERE kind IN ('text.preview_delta','text.delta') ORDER BY seq DESC LIMIT 8) t) END,
  'error',CASE WHEN r.state='failed' THEN (SELECT platform#>>'{payload,reason}' FROM journal
    WHERE platform#>>'{payload,state}'='failed' AND platform#>>'{payload,reason}' ~ '^[A-Za-z0-9_.-]{1,128}$'
    ORDER BY seq DESC LIMIT 1) END,
  'pruned_through',r.events_pruned_through,
  'events',coalesce((SELECT jsonb_agg(item ORDER BY seq DESC) FROM (SELECT * FROM page ORDER BY seq DESC LIMIT 24) p),'[]'),
  'next_before',CASE WHEN (SELECT count(*) FROM page)>24 THEN (SELECT seq FROM page ORDER BY seq DESC OFFSET 23 LIMIT 1) END,
  'artifacts',coalesce((SELECT jsonb_agg(f ORDER BY f.id) FROM (SELECT * FROM files ORDER BY id LIMIT 64) f),'[]'),
  'more_artifacts',(SELECT count(*) FROM files)>64)
FROM candidate r LEFT JOIN harniqo.hermes_attempts h
  ON (h.organization_id,h.project_id,h.principal_id,h.run_id)=(r.organization_id,r.project_id,r.principal_id,r.id)
LEFT JOIN harniqo.attempt_model_usage u ON (u.organization_id,u.project_id,u.principal_id,u.run_id,u.attempt_id)=
  (h.organization_id,h.project_id,h.principal_id,h.run_id,h.attempt_id) AND u.precision='actual'
$$;
REVOKE ALL ON FUNCTION harniqo.comparison_run(uuid,uuid,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.comparison_run(uuid,uuid,uuid,bigint) TO harniqo_control;
