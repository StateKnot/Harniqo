-- Archiving only organizes personal tasks. The historical execution, shared
-- workspace, task read marker and billing records keep their own lifetimes.
CREATE INDEX runs_workspace_retention ON harniqo.runs(organization_id,project_id,workspace_id);
CREATE INDEX runs_input_retention ON harniqo.runs(organization_id,project_id,principal_id,input_snapshot_id);
CREATE INDEX branches_source_retention ON harniqo.session_branches(source_run_id);
CREATE TABLE harniqo.task_archive_commands(
  organization_id uuid NOT NULL,project_id uuid NOT NULL,principal_id uuid NOT NULL,
  request_key text NOT NULL CHECK(length(request_key) BETWEEN 16 AND 128),
  anchor uuid NOT NULL,command jsonb NOT NULL,changed integer NOT NULL CHECK(changed>0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,principal_id,request_key)
);
CREATE TABLE harniqo.task_archives(
  organization_id uuid NOT NULL,project_id uuid NOT NULL,principal_id uuid NOT NULL,
  run_id uuid PRIMARY KEY,archived boolean NOT NULL,request_key text NOT NULL,
  FOREIGN KEY(organization_id,project_id,principal_id,run_id)
    REFERENCES harniqo.runs(organization_id,project_id,principal_id,id) ON DELETE CASCADE,
  FOREIGN KEY(organization_id,principal_id,request_key)
    REFERENCES harniqo.task_archive_commands
);
REVOKE ALL ON harniqo.task_archives,harniqo.task_archive_commands
  FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api,harniqo_runner_operator;
CREATE TRIGGER immutable_task_archive_commands BEFORE UPDATE OR DELETE ON harniqo.task_archive_commands
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();

