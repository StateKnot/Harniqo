-- One immutable matrix. Execution and verification attempts reference this
-- denominator, never insert replacement trials for retries.
CREATE TABLE harniqo.experiment_manifests(
  organization_id uuid NOT NULL,project_id uuid NOT NULL,author_id uuid NOT NULL,
  id uuid PRIMARY KEY,dataset_id uuid NOT NULL,request_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),manifest jsonb NOT NULL,
  UNIQUE(organization_id,project_id,id),UNIQUE(organization_id,project_id,author_id,request_key),
  FOREIGN KEY(organization_id,project_id,dataset_id) REFERENCES harniqo.dataset_versions(organization_id,project_id,id),
  CHECK(id=(manifest#>>'{draft,experiment_id}')::uuid AND dataset_id=(manifest#>>'{dataset,id}')::uuid),
  CHECK(jsonb_array_length(manifest->'trials') BETWEEN 1 AND 4096)
);
CREATE INDEX experiment_page ON harniqo.experiment_manifests(organization_id,project_id,created_at DESC,id DESC);
CREATE TABLE harniqo.trials(
  organization_id uuid NOT NULL,project_id uuid NOT NULL,experiment_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK(ordinal BETWEEN 1 AND 4096),
  task integer NOT NULL CHECK(task BETWEEN 1 AND 500),
  candidate integer NOT NULL CHECK(candidate BETWEEN 1 AND 16),
  repetition integer NOT NULL CHECK(repetition BETWEEN 1 AND 100),issues text[] NOT NULL,
  PRIMARY KEY(experiment_id,ordinal),UNIQUE(experiment_id,task,candidate,repetition),
  FOREIGN KEY(organization_id,project_id,experiment_id) REFERENCES harniqo.experiment_manifests(organization_id,project_id,id)
);
ALTER TABLE harniqo.experiment_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.experiment_manifests FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.experiment_manifests TO CURRENT_USER USING(true);
CREATE POLICY read_manifest ON harniqo.experiment_manifests FOR SELECT TO harniqo_control USING(
  organization_id=current_setting('app.organization_id')::uuid AND EXISTS(
    SELECT FROM harniqo.project_memberships m WHERE m.organization_id=experiment_manifests.organization_id
    AND m.project_id=experiment_manifests.project_id AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read));
CREATE POLICY plan_manifest ON harniqo.experiment_manifests FOR INSERT TO harniqo_control WITH CHECK(
  organization_id=current_setting('app.organization_id')::uuid AND author_id=current_setting('app.principal_id')::uuid
  AND EXISTS(SELECT FROM harniqo.project_memberships m WHERE m.organization_id=experiment_manifests.organization_id
    AND m.project_id=experiment_manifests.project_id AND m.principal_id=experiment_manifests.author_id AND m.can_read AND m.can_submit));
GRANT SELECT,INSERT ON harniqo.experiment_manifests TO harniqo_control;
ALTER TABLE harniqo.trials ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.trials FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.trials TO CURRENT_USER USING(true);
CREATE POLICY read_trials ON harniqo.trials FOR SELECT TO harniqo_control USING(
  EXISTS(SELECT FROM harniqo.experiment_manifests e WHERE e.id=trials.experiment_id));
GRANT SELECT ON harniqo.trials TO harniqo_control;

CREATE FUNCTION harniqo.materialize_trials() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO harniqo.trials
    SELECT NEW.organization_id,NEW.project_id,NEW.id,t.ordinal,t.task,t.candidate,t.repetition,t.issues
    FROM jsonb_to_recordset(NEW.manifest->'trials') t(ordinal integer,task integer,candidate integer,repetition integer,issues text[]);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.materialize_trials() FROM PUBLIC;
CREATE TRIGGER materialize_trials AFTER INSERT ON harniqo.experiment_manifests
  FOR EACH ROW EXECUTE FUNCTION harniqo.materialize_trials();

-- Planning can see file counts and immutable verification pins. Never expose
-- an answer, rubric body, confidential sample name, prompt or attachment here.
CREATE FUNCTION harniqo.experiment_tasks(pid uuid,vid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_agg(jsonb_build_object('position',n,'id',CASE WHEN NOT v.confidential THEN t->>'id' END,
    'files',jsonb_array_length(t->'files'),'require_approval',t->'require_approval','input_sha256',t->'input_sha256',
    'verifier_sha256',t->'verifier_sha256','verifier',t->'verifier',
    'version_id',spec->'version_id','version_sha256',CASE WHEN spec?'version_id' THEN spec->'sha256' END) ORDER BY n)
  FROM harniqo.dataset_versions v JOIN harniqo.dataset_material d USING(organization_id,project_id,id)
    JOIN harniqo.project_memberships m USING(organization_id,project_id)
    CROSS JOIN LATERAL jsonb_array_elements(d.samples) WITH ORDINALITY AS s(t,n)
    CROSS JOIN LATERAL (SELECT d.document->'tasks'->(n::int-1)->'verifier' AS spec) p
  WHERE (v.organization_id,v.project_id,v.id)=(current_setting('app.organization_id')::uuid,pid,vid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read AND m.can_submit
$$;
CREATE FUNCTION harniqo.experiment_budget(pid uuid,n integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('budget_policy_id',b.budget_policy_id,'project_remaining',b.run_limit-b.admitted_runs,
    'organization_remaining',o.run_limit-o.admitted_runs,'concurrent_limit',least(b.concurrent_limit,o.concurrent_limit),
    'spend',CASE WHEN v.revision_id IS NOT NULL THEN jsonb_build_object('revision_id',v.revision_id,'currency',v.currency,
      'remaining',trim_scale(greatest(0,v.amount_limit-a.held-a.settled))::text,'per_run_hold',trim_scale(v.per_run_hold)::text,
      'planned_hold',trim_scale(v.per_run_hold*n)::text) END)
  FROM harniqo.workbench_project_budgets b JOIN harniqo.workbench_organization_budgets o USING(organization_id)
    JOIN harniqo.project_memberships m USING(organization_id,project_id)
    LEFT JOIN harniqo.project_spend_accounts a USING(organization_id,project_id)
    LEFT JOIN harniqo.project_spend_revisions v ON v.revision_id=a.revision_id
  WHERE b.organization_id=current_setting('app.organization_id')::uuid AND b.project_id=pid AND n BETWEEN 0 AND 4096
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_submit AND m.can_read
$$;
CREATE FUNCTION harniqo.experiment_quote(c harniqo.deployment_rate_cards,inputs integer,outputs integer,seconds integer,n integer)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('currency',c.currency,
    'model',trim_scale((c.input_per_million*inputs+c.output_per_million*outputs)*n*0.000001)::text,
    'environment',trim_scale(c.environment_per_second*seconds*n)::text)
$$;
REVOKE ALL ON FUNCTION harniqo.experiment_quote(harniqo.deployment_rate_cards,integer,integer,integer,integer) FROM PUBLIC;
CREATE FUNCTION harniqo.experiment_estimate(pid uuid,price uuid,inputs integer,outputs integer,seconds integer,n integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT harniqo.experiment_quote(c,inputs,outputs,seconds,n)
  FROM harniqo.deployment_rate_cards c JOIN harniqo.project_memberships m USING(organization_id,project_id)
  WHERE c.organization_id=current_setting('app.organization_id')::uuid AND c.project_id=pid
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read AND m.can_submit
    AND c.price_version=price AND c.currency IS NOT NULL
$$;
REVOKE ALL ON FUNCTION harniqo.experiment_tasks(uuid,uuid),harniqo.experiment_budget(uuid,integer),
  harniqo.experiment_estimate(uuid,uuid,integer,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.experiment_tasks(uuid,uuid),harniqo.experiment_budget(uuid,integer),
  harniqo.experiment_estimate(uuid,uuid,integer,integer,integer,integer) TO harniqo_control;
