-- The source is immutable. A copy, exact rerun or preset use always owns a new comparison.
ALTER TABLE harniqo.comparisons ADD UNIQUE(organization_id,project_id,id);
CREATE TABLE harniqo.comparison_presets(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, author_id uuid NOT NULL,
  request_key text NOT NULL, source jsonb NOT NULL, version integer NOT NULL CHECK(version>0),
  name text GENERATED ALWAYS AS (source->>'name') STORED NOT NULL,
  comparison_id uuid GENERATED ALWAYS AS ((source->>'comparison_id')::uuid) STORED NOT NULL,
  previous_id uuid GENERATED ALWAYS AS ((source->>'previous_id')::uuid) STORED,
  deployment_id uuid NOT NULL, deployment_revision_id uuid NOT NULL, configuration_sha256 text NOT NULL,
  release_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE(organization_id,project_id,id), UNIQUE(organization_id,project_id,author_id,request_key),
  UNIQUE(organization_id,project_id,name,version), UNIQUE(previous_id),
  FOREIGN KEY(organization_id,project_id,comparison_id) REFERENCES harniqo.comparisons(organization_id,project_id,id),
  FOREIGN KEY(organization_id,project_id,previous_id) REFERENCES harniqo.comparison_presets(organization_id,project_id,id),
  CHECK ((version=1)=(previous_id IS NULL))
);
CREATE INDEX comparison_presets_page ON harniqo.comparison_presets(organization_id,project_id,created_at DESC,id DESC);
ALTER TABLE harniqo.comparison_presets ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.comparison_presets FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.comparison_presets TO CURRENT_USER USING(true);
CREATE POLICY project_read ON harniqo.comparison_presets FOR SELECT TO harniqo_control USING (
  organization_id=current_setting('app.organization_id')::uuid AND EXISTS (
    SELECT FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=
      (comparison_presets.organization_id,comparison_presets.project_id,current_setting('app.principal_id')::uuid)
      AND m.can_read));
CREATE POLICY maintainer_publish ON harniqo.comparison_presets FOR INSERT TO harniqo_control WITH CHECK (
  organization_id=current_setting('app.organization_id')::uuid AND author_id=current_setting('app.principal_id')::uuid
    AND EXISTS(SELECT FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=
      (comparison_presets.organization_id,comparison_presets.project_id,comparison_presets.author_id)
      AND m.can_read AND m.can_manage_deployments));
GRANT SELECT,INSERT ON harniqo.comparison_presets TO harniqo_control;

ALTER TABLE harniqo.comparisons ADD COLUMN origin jsonb,
  ADD COLUMN source_id uuid GENERATED ALWAYS AS ((origin->>'comparison_id')::uuid) STORED,
  ADD COLUMN preset_id uuid GENERATED ALWAYS AS ((origin->>'preset_id')::uuid) STORED,
  ADD FOREIGN KEY(organization_id,project_id,source_id) REFERENCES harniqo.comparisons(organization_id,project_id,id),
  ADD FOREIGN KEY(organization_id,project_id,preset_id) REFERENCES harniqo.comparison_presets(organization_id,project_id,id),
  ADD CHECK(origin IS NULL OR (source_id IS NOT NULL AND source_id<>id
    AND origin->>'kind' IN ('copy','rerun','preset') AND (origin->>'kind'='preset')=(preset_id IS NOT NULL)));

-- Audit report issuance separately from the user's local choice of a file path.
CREATE TABLE harniqo.comparison_exports(
  report_id uuid PRIMARY KEY,organization_id uuid NOT NULL,project_id uuid NOT NULL,comparison_id uuid NOT NULL,
  actor uuid NOT NULL,created_at timestamptz NOT NULL,report_sha256 text NOT NULL,
  FOREIGN KEY(organization_id,project_id,comparison_id) REFERENCES harniqo.comparisons(organization_id,project_id,id)
);
REVOKE ALL ON harniqo.comparison_exports FROM PUBLIC;

-- Build a consistent, closed projection. No prompt, reply, free-form review, file
-- name, tool payload, native identifier or model endpoint leaves this function.
CREATE FUNCTION harniqo.issue_comparison_report(pid uuid,cid uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH visible AS MATERIALIZED (
  SELECT c.*,gen_random_uuid() AS report_id,m.principal_id AS actor,
    harniqo.comparison_execution(pid,cid)->'items' AS states,harniqo.comparison_metrics(pid,cid) AS measures
  FROM harniqo.comparisons c JOIN harniqo.project_memberships m USING(organization_id,project_id)
  WHERE c.organization_id=current_setting('app.organization_id')::uuid AND c.project_id=pid AND c.id=cid
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
), report AS (
  SELECT c.report_id,c.organization_id,c.actor,jsonb_build_object('format','harniqo.comparison.v1',
    'report_id',c.report_id,'created_at',to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'organization_id',c.organization_id,'project_id',pid,'comparison_id',cid,'origin',c.origin,
    'snapshot_sha256',c.plan->'snapshot_sha256','input_sha256',c.plan->'input_sha256',
    'items',(SELECT jsonb_agg(jsonb_build_object(
      'root_id',v->'session_id','deployment_id',v->'deployment_id','deployment_revision_id',v->'deployment_revision_id',
      'configuration_sha256',v->'configuration_sha256','release_id',v->'release_id','integration_mode',v->'integration_mode',
      'harness',CASE WHEN v->>'harness' IN ('hermes','opencode','openclaw','octop') THEN v->>'harness' ELSE 'other' END,
      'state',coalesce(status->>'state','not_started'),'run_id',r.id,'attempt_id',metric->'attempt_id',
      'output_sha256',encode(sha256(convert_to(r.output_text,'UTF8')),'hex'),
      'artifact_count',files.n,'artifacts_sha256',files.digest,
      'choices',reviews.choices,'notes',reviews.notes,'metrics',metric) ORDER BY candidates.n)
    FROM jsonb_array_elements(c.plan->'candidates') WITH ORDINALITY candidates(v,n)
    CROSS JOIN LATERAL (SELECT c.states->(candidates.n::int-1) AS status,c.measures->(candidates.n::int-1) AS metric) facts
    LEFT JOIN harniqo.runs r ON (r.organization_id,r.project_id,r.principal_id,r.id)=
      (c.organization_id,pid,c.principal_id,(status->>'run_id')::uuid)
    CROSS JOIN LATERAL (SELECT count(*) AS n,
      encode(sha256(convert_to(string_agg(a.sha256,'' ORDER BY a.sha256),'UTF8')),'hex') AS digest
      FROM harniqo.workbench_artifacts a WHERE a.run_id=r.id) files
    CROSS JOIN LATERAL (SELECT count(*) FILTER(WHERE review->>'kind'='choice') AS choices,
      count(*) FILTER(WHERE review->>'kind'='note') AS notes FROM harniqo.comparison_reviews
      WHERE comparison_id=cid AND root_id=(v->>'session_id')::uuid) reviews)) AS doc
  FROM visible c
), issued AS (
  INSERT INTO harniqo.comparison_exports SELECT report_id,organization_id,pid,cid,actor,statement_timestamp(),
    encode(sha256(convert_to(doc::text,'UTF8')),'hex') FROM report RETURNING report_id
)
SELECT doc FROM report JOIN issued USING(report_id)
$$;
REVOKE ALL ON FUNCTION harniqo.issue_comparison_report(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.issue_comparison_report(uuid,uuid) TO harniqo_control;