-- Only the anchor owner's run(s) enter the inventory. Separate workspace
-- counts also protect a finished turn while another turn still has a writer.
CREATE FUNCTION harniqo.task_inventory(org uuid,pid uuid,actor uuid,rid uuid,sid uuid,whole boolean,policy jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
WITH chosen AS MATERIALIZED (
  SELECT r.id,r.revision,r.workspace_id,r.input_snapshot_id,r.ended_at,r.last_seq,
    coalesce(a.archived,false) AS archived,a.request_key
  FROM harniqo.runs r LEFT JOIN harniqo.task_archives a ON a.run_id=r.id
  WHERE (r.organization_id,r.project_id,r.principal_id,r.session_id)=(org,pid,actor,sid)
    AND (whole OR r.id=rid)
), workspace AS MATERIALIZED (
  SELECT r.id,r.state,r.ended_at FROM harniqo.runs r
  WHERE (r.organization_id,r.project_id)=(org,pid) AND r.workspace_id IN (SELECT workspace_id FROM chosen)
), files AS (
  SELECT u.id,greatest(u.verified_at,max(r.ended_at)) AS since
  FROM chosen r JOIN harniqo.input_snapshot_files f ON
    (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(org,pid,actor,r.input_snapshot_id)
  JOIN harniqo.workbench_uploads u ON u.id=f.file_id AND u.state='ready'
  GROUP BY u.id,u.verified_at
), shared AS (
  SELECT DISTINCT f.file_id FROM files u JOIN harniqo.input_snapshot_files f ON (f.organization_id,f.project_id,f.principal_id,f.file_id)=(org,pid,actor,u.id)
  WHERE EXISTS(SELECT FROM harniqo.runs r WHERE (r.organization_id,r.project_id,r.principal_id,r.input_snapshot_id)
    =(org,pid,actor,f.snapshot_id) AND NOT EXISTS(SELECT FROM chosen c WHERE c.id=r.id))
    OR NOT EXISTS(SELECT FROM chosen c WHERE c.input_snapshot_id=f.snapshot_id)
    OR EXISTS(SELECT FROM harniqo.run_targets t WHERE (t.organization_id,t.project_id,t.principal_id,t.input_snapshot_id)
      =(org,pid,actor,f.snapshot_id))
    OR EXISTS(SELECT FROM harniqo.session_branches b WHERE (b.organization_id,b.project_id,b.principal_id,b.transfer_snapshot_id)
      =(org,pid,actor,f.snapshot_id))
    OR EXISTS(SELECT FROM harniqo.comparisons c WHERE (c.organization_id,c.project_id,c.principal_id,c.input_snapshot_id)
      =(org,pid,actor,f.snapshot_id))
    OR EXISTS(SELECT FROM harniqo.comparison_jobs j WHERE (j.organization_id,j.project_id,j.principal_id,j.snapshot_id)
      =(org,pid,actor,f.snapshot_id))
    OR EXISTS(SELECT FROM harniqo.trial_jobs j WHERE (j.organization_id,j.project_id,j.principal_id,j.snapshot_id)
      =(org,pid,actor,f.snapshot_id))
), reports AS (
  SELECT j.run_id,j.comparison_id AS report,c.created_at FROM chosen r JOIN harniqo.comparison_jobs j ON j.run_id=r.id
    JOIN harniqo.comparisons c ON c.id=j.comparison_id
  UNION ALL
  SELECT j.run_id,j.experiment_id,e.created_at FROM chosen r JOIN harniqo.trial_jobs j ON j.run_id=r.id
    JOIN harniqo.experiment_manifests e ON e.id=j.experiment_id
), branches AS (
  SELECT b.source_run_id FROM harniqo.session_branches b JOIN chosen r ON r.id=b.source_run_id
), inventory(category,since,linked) AS (
  SELECT 'history',r.ended_at,EXISTS(SELECT FROM branches b WHERE b.source_run_id=r.id)
    OR EXISTS(SELECT FROM reports p WHERE p.run_id=r.id) FROM chosen r
  UNION ALL SELECT 'inputs',u.since,s.file_id IS NOT NULL FROM files u LEFT JOIN shared s ON s.file_id=u.id
  UNION ALL SELECT 'traces',r.ended_at,false FROM chosen r WHERE EXISTS(SELECT FROM harniqo.run_events e WHERE e.run_id=r.id)
  UNION ALL SELECT 'artifacts',greatest(r.ended_at,a.published_at),EXISTS(SELECT FROM reports p WHERE p.run_id=r.id)
    FROM chosen r JOIN harniqo.workbench_artifacts a ON a.run_id=r.id
  UNION ALL SELECT 'reports',greatest(max(p.created_at),max(r.ended_at)),true
    FROM reports p JOIN chosen r ON r.id=p.run_id GROUP BY p.report
  UNION ALL SELECT 'audit',greatest(r.ended_at,a.recorded_at),false FROM chosen r
    JOIN harniqo.output_approvals b ON b.run_id=r.id JOIN harniqo.output_approval_audit a ON a.approval_id=b.id
  UNION ALL SELECT 'audit',greatest(r.ended_at,a.recorded_at),false FROM chosen r
    JOIN harniqo.input_requests b ON b.run_id=r.id JOIN harniqo.input_audit a ON a.request_id=b.id
), deadlines AS (
  SELECT category,linked,since+(policy->'days'->>category)::int*interval '24 hours' AS deadline FROM inventory
), totals AS (
  SELECT category,count(*) AS total,count(*) FILTER(WHERE linked) AS linked,
    count(*) FILTER(WHERE deadline>statement_timestamp()) AS pending,max(deadline) AS latest
  FROM deadlines GROUP BY category
)
SELECT jsonb_build_object(
  'members',(SELECT jsonb_agg(jsonb_build_array(id,revision,last_seq,request_key) ORDER BY id) FROM chosen),
  'runs',(SELECT count(*) FROM chosen),'archived',(SELECT count(*) FROM chosen WHERE archived),
  'active_runs',(SELECT count(*) FROM workspace WHERE ended_at IS NULL AND state<>'reconciling'),
  'uncertain_runs',(SELECT count(*) FROM workspace WHERE state='reconciling'),
  'pending_writers',(SELECT count(*) FROM workspace r WHERE
    EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.run_id=r.id AND h.released_at IS NULL)
    OR EXISTS(SELECT FROM harniqo.runner_assignments a WHERE a.run_id=r.id AND a.terminal_result IS NULL)
    OR EXISTS(SELECT FROM harniqo.verification_attempts v LEFT JOIN harniqo.score_results s ON s.verification_attempt_id=v.id
      WHERE v.run_id=r.id AND s.verification_attempt_id IS NULL)),
  'unsettled_runs',(SELECT count(*) FROM workspace r WHERE
    EXISTS(SELECT FROM harniqo.workbench_budget_reservations b WHERE b.run_id=r.id AND b.finalized_at IS NULL)
    OR EXISTS(SELECT FROM harniqo.run_spend_holds b WHERE b.run_id=r.id AND b.state IN ('reserved','awaiting_bill'))
    OR EXISTS(SELECT FROM harniqo.verification_spend_holds b WHERE b.run_id=r.id AND b.state IN ('reserved','awaiting_bill'))
    OR EXISTS(SELECT FROM harniqo.workspace_model_requests m WHERE m.run_id=r.id AND m.response_at IS NULL)),
  'managed_instances',(SELECT count(*) FROM harniqo.deployment_preparations p WHERE
    (p.organization_id,p.project_id)=(org,pid) AND p.workspace_id IN (SELECT workspace_id FROM chosen) AND p.state<>'cleaned'),
  'branches',(SELECT count(*) FROM branches),'effective',policy,
  'categories',(SELECT jsonb_object_agg(k,jsonb_build_object('total',coalesce(total,0),'linked',coalesce(linked,0),
    'within_retention',coalesce(pending,0),'retain_until',to_char(latest AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
    FROM jsonb_object_keys(policy->'days') k LEFT JOIN totals ON category=k))
$$;

CREATE FUNCTION harniqo.task_disposition(pid uuid,rid uuid,request text,body jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=current_setting('app.organization_id')::uuid;
  actor uuid:=current_setting('app.principal_id')::uuid;
  sid uuid; settings jsonb; inventory jsonb; token text;
  whole boolean:=body->>'scope'='session'; operation text:=body->>'action';
  prior harniqo.task_archive_commands; receipt jsonb; affected int; written int;
BEGIN
  IF request IS NULL OR request !~ '^[A-Za-z0-9._:-]{16,128}$' OR body IS NULL OR jsonb_typeof(body)<>'object'
    OR body-ARRAY['scope','action','confirmation']<>'{}' OR NOT body ? 'confirmation'
    OR coalesce(body->>'scope','') NOT IN ('run','session') OR coalesce(operation,'') NOT IN ('preview','archive','restore')
    OR (operation='preview')<>(body->'confirmation'='null')
    THEN RAISE EXCEPTION 'invalid_command' USING ERRCODE='HQ400'; END IF;
  -- Acquires shared policy and membership locks, including on replay.
  settings:=harniqo.retention_settings(pid,NULL,NULL);
  SELECT session_id INTO sid FROM harniqo.runs WHERE
    (organization_id,project_id,principal_id,id)=(org,pid,actor,rid);
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_task' USING ERRCODE='HQ403'; END IF;
  IF operation<>'preview' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(org::text||actor::text||request,111));
    PERFORM pg_advisory_xact_lock(hashtextextended(sid::text,111));
  END IF;
  SELECT * INTO prior FROM harniqo.task_archive_commands
    WHERE (organization_id,principal_id,request_key)=(org,actor,request);
  IF FOUND THEN
    IF (prior.project_id,prior.anchor,prior.command) IS DISTINCT FROM (pid,rid,body)
      THEN RAISE EXCEPTION 'archive_key_conflict' USING ERRCODE='HQ109'; END IF;
    receipt:=jsonb_build_object('action',operation,'changed',prior.changed);
  END IF;
  inventory:=harniqo.task_inventory(org,pid,actor,rid,sid,whole,settings->'effective');
  token:=encode(sha256(convert_to(jsonb_build_array(org,pid,actor,rid,sid,whole,request,
    settings->'organization'->'revision',settings->'project'->'revision',inventory)::text,'UTF8')),'hex');
  IF operation<>'preview' AND receipt IS NULL THEN
    affected:=CASE WHEN operation='archive' THEN (inventory->>'runs')::int-(inventory->>'archived')::int
      ELSE (inventory->>'archived')::int END;
    IF body->>'confirmation' IS DISTINCT FROM token OR affected=0 OR
      (operation='archive' AND (inventory->>'active_runs'<>'0' OR inventory->>'uncertain_runs'<>'0'
        OR inventory->>'pending_writers'<>'0'))
      THEN RAISE EXCEPTION 'archive_changed' USING ERRCODE='HQ062'; END IF;
    INSERT INTO harniqo.task_archive_commands(organization_id,project_id,principal_id,request_key,anchor,command,changed)
      VALUES(org,pid,actor,request,rid,body,affected);
    -- Never include a new turn arriving after the reviewed snapshot.
    INSERT INTO harniqo.task_archives AS a(organization_id,project_id,principal_id,run_id,archived,request_key)
      SELECT org,pid,actor,(member->>0)::uuid,operation='archive',request
      FROM jsonb_array_elements(inventory->'members') member
      WHERE operation='archive' OR member->>3 IS NOT NULL
      ON CONFLICT(run_id) DO UPDATE SET archived=excluded.archived,request_key=excluded.request_key
      WHERE a.archived<>excluded.archived;
    GET DIAGNOSTICS written=ROW_COUNT;
    IF written<>affected THEN RAISE EXCEPTION 'archive_changed' USING ERRCODE='HQ062'; END IF;
    receipt:=jsonb_build_object('action',operation,'changed',affected);
    inventory:=harniqo.task_inventory(org,pid,actor,rid,sid,whole,settings->'effective');
  END IF;
  RETURN (inventory-'members')||jsonb_build_object('organization_id',org,'project_id',pid,'run_id',rid,
    'session_id',sid,'scope',body->'scope','confirmation',token,'committed',receipt);
END $$;
REVOKE ALL ON FUNCTION harniqo.task_inventory(uuid,uuid,uuid,uuid,uuid,boolean,jsonb),
  harniqo.task_disposition(uuid,uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.task_disposition(uuid,uuid,text,jsonb) TO harniqo_control;

-- Keep the same personal history and delegated alerts as migration 053.
CREATE OR REPLACE FUNCTION harniqo.task_page(kind text,needle text,before_time timestamptz,before_id uuid,n integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH membership AS MATERIALIZED (
  SELECT * FROM harniqo.project_memberships
  WHERE organization_id=current_setting('app.organization_id')::uuid
    AND principal_id=current_setting('app.principal_id')::uuid AND can_read
), visible AS NOT MATERIALIZED (
  SELECT r.*, m.can_manage_deployments, coalesce(v.revision,0)<r.revision AS unread,coalesce(a.archived,false) AS archived
  FROM membership m JOIN harniqo.runs r USING(organization_id,project_id,principal_id)
  LEFT JOIN harniqo.task_reads v ON v.run_id=r.id
  LEFT JOIN harniqo.task_archives a ON a.run_id=r.id
), page AS (
  SELECT r.accepted_at,r.id,jsonb_strip_nulls(jsonb_build_object(
    'id',r.id,'state',r.state,'revision',r.revision,'unread',r.unread,'prompt_preview',left(r.prompt,200),
    'accepted_at',to_char(r.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'target',jsonb_build_object('id',t.deployment_id,'name',t.deployment_name,'harness',t.harness,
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
    AND r.archived=(kind='archived')
    AND CASE kind WHEN 'archived' THEN true WHEN 'all' THEN true WHEN 'unread' THEN r.unread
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
