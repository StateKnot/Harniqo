-- Access is opt-in through the initialized team. Existing installations keep
-- their personal view until the operator assigns the first organization owner.
CREATE FUNCTION harniqo.shared_reader(org uuid,pid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT org=nullif(current_setting('app.organization_id',true),'')::uuid AND EXISTS (
    SELECT FROM harniqo.team_members a JOIN harniqo.project_memberships m USING(organization_id,principal_id)
      JOIN harniqo.team_projects p USING(organization_id,project_id)
    WHERE a.organization_id=org AND m.project_id=pid AND m.can_read
      AND m.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
      AND EXISTS(SELECT FROM harniqo.external_identities i WHERE i.organization_id=org
        AND i.principal_id=m.principal_id AND i.enabled))
$$;
REVOKE ALL ON FUNCTION harniqo.shared_reader(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.shared_reader(uuid,uuid) TO harniqo_control;

-- Only the scoped read endpoints opt into project visibility. Never broaden
-- command, upload, execution, rerun or personal session permissions.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['runs','run_events','attempt_model_usage','attempt_environment_usage',
    'run_rate_snapshots','workbench_artifacts'] LOOP
    EXECUTE format('CREATE POLICY shared_run_read ON harniqo.%I FOR SELECT TO harniqo_control USING (
      %I=nullif(current_setting(''app.read_run_id'',true),'''')::uuid
      AND harniqo.shared_reader(organization_id,project_id))',t,CASE WHEN t='runs' THEN 'id' ELSE 'run_id' END);
  END LOOP;
END $$;
CREATE POLICY shared_artifact_read ON harniqo.workbench_artifacts FOR SELECT TO harniqo_control USING (
  id=nullif(current_setting('app.read_artifact_id',true),'')::uuid
  AND harniqo.shared_reader(organization_id,project_id));

-- The foreign key still records the immutable submitter. Each reader advances
-- only their own cursor, including when the submitter has left the project.
ALTER TABLE harniqo.task_reads ADD COLUMN reader_id uuid;
UPDATE harniqo.task_reads SET reader_id=principal_id;
ALTER TABLE harniqo.task_reads ALTER COLUMN reader_id SET NOT NULL,
  DROP CONSTRAINT task_reads_pkey, ADD PRIMARY KEY(run_id,reader_id);
CREATE INDEX tasks_by_project ON harniqo.runs(organization_id,project_id,accepted_at DESC,id DESC);

CREATE OR REPLACE FUNCTION harniqo.mark_task_read(pid uuid,rid uuid,expected bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid;
  who uuid:=current_setting('app.principal_id')::uuid; actual bigint; author uuid;
BEGIN
  SELECT r.revision,r.principal_id INTO actual,author FROM harniqo.runs r
    JOIN harniqo.project_memberships m USING(organization_id,project_id)
    WHERE (r.organization_id,r.project_id,m.principal_id,r.id)=(org,pid,who,rid) AND m.can_read
      AND (r.principal_id=who OR harniqo.shared_reader(org,pid)) FOR SHARE OF r,m;
  IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
  IF actual<>expected THEN RETURN 'REVISION_CONFLICT'; END IF;
  INSERT INTO harniqo.task_reads(organization_id,project_id,principal_id,run_id,revision,reader_id)
    VALUES(org,pid,author,rid,actual,who)
    ON CONFLICT(run_id,reader_id) DO UPDATE SET revision=excluded.revision
    WHERE harniqo.task_reads.revision<excluded.revision;
  RETURN 'OK';
END $$;

CREATE OR REPLACE FUNCTION harniqo.task_page(kind text,needle text,before_time timestamptz,before_id uuid,n integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH membership AS MATERIALIZED (
  SELECT *,harniqo.shared_reader(organization_id,project_id) AS shared FROM harniqo.project_memberships
  WHERE organization_id=current_setting('app.organization_id')::uuid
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

CREATE OR REPLACE FUNCTION harniqo.terminal_activity_state(p_run uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
  SELECT CASE WHEN h.native_event_state IN ('closed','truncated','limited') THEN h.native_event_state
              ELSE 'unavailable' END
  FROM harniqo.hermes_attempts h JOIN harniqo.runs r
    ON (r.organization_id,r.project_id,r.principal_id,r.id) =
       (h.organization_id,h.project_id,h.principal_id,h.run_id)
  JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id)=(r.organization_id,r.project_id)
  WHERE r.id=p_run AND r.ended_at IS NOT NULL AND m.can_read
    AND (r.principal_id=m.principal_id OR (p_run=nullif(current_setting('app.read_run_id',true),'')::uuid
        AND harniqo.shared_reader(m.organization_id,m.project_id))) AND (h.native_run_id IS NOT NULL OR EXISTS(
      SELECT FROM harniqo.runner_assignments a WHERE a.attempt_id=h.attempt_id AND a.vm_interruption='{"unconfirmed":true}'::jsonb))
    AND r.organization_id=nullif(current_setting('app.organization_id', true),'')::uuid
    AND m.principal_id=nullif(current_setting('app.principal_id', true),'')::uuid
$function$;

CREATE OR REPLACE FUNCTION harniqo.run_execution_reference(p_run uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('attempt_id',h.attempt_id,'native_run_id',h.native_run_id))
    FROM harniqo.runs r
    JOIN harniqo.hermes_attempts h
      ON (h.organization_id,h.project_id,h.principal_id,h.run_id,h.workspace_id,h.deployment_revision_id)
       = (r.organization_id,r.project_id,r.principal_id,r.id,r.workspace_id,r.deployment_revision_id)
    JOIN harniqo.project_memberships m
      ON (m.organization_id,m.project_id)=(r.organization_id,r.project_id)
    WHERE r.id=p_run AND m.can_read
    AND (r.principal_id=m.principal_id OR (p_run=nullif(current_setting('app.read_run_id',true),'')::uuid
        AND harniqo.shared_reader(m.organization_id,m.project_id)))
      AND r.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND m.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
      AND (r.active_attempt_id IS NULL OR r.active_attempt_id=h.attempt_id)
      AND (h.native_run_id IS NULL OR r.native_session @> jsonb_build_object(
        'native_id',h.native_session_id,'runtime_instance_id',h.runtime_instance_id,
        'instance_generation',h.instance_generation,'harness_release_id',h.harness_release_id,'workspace_id',h.workspace_id))
    ORDER BY h.lease_generation DESC LIMIT 1
$$;
