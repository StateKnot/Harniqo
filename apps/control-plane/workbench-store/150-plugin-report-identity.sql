-- Keep plugin identities in the closed export projection before deriving the audit digest.
-- The retention gate from 116 remains the only entry point for harniqo_control.
CREATE OR REPLACE FUNCTION harniqo.retained_issue_comparison_report(pid uuid,cid uuid) RETURNS jsonb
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
      'harness',CASE WHEN v->>'harness' IN ('hermes','opencode','openclaw','octop')
        OR (char_length(v->>'harness')<=48 AND (v->>'harness') COLLATE "C" ~ '^plugin-[a-z][a-z0-9]*(-[a-z0-9]+)*$')
        THEN v->>'harness' ELSE 'other' END,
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
REVOKE ALL ON FUNCTION harniqo.retained_issue_comparison_report(uuid,uuid) FROM PUBLIC,harniqo_control;
