-- Apply the project filter before pagination, unread aggregates and notices.
-- Existing unfiltered signatures remain valid for earlier desktop versions.

CREATE FUNCTION harniqo.task_page(kind text,needle text,before_time timestamptz,before_id uuid,n integer,selected_project uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH membership AS MATERIALIZED (
  SELECT *,harniqo.shared_reader(organization_id,project_id) AS shared FROM harniqo.project_memberships
  WHERE organization_id=current_setting('app.organization_id')::uuid AND (selected_project IS NULL OR project_id=selected_project)
    AND principal_id=current_setting('app.principal_id')::uuid AND can_read
), visible AS NOT MATERIALIZED (
  SELECT r.*,m.can_manage_deployments,
    CASE WHEN r.principal_id<>m.principal_id THEN r.principal_id END AS shared_by,
    CASE WHEN r.principal_id=m.principal_id THEN m.can_submit
      ELSE m.can_manage_deployments AND m.can_submit AND m.can_approve END AS may_stop, coalesce(v.revision,0)<r.revision AS unread,coalesce(a.archived,false) AS archived
  FROM membership m JOIN harniqo.runs r ON (m.organization_id,m.project_id)=(r.organization_id,r.project_id)
    AND (r.principal_id=m.principal_id OR m.shared)
  LEFT JOIN harniqo.task_reads v ON v.run_id=r.id AND v.reader_id=m.principal_id
  LEFT JOIN harniqo.task_archives a ON a.run_id=r.id AND a.principal_id=m.principal_id
), page AS (
  SELECT r.accepted_at,r.id,jsonb_strip_nulls(jsonb_build_object(
    'id',r.id,'shared_by',r.shared_by,'state',r.state,'revision',r.revision,'unread',r.unread,'prompt_preview',left(r.prompt,200),
    'accepted_at',to_char(r.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'target',jsonb_build_object('id',t.deployment_id,'name',t.deployment_name,'harness',t.harness,
      'organization_id',r.organization_id,'project_id',r.project_id,'session_id',r.session_id,
      'configuration_revision_id',r.configuration_revision_id,'deployment_revision_id',r.deployment_revision_id,
      'input_snapshot_id',r.input_snapshot_id,'budget_policy_id',r.budget_policy_id,'can_submit',false,'can_stop',r.may_stop),
    'preparation_id',p.preparation_id)) AS item
  FROM visible r JOIN harniqo.run_targets t USING(organization_id,project_id,principal_id,session_id)
  LEFT JOIN harniqo.deployment_preparations p ON r.can_manage_deployments AND r.shared_by IS NULL
    AND (p.organization_id,p.project_id,p.principal_id,p.session_id,p.workspace_id,p.deployment_id,p.deployment_revision_id)=
      (r.organization_id,r.project_id,r.principal_id,r.session_id,r.workspace_id,t.deployment_id,r.deployment_revision_id)
    AND p.state<>'cleaned'
  WHERE (before_time IS NULL OR (r.accepted_at,r.id)<(before_time,before_id))
    AND r.archived=(kind='archived')
    AND CASE kind WHEN 'archived' THEN true WHEN 'all' THEN true WHEN 'unread' THEN r.unread
      WHEN 'active' THEN r.state IN ('accepted','queued','provisioning','running','stopping')
      WHEN 'waiting' THEN r.state IN ('waiting_approval','waiting_input')
      WHEN 'attention' THEN r.state IN ('failed','reconciling')
      WHEN 'completed' THEN r.state IN ('succeeded','cancelled') ELSE false END
    AND CASE WHEN lower(needle) ~ '^session:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN r.session_id::text=substr(lower(needle),9)
      ELSE needle='' OR strpos(lower(r.prompt),lower(needle))>0 OR strpos(lower(t.deployment_name),lower(needle))>0
      OR strpos(r.id::text,lower(needle))>0 OR strpos(r.session_id::text,lower(needle))>0
      OR strpos(r.project_id::text,lower(needle))>0 OR strpos(t.deployment_id::text,lower(needle))>0 END
  ORDER BY r.accepted_at DESC,r.id DESC LIMIT least(51,greatest(1,n))
), recent AS (
  SELECT r.project_id,r.id AS run_id,r.id AS event_id,r.revision,r.state,coalesce(r.ended_at,e.persisted_at) AS at
  FROM visible r LEFT JOIN harniqo.run_events e ON (e.organization_id,e.project_id,e.principal_id,e.run_id,e.seq)=
    (r.organization_id,r.project_id,r.principal_id,r.id,r.last_seq)
  WHERE NOT r.archived AND r.unread AND r.state IN ('failed','reconciling','succeeded','cancelled')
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
  'unread_count',(SELECT count(*) FROM visible WHERE NOT archived AND unread),
  'alerts',coalesce((SELECT jsonb_agg(to_jsonb(a)-'at' ORDER BY a.at DESC,a.event_id) FROM alerts a),'[]'::jsonb))
$$;

REVOKE ALL ON FUNCTION harniqo.task_page(text,text,timestamptz,uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.task_page(text,text,timestamptz,uuid,integer,uuid) TO harniqo_control;

CREATE OR REPLACE FUNCTION harniqo.task_page(kind text,needle text,before_time timestamptz,before_id uuid,n integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT harniqo.task_page(kind,needle,before_time,before_id,n,NULL::uuid)
$$;

CREATE FUNCTION harniqo.input_inbox(pos uuid,n integer,selected_project uuid) RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('request',harniqo.input_view(q),'takeover',q.principal_id<>m.principal_id,
   'responded_by',q.actor,'responded_at',to_char(q.answered_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'delivery',CASE WHEN q.received_at IS NOT NULL THEN 'received' WHEN q.claimed_at IS NOT NULL THEN 'unconfirmed'
    WHEN q.state IN ('expired','superseded') OR q.expires_at<=statement_timestamp() THEN 'invalidated'
    WHEN q.actor IS NOT NULL THEN 'accepted' ELSE 'waiting' END))
 FROM harniqo.input_requests q JOIN harniqo.project_memberships m USING (organization_id,project_id)
 WHERE m.organization_id=current_setting('app.organization_id')::uuid AND (selected_project IS NULL OR m.project_id=selected_project) AND m.principal_id=current_setting('app.principal_id')::uuid
   AND m.can_read AND (CASE WHEN q.principal_id=m.principal_id THEN m.can_submit ELSE m.can_manage_deployments END)
   AND (pos IS NULL OR q.id>pos) AND q.expires_at>statement_timestamp()-interval '5 minutes'
 ORDER BY q.id LIMIT least(51,greatest(1,n))
$$;

REVOKE ALL ON FUNCTION harniqo.input_inbox(uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.input_inbox(uuid,integer,uuid) TO harniqo_control;

CREATE OR REPLACE FUNCTION harniqo.input_inbox(pos uuid,n integer) RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
  SELECT * FROM harniqo.input_inbox(pos,n,NULL::uuid)
$$;

CREATE FUNCTION harniqo.output_inbox(pos uuid, n integer,selected_project uuid) RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('request',harniqo.output_request(a),
   'decided_by',a.actor,'decided_at',to_char(a.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
   'decision',a.response->>'decision','delivery',CASE WHEN a.received_at IS NOT NULL THEN 'received'
     WHEN a.claimed_at IS NOT NULL THEN 'unconfirmed' WHEN a.state IN ('expired','superseded')
     OR a.expires_at<=statement_timestamp() THEN 'invalidated' WHEN a.actor IS NOT NULL THEN 'accepted' ELSE 'waiting' END))
 FROM harniqo.output_approvals a JOIN harniqo.project_memberships m USING (organization_id,project_id)
 WHERE m.organization_id=current_setting('app.organization_id')::uuid AND (selected_project IS NULL OR m.project_id=selected_project) AND m.principal_id=current_setting('app.principal_id')::uuid
   AND m.can_read AND (m.can_approve OR m.can_manage_deployments) AND (pos IS NULL OR a.id>pos)
   AND a.expires_at>statement_timestamp()-interval '5 minutes'
 ORDER BY a.id LIMIT least(101,greatest(1,n))
$$;

REVOKE ALL ON FUNCTION harniqo.output_inbox(uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.output_inbox(uuid,integer,uuid) TO harniqo_control;

CREATE OR REPLACE FUNCTION harniqo.output_inbox(pos uuid, n integer) RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
  SELECT * FROM harniqo.output_inbox(pos,n,NULL::uuid)
$$;
