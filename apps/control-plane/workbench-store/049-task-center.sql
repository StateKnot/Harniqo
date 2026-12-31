-- The center follows the same personal Run scope as history. Delegated interactions
-- are announced by ID only and remain subject to their own approval/input checks.
CREATE INDEX tasks_by_principal ON harniqo.runs(organization_id,principal_id,accepted_at DESC,id DESC);
CREATE TABLE harniqo.task_reads (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  run_id uuid PRIMARY KEY, revision bigint NOT NULL,
  FOREIGN KEY(organization_id,project_id,principal_id,run_id)
    REFERENCES harniqo.runs(organization_id,project_id,principal_id,id) ON DELETE CASCADE
);
REVOKE ALL ON harniqo.task_reads FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;

CREATE FUNCTION harniqo.mark_task_read(pid uuid,rid uuid,expected bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid;
  who uuid:=current_setting('app.principal_id')::uuid; actual bigint;
BEGIN
  SELECT r.revision INTO actual FROM harniqo.runs r
    JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE (r.organization_id,r.project_id,r.principal_id,r.id)=(org,pid,who,rid) AND m.can_read
    FOR SHARE OF r,m;
  IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
  IF actual<>expected THEN RETURN 'REVISION_CONFLICT'; END IF;
  INSERT INTO harniqo.task_reads VALUES(org,pid,who,rid,actual)
    ON CONFLICT(run_id) DO UPDATE SET revision=excluded.revision
    WHERE harniqo.task_reads.revision<excluded.revision;
  RETURN 'OK';
END $$;

CREATE FUNCTION harniqo.task_page(kind text,needle text,before_time timestamptz,before_id uuid,n integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH membership AS MATERIALIZED (
  SELECT * FROM harniqo.project_memberships
  WHERE organization_id=current_setting('app.organization_id')::uuid
    AND principal_id=current_setting('app.principal_id')::uuid AND can_read
), visible AS NOT MATERIALIZED (
  SELECT r.*, m.can_manage_deployments, coalesce(v.revision,0)<r.revision AS unread
  FROM membership m JOIN harniqo.runs r USING(organization_id,project_id,principal_id)
  LEFT JOIN harniqo.task_reads v ON v.run_id=r.id
), page AS (
  SELECT r.accepted_at,r.id,jsonb_strip_nulls(jsonb_build_object(
    'id',r.id,'state',r.state,'revision',r.revision,'unread',r.unread,'prompt_preview',left(r.prompt,200),
    'accepted_at',to_char(r.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'target',jsonb_build_object('id',t.deployment_id,'name',t.deployment_name,'harness','hermes',
      'organization_id',r.organization_id,'project_id',r.project_id,'session_id',r.session_id,
      'configuration_revision_id',r.configuration_revision_id,'deployment_revision_id',r.deployment_revision_id,
      'input_snapshot_id',r.input_snapshot_id,'budget_policy_id',r.budget_policy_id,'can_submit',false),
    'preparation_id',p.preparation_id)) AS item
  FROM visible r JOIN harniqo.run_targets t USING(organization_id,project_id,principal_id,session_id)
  LEFT JOIN harniqo.deployment_preparations p ON r.can_manage_deployments
    AND (p.organization_id,p.project_id,p.principal_id,p.session_id,p.workspace_id,p.deployment_id,p.deployment_revision_id)=
      (r.organization_id,r.project_id,r.principal_id,r.session_id,r.workspace_id,t.deployment_id,r.deployment_revision_id)
    AND p.state<>'cleaned'
  WHERE (before_time IS NULL OR (r.accepted_at,r.id)<(before_time,before_id))
    AND CASE kind WHEN 'all' THEN true WHEN 'unread' THEN r.unread
      WHEN 'active' THEN r.state IN ('accepted','queued','provisioning','running','stopping')
      WHEN 'waiting' THEN r.state IN ('waiting_approval','waiting_input')
      WHEN 'attention' THEN r.state IN ('failed','reconciling')
      WHEN 'completed' THEN r.state IN ('succeeded','cancelled') ELSE false END
    AND (needle='' OR strpos(lower(r.prompt),lower(needle))>0 OR strpos(lower(t.deployment_name),lower(needle))>0
      OR strpos(r.id::text,lower(needle))>0 OR strpos(r.session_id::text,lower(needle))>0
      OR strpos(r.project_id::text,lower(needle))>0 OR strpos(t.deployment_id::text,lower(needle))>0)
  ORDER BY r.accepted_at DESC,r.id DESC LIMIT least(51,greatest(1,n))
), recent AS (
  SELECT r.project_id,r.id AS run_id,r.id AS event_id,r.revision,r.state,coalesce(r.ended_at,e.persisted_at) AS at
  FROM visible r LEFT JOIN harniqo.run_events e ON (e.organization_id,e.project_id,e.principal_id,e.run_id,e.seq)=
    (r.organization_id,r.project_id,r.principal_id,r.id,r.last_seq)
  WHERE r.unread AND r.state IN ('failed','reconciling','succeeded','cancelled')
    AND coalesce(r.ended_at,e.persisted_at)>statement_timestamp()-interval '2 minutes'
  UNION ALL
  SELECT a.project_id,a.run_id,a.id,1,'waiting_approval',a.created_at
  FROM membership m JOIN harniqo.output_approvals a USING(organization_id,project_id)
  WHERE (m.can_approve OR m.can_manage_deployments) AND a.state='pending' AND a.expires_at>statement_timestamp()
  UNION ALL
  SELECT q.project_id,q.run_id,q.id,1,'waiting_input',q.created_at
  FROM membership m JOIN harniqo.input_requests q USING(organization_id,project_id)
  WHERE (CASE WHEN m.principal_id=q.principal_id THEN m.can_submit ELSE m.can_manage_deployments END)
    AND q.state='pending' AND q.expires_at>statement_timestamp()
), alerts AS (
  SELECT * FROM recent ORDER BY (state IN ('waiting_approval','waiting_input')) DESC,at DESC,event_id LIMIT 20
)
SELECT jsonb_build_object('items',coalesce((SELECT jsonb_agg(item ORDER BY accepted_at DESC,id DESC) FROM page),'[]'::jsonb),
  'unread_count',(SELECT count(*) FROM visible WHERE unread),
  'alerts',coalesce((SELECT jsonb_agg(to_jsonb(a)-'at' ORDER BY a.at DESC,a.event_id) FROM alerts a),'[]'::jsonb))
$$;
REVOKE ALL ON FUNCTION harniqo.task_page(text,text,timestamptz,uuid,integer),harniqo.mark_task_read(uuid,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.task_page(text,text,timestamptz,uuid,integer),harniqo.mark_task_read(uuid,uuid,bigint) TO harniqo_control;
