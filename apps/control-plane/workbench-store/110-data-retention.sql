-- Retention management is an independent grant. A NULL project means
-- organization scope. An organization minimum never schedules deletion by itself.
CREATE TABLE harniqo.retention_grants(
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES harniqo.workbench_organization_budgets,
  project_id uuid, principal_id uuid NOT NULL, enabled boolean NOT NULL,
  change_id uuid NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(organization_id,change_id),
  FOREIGN KEY(organization_id,project_id) REFERENCES harniqo.workbench_project_budgets
);
CREATE INDEX retention_current_grant ON harniqo.retention_grants(organization_id,principal_id,project_id,seq DESC);
CREATE TABLE harniqo.retention_history(
  organization_id uuid NOT NULL REFERENCES harniqo.workbench_organization_budgets,
  project_id uuid, actor_id uuid NOT NULL, context_project uuid NOT NULL,
  request_key text NOT NULL CHECK(length(request_key) BETWEEN 1 AND 128),
  revision integer NOT NULL CHECK(revision>0), command jsonb NOT NULL, impact jsonb NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,actor_id,request_key),
  UNIQUE NULLS NOT DISTINCT(organization_id,project_id,revision),
  FOREIGN KEY(organization_id,project_id) REFERENCES harniqo.workbench_project_budgets,
  FOREIGN KEY(organization_id,context_project) REFERENCES harniqo.workbench_project_budgets
);
REVOKE ALL ON harniqo.retention_history,harniqo.retention_grants FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;
CREATE TRIGGER immutable_retention_grants BEFORE UPDATE OR DELETE ON harniqo.retention_grants
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
CREATE TRIGGER immutable_retention_rules BEFORE UPDATE OR DELETE ON harniqo.retention_history
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();

CREATE FUNCTION harniqo.change_retention_grant(org uuid,pid uuid,actor uuid,allow_access boolean,change uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior harniqo.retention_grants;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(org::text,110));
  SELECT * INTO prior FROM harniqo.retention_grants WHERE organization_id=org AND change_id=change;
  IF FOUND THEN
    IF (prior.project_id,prior.principal_id,prior.enabled) IS DISTINCT FROM (pid,actor,allow_access)
      THEN RAISE EXCEPTION 'retention_grant_conflict'; END IF;
    RETURN;
  END IF;
  IF allow_access AND (NOT EXISTS(SELECT FROM harniqo.external_identities
      WHERE organization_id=org AND principal_id=actor AND enabled) OR
    (pid IS NOT NULL AND NOT EXISTS(SELECT FROM harniqo.project_memberships
      WHERE organization_id=org AND project_id=pid AND principal_id=actor AND can_read)))
    THEN RAISE EXCEPTION 'unknown_retention_principal'; END IF;
  INSERT INTO harniqo.retention_grants(organization_id,project_id,principal_id,enabled,change_id)
    VALUES(org,pid,actor,allow_access,change);
END $$;

