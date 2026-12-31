-- OpenClaw starts on a dedicated pre-bound target. The managed provisioner
-- still builds Hermes images, so it must reject OpenClaw publications.
CREATE OR REPLACE FUNCTION harniqo.missing_features(doc jsonb,features text[],files_enabled boolean) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT ARRAY(SELECT DISTINCT f FROM unnest(features) f WHERE
    doc IS NULL OR coalesce(doc->>'harness','') NOT IN ('hermes','openclaw')
    OR (doc->>'harness'='openclaw' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '2026.10.8'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad'
      OR f IN ('tool_approval','clarification','strong_stop')))
    OR doc->>'integration_mode' IS DISTINCT FROM 'managed_native'
    OR doc->>'stage' NOT IN ('stable','preview')
    OR doc->'features'->(CASE WHEN f='strong_stop' THEN 'reliable_stop' ELSE f END)->>'status' IS DISTINCT FROM 'supported'
    OR (f='strong_stop' AND doc->>'stop_guarantee' NOT IN ('process_tree','workspace_vm'))
    OR (f='files' AND NOT files_enabled) ORDER BY f)
$$;

CREATE OR REPLACE FUNCTION harniqo.check_release_publish() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE required text[]; expected_profile text;
BEGIN
  SELECT a.required_features||ARRAY['new_session'] INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(NEW.organization_id,NEW.project_id,NEW.deployment_id);
  SELECT CASE WHEN EXISTS(SELECT FROM harniqo.vm_preparation_hosts h WHERE
    (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)=
    (NEW.organization_id,NEW.project_id,(NEW.snapshot->>'execution_target_id')::uuid,
     nullif(current_setting('app.platform_epoch',true),'')::uuid)) THEN 'workspace_vm' ELSE 'dedicated' END INTO expected_profile;
  PERFORM 1 FROM harniqo.runtime_releases c WHERE retired_at IS NULL
    AND c.manifest->>'profile'=expected_profile AND c.manifest->>'harness'='hermes'
    AND (c.manifest->>'harness_release_id',c.manifest->>'adapter_release_id',c.manifest->>'image_digest')=
        (NEW.snapshot->>'harness_release_id',NEW.snapshot->>'adapter_release_id',NEW.snapshot->>'image_digest')
    AND harniqo.missing_features(c.manifest,required,true)='{}' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='CAPABILITY_UNSUPPORTED'; END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION harniqo.session_capabilities(pid uuid,sid uuid,requested text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE t harniqo.run_targets; required text[]; doc jsonb; expected_profile text;
BEGIN
  SELECT rt.* INTO t FROM harniqo.run_targets rt JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE rt.organization_id=current_setting('app.organization_id')::uuid AND rt.principal_id=current_setting('app.principal_id')::uuid
      AND rt.project_id=pid AND rt.session_id=sid AND m.can_read;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT a.required_features INTO STRICT required FROM harniqo.deployment_admissions a
    WHERE (a.organization_id,a.project_id,a.deployment_id)=(t.organization_id,pid,t.deployment_id) FOR SHARE;
  required:=ARRAY(SELECT DISTINCT f FROM unnest(required||requested||ARRAY['new_session']) f ORDER BY f);
  expected_profile:=CASE WHEN EXISTS(SELECT FROM harniqo.runner_routes rr JOIN harniqo.runner_vm_slots v USING(route_id)
      WHERE rr.session_id=sid AND v.workspace_id=t.workspace_id) THEN 'workspace_vm' ELSE 'dedicated' END;
  SELECT c.manifest INTO doc FROM harniqo.hermes_execution_bindings b
    LEFT JOIN harniqo.deployment_configuration_revisions r ON
      (r.organization_id,r.project_id,r.deployment_id,r.deployment_revision_id,r.configuration_revision_id)=
      (t.organization_id,pid,t.deployment_id,t.deployment_revision_id,t.configuration_revision_id)
    LEFT JOIN harniqo.legacy_runtime_links l ON (l.session_id,l.deployment_revision_id)=(sid,t.deployment_revision_id)
    JOIN harniqo.runtime_releases c ON c.retired_at IS NULL AND c.manifest->>'profile'=expected_profile
      AND c.manifest->>'harness'=t.harness AND (t.harness='hermes' OR r.deployment_revision_id IS NULL)
      AND c.manifest->>'integration_mode'='managed_native' AND c.manifest->>'harness_release_id'=b.harness_release_id::text
      AND CASE WHEN r.deployment_revision_id IS NULL THEN c.id=l.release_id ELSE
        (c.manifest->>'harness_release_id',c.manifest->>'adapter_release_id',c.manifest->>'image_digest')=
        (r.snapshot->>'harness_release_id',r.snapshot->>'adapter_release_id',r.snapshot->>'image_digest') END
    WHERE (b.organization_id,b.project_id,b.principal_id,b.execution_target_id,b.deployment_revision_id,b.workspace_id)=
      (t.organization_id,pid,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id) FOR SHARE OF c;
  RETURN jsonb_build_object('deployment_revision_id',t.deployment_revision_id,'release',doc,
    'required_capabilities',required,'missing',harniqo.missing_features(doc,required,t.accepts_files));
END $$;

CREATE OR REPLACE FUNCTION harniqo.task_page(kind text,needle text,before_time timestamptz,before_id uuid,n integer)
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

-- Replace only the original source/precision constraint, retaining the count checks.
DO $$
DECLARE prior name;
BEGIN
  SELECT conname INTO STRICT prior FROM pg_constraint WHERE conrelid='harniqo.attempt_model_usage'::regclass
    AND contype='c' AND pg_get_constraintdef(oid) LIKE '%hermes_admission_usage%';
  EXECUTE format('ALTER TABLE harniqo.attempt_model_usage DROP CONSTRAINT %I',prior);
END $$;
ALTER TABLE harniqo.attempt_model_usage ADD CONSTRAINT native_measurement_origin CHECK (
    (precision,source) IN (('actual','hermes_admission_usage'),('actual','openclaw_history_usage'),('unknown','unavailable')));
CREATE FUNCTION harniqo.measurement_origin() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE runtime text;
BEGIN
  SELECT t.harness INTO STRICT runtime FROM harniqo.runs r JOIN harniqo.run_targets t
    USING(organization_id,project_id,principal_id,session_id)
    WHERE (r.organization_id,r.project_id,r.principal_id,r.id)=(NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.run_id);
  IF runtime='openclaw' THEN
    NEW.source:='openclaw_history_usage';
  ELSIF NEW.source='openclaw_history_usage' THEN
    RAISE EXCEPTION 'measurement_runtime_mismatch';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.measurement_origin() FROM PUBLIC;
CREATE TRIGGER measurement_origin BEFORE INSERT ON harniqo.attempt_model_usage
  FOR EACH ROW WHEN (NEW.precision='actual') EXECUTE FUNCTION harniqo.measurement_origin();