CREATE FUNCTION harniqo.retention_rule(org uuid,pid uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT coalesce((SELECT jsonb_build_object('revision',revision,'days',command->'days','hold',command->'hold')
    FROM harniqo.retention_history WHERE organization_id=org AND project_id IS NOT DISTINCT FROM pid
    ORDER BY revision DESC LIMIT 1),
    '{"revision":0,"hold":false,"days":{"inputs":null,"history":null,"traces":null,"artifacts":null,"reports":null,"audit":null}}'::jsonb)
$$;

CREATE FUNCTION harniqo.retention_effective(minimums jsonb,policy jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('hold',(minimums->>'hold')::boolean OR (policy->>'hold')::boolean,
    'days',jsonb_object_agg(key,CASE WHEN value IS NOT NULL THEN greatest(value::int,(minimums->'days'->>key)::int) END))
  FROM jsonb_each_text(policy->'days')
$$;

-- Counts are a policy forecast, not authorization to erase. A physical job
-- must lock and recheck each subject, its references and any outstanding work.
CREATE FUNCTION harniqo.retention_impact(org uuid,pid uuid,minimums jsonb,proposal jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
WITH rules AS MATERIALIZED (
  SELECT p.project_id,harniqo.retention_effective(minimums,
    CASE WHEN pid IS NULL THEN harniqo.retention_rule(org,p.project_id) ELSE proposal END) AS policy
  FROM harniqo.workbench_project_budgets p WHERE p.organization_id=org AND (pid IS NULL OR p.project_id=pid)
), work AS MATERIALIZED (
  SELECT r.id,r.project_id,r.workspace_id,r.state,r.ended_at,r.input_snapshot_id,r.principal_id,
    (r.ended_at IS NULL OR EXISTS(SELECT FROM harniqo.hermes_attempts h WHERE h.run_id=r.id AND h.released_at IS NULL)
      OR EXISTS(SELECT FROM harniqo.runner_assignments a WHERE a.run_id=r.id AND a.terminal_result IS NULL)
      OR EXISTS(SELECT FROM harniqo.verification_attempts v LEFT JOIN harniqo.score_results s
          ON v.id=s.verification_attempt_id WHERE v.run_id=r.id AND s.verification_attempt_id IS NULL)) AS busy,
    (EXISTS(SELECT FROM harniqo.workbench_budget_reservations b WHERE b.run_id=r.id AND b.finalized_at IS NULL)
      OR EXISTS(SELECT FROM harniqo.run_spend_holds b WHERE b.run_id=r.id AND b.state IN ('reserved','awaiting_bill'))
      OR EXISTS(SELECT FROM harniqo.verification_spend_holds b WHERE b.run_id=r.id AND b.state IN ('reserved','awaiting_bill'))
      OR EXISTS(SELECT FROM harniqo.workspace_model_requests m WHERE m.run_id=r.id AND m.response_at IS NULL)) AS unsettled
  FROM harniqo.runs r JOIN rules USING(project_id) WHERE r.organization_id=org
), records AS MATERIALIZED (
  SELECT w.*,bool_or(busy OR unsettled) OVER (PARTITION BY project_id,workspace_id) AS blocked FROM work w
), inventory(project_id,category,since,blocked) AS (
  SELECT project_id,'history',ended_at,blocked FROM records
  UNION ALL SELECT r.project_id,'traces',r.ended_at,r.blocked FROM records r
    WHERE EXISTS(SELECT FROM harniqo.run_events e WHERE e.run_id=r.id)
  UNION ALL SELECT r.project_id,'artifacts',greatest(r.ended_at,a.published_at),r.blocked
    FROM harniqo.workbench_artifacts a JOIN records r ON r.id=a.run_id
  UNION ALL SELECT u.project_id,'inputs',greatest(u.verified_at,max(r.ended_at)),
    bool_or(r.id IS NULL OR r.blocked OR EXISTS(SELECT FROM harniqo.run_targets t
      WHERE (t.organization_id,t.project_id,t.principal_id,t.input_snapshot_id)=(org,u.project_id,u.principal_id,f.snapshot_id))
      OR EXISTS(SELECT FROM harniqo.session_branches b WHERE
        (b.organization_id,b.project_id,b.principal_id,b.transfer_snapshot_id)=(org,u.project_id,u.principal_id,f.snapshot_id))
      OR EXISTS(SELECT FROM harniqo.comparisons c WHERE
        (c.organization_id,c.project_id,c.principal_id,c.input_snapshot_id)=(org,u.project_id,u.principal_id,f.snapshot_id)))
    FROM harniqo.workbench_uploads u JOIN rules USING(project_id)
    JOIN harniqo.input_snapshot_files f ON f.file_id=u.id
    LEFT JOIN records r ON (r.project_id,r.principal_id,r.input_snapshot_id)=(u.project_id,u.principal_id,f.snapshot_id)
    WHERE u.organization_id=org AND u.state='ready' GROUP BY u.project_id,u.id,u.verified_at
  UNION ALL SELECT r.project_id,'audit',greatest(r.ended_at,a.recorded_at),r.blocked
    FROM harniqo.output_approval_audit a JOIN harniqo.output_approvals b ON b.id=a.approval_id JOIN records r ON r.id=b.run_id
  UNION ALL SELECT r.project_id,'audit',greatest(r.ended_at,a.recorded_at),r.blocked
    FROM harniqo.input_audit a JOIN harniqo.input_requests b ON b.id=a.request_id JOIN records r ON r.id=b.run_id
  UNION ALL SELECT c.project_id,'reports',greatest(c.created_at,max(r.ended_at)),
    bool_or(j.comparison_id IS NULL OR (j.issue IS NULL AND (r.id IS NULL OR r.blocked)))
    FROM harniqo.comparisons c JOIN rules USING(project_id)
    LEFT JOIN harniqo.comparison_jobs j ON j.comparison_id=c.id LEFT JOIN records r ON r.id=j.run_id
    WHERE c.organization_id=org GROUP BY c.id
  UNION ALL SELECT e.project_id,'reports',greatest(e.created_at,max(r.ended_at)),
    bool_or(j.experiment_id IS NULL OR (j.issue IS NULL AND (r.id IS NULL OR r.blocked)))
    FROM harniqo.experiment_manifests e JOIN rules USING(project_id)
    LEFT JOIN harniqo.trials t ON t.experiment_id=e.id LEFT JOIN harniqo.trial_jobs j
      ON (j.experiment_id,j.ordinal)=(t.experiment_id,t.ordinal) LEFT JOIN records r ON r.id=j.run_id
    WHERE e.organization_id=org GROUP BY e.id
), counts AS (
  SELECT i.category,count(*) AS total,count(*) FILTER(WHERE i.blocked OR (p.policy->>'hold')::boolean) AS protected,
    count(*) FILTER(WHERE NOT i.blocked AND NOT (p.policy->>'hold')::boolean AND
      i.since<=statement_timestamp()-(p.policy->'days'->>i.category)::integer*interval '24 hours') AS due
  FROM inventory i JOIN rules p USING(project_id) GROUP BY i.category
)
SELECT jsonb_build_object('projects',(SELECT count(*) FROM rules),
  'active_runs',(SELECT count(*) FROM records WHERE ended_at IS NULL AND state<>'reconciling'),
  'uncertain_runs',(SELECT count(*) FROM records WHERE state='reconciling'),
  'unsettled_runs',(SELECT count(*) FROM records WHERE unsettled),
  'categories',(SELECT jsonb_object_agg(k,jsonb_build_object('total',coalesce(total,0),
    'protected',coalesce(protected,0),'due',coalesce(due,0)))
    FROM jsonb_object_keys(minimums->'days') k LEFT JOIN counts ON category=k))
$$;

CREATE FUNCTION harniqo.retention_settings(pid uuid,request text,body jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  org_admin boolean; project_admin boolean; target uuid;
  o jsonb; p jsonb; proposed_o jsonb; proposed_p jsonb;
  forecast jsonb; preview jsonb; token text; committed integer;
  prior harniqo.retention_history;
BEGIN
  IF body IS NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended(org::text,110));
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended(org::text,110));
  END IF;
  PERFORM FROM harniqo.project_memberships m JOIN harniqo.external_identities e USING(organization_id,principal_id)
    WHERE m.organization_id=org AND m.project_id=pid AND m.principal_id=actor AND m.can_read AND e.enabled
    FOR SHARE OF m,e;
  IF NOT FOUND THEN RAISE EXCEPTION 'retention_denied' USING ERRCODE='HQ403'; END IF;
  org_admin:=coalesce((SELECT enabled FROM harniqo.retention_grants WHERE organization_id=org
    AND principal_id=actor AND project_id IS NULL ORDER BY seq DESC LIMIT 1),false);
  project_admin:=org_admin OR coalesce((SELECT enabled FROM harniqo.retention_grants WHERE organization_id=org
    AND principal_id=actor AND project_id=pid ORDER BY seq DESC LIMIT 1),false);
  o:=harniqo.retention_rule(org,NULL);
  p:=harniqo.retention_rule(org,pid);
  IF body IS NOT NULL THEN
    IF NOT project_admin OR (body->>'scope'='organization' AND NOT org_admin)
      THEN RAISE EXCEPTION 'retention_denied' USING ERRCODE='HQ403'; END IF;
    IF request IS NULL OR length(request) NOT BETWEEN 1 AND 128 OR jsonb_typeof(body)<>'object'
      OR NOT body ?& ARRAY['scope','organization_revision','project_revision','reason','days','hold','confirmation']
      OR body-ARRAY['scope','organization_revision','project_revision','reason','days','hold','confirmation']<>'{}'
      OR coalesce(body->>'scope','') NOT IN ('organization','project')
      OR jsonb_typeof(body->'reason')<>'string' OR length(btrim(body->>'reason'))=0
      OR length(body->>'reason')>240 OR body->>'reason' ~ '[[:cntrl:]]'
      OR jsonb_typeof(body->'hold')<>'boolean' OR jsonb_typeof(body->'days')<>'object'
      OR NOT (body->'days') ?& ARRAY['inputs','history','traces','artifacts','reports','audit']
      OR (body->'days')-ARRAY['inputs','history','traces','artifacts','reports','audit']<>'{}'
      OR EXISTS(SELECT FROM jsonb_each(body->'days') WHERE value<>'null' AND
          (jsonb_typeof(value)<>'number' OR value::text !~ '^[1-9][0-9]{0,4}$' OR value>'36500'::jsonb))
      THEN RAISE EXCEPTION 'invalid_retention' USING ERRCODE='HQ400'; END IF;
    SELECT * INTO prior FROM harniqo.retention_history
      WHERE organization_id=org AND actor_id=actor AND request_key=request;
    IF FOUND THEN
      IF prior.context_project<>pid OR prior.command<>body
        THEN RAISE EXCEPTION 'retention_key_conflict' USING ERRCODE='HQ109'; END IF;
      committed:=prior.revision;
    ELSE
      IF body->'organization_revision'<>o->'revision' OR body->'project_revision'<>p->'revision'
        THEN RAISE EXCEPTION 'retention_changed' USING ERRCODE='HQ062'; END IF;
      target:=CASE WHEN body->>'scope'='project' THEN pid END;
      proposed_o:=CASE WHEN target IS NULL THEN body ELSE o END;
      proposed_p:=CASE WHEN target IS NULL THEN p ELSE body END;
      forecast:=harniqo.retention_impact(org,target,proposed_o,proposed_p);
      token:=encode(sha256(convert_to(jsonb_build_array(org,pid,actor,request,body-'confirmation',forecast)::text,'UTF8')),'hex');
      IF body->'confirmation'='null' THEN
        preview:=jsonb_build_object('scope',body->'scope','confirmation',token,'impact',forecast,
          'effective',harniqo.retention_effective(proposed_o,proposed_p));
      ELSE
        IF body->>'confirmation' IS DISTINCT FROM token
          THEN RAISE EXCEPTION 'retention_changed' USING ERRCODE='HQ062'; END IF;
        committed:=1+(CASE WHEN target IS NULL THEN o ELSE p END->>'revision')::integer;
        INSERT INTO harniqo.retention_history(organization_id,project_id,actor_id,context_project,
          request_key,revision,command,impact) VALUES(org,target,actor,pid,request,committed,body,forecast);
        o:=harniqo.retention_rule(org,NULL);
        p:=harniqo.retention_rule(org,pid);
      END IF;
    END IF;
  END IF;
  RETURN jsonb_build_object('organization_id',org,'project_id',pid,'organization',o,'project',p,
    'can_manage_organization',org_admin,'can_manage_project',project_admin,
    'effective',harniqo.retention_effective(o,p),'preview',preview,'committed_revision',committed);
END $$;
REVOKE ALL ON FUNCTION harniqo.change_retention_grant(uuid,uuid,uuid,boolean,uuid),
  harniqo.retention_rule(uuid,uuid),harniqo.retention_effective(jsonb,jsonb),
  harniqo.retention_impact(uuid,uuid,jsonb,jsonb),harniqo.retention_settings(uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.retention_settings(uuid,text,jsonb) TO harniqo_control;
