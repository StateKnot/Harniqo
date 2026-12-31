-- A review is an append-only annotation. No role gains UPDATE on an automatic score.
CREATE TABLE harniqo.trial_reviews(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, experiment_id uuid NOT NULL,
  ordinal integer NOT NULL, trial_id uuid NOT NULL,
  verification_id uuid NOT NULL REFERENCES harniqo.score_results(verification_attempt_id),
  evidence_sha256 text NOT NULL CHECK(evidence_sha256 ~ '^[0-9a-f]{64}$'),
  author_id uuid NOT NULL, request_key text NOT NULL, revision integer NOT NULL CHECK(revision>0),
  decision text NOT NULL CHECK(decision IN ('pass','fail','uncertain')),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 1024),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(organization_id,project_id,experiment_id) REFERENCES harniqo.experiment_manifests(organization_id,project_id,id),
  FOREIGN KEY(experiment_id,ordinal,trial_id) REFERENCES harniqo.trials(experiment_id,ordinal,trial_id),
  UNIQUE(experiment_id,ordinal,revision),
  UNIQUE(organization_id,project_id,author_id,request_key)
);
ALTER TABLE harniqo.trial_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.trial_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.trial_reviews TO CURRENT_USER USING(true);
REVOKE ALL ON harniqo.trial_reviews FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;
CREATE POLICY review_maintainer ON harniqo.trial_reviews TO harniqo_control USING(
  organization_id=current_setting('app.organization_id')::uuid AND EXISTS(
    SELECT FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=
      (trial_reviews.organization_id,trial_reviews.project_id,current_setting('app.principal_id')::uuid)
      AND m.can_read AND m.can_manage_deployments))
  WITH CHECK(organization_id=current_setting('app.organization_id')::uuid
    AND author_id=current_setting('app.principal_id')::uuid AND EXISTS(
    SELECT FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=
      (trial_reviews.organization_id,trial_reviews.project_id,trial_reviews.author_id)
      AND m.can_read AND m.can_manage_deployments));
GRANT SELECT,INSERT ON harniqo.trial_reviews TO harniqo_control;

-- Read-only members see counts but never free-form review notes or grading inputs.
CREATE FUNCTION harniqo.trial_review_summary(pid uuid,eid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('can_review',m.can_manage_deployments,'counts',coalesce((
    SELECT jsonb_object_agg(ordinal,n) FROM (
      SELECT ordinal,count(*) AS n FROM harniqo.trial_reviews
      WHERE (organization_id,project_id,experiment_id)=(m.organization_id,pid,eid) GROUP BY ordinal
    ) counted),'{}'::jsonb))
  FROM harniqo.project_memberships m
  WHERE (m.organization_id,m.project_id,m.principal_id)=
    (current_setting('app.organization_id')::uuid,pid,current_setting('app.principal_id')::uuid) AND m.can_read
$$;

-- Require every planned automatic result, including errors. A reviewer cannot
-- select a stale Attempt, read a hidden test or see a draft Judge response.
CREATE FUNCTION harniqo.trial_review_evidence(pid uuid,eid uuid,pos integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('experiment_id',e.id,'sha256',e.manifest->'sha256',
    'ordinal',t.ordinal,'trial_id',t.trial_id,'run_id',r.id,'agent_attempt_id',v.agent_attempt_id,
    'prompt',r.prompt,'success_condition',spec.task->'success_condition','output',r.output_text,
    'output_sha256',v.output_sha256,'artifact_sha256',v.artifact_sha256,
    'verification',jsonb_strip_nulls(jsonb_build_object('id',v.id,'state',sr.result->'outcome',
       'reason',sr.reason,'checks',sr.result->'checks','verdicts',sr.result->'verdicts')))
    || CASE WHEN pin?'judge' THEN jsonb_build_object('policy',coalesce(spec.task->'judge',spec.task->'verifier')) ELSE '{}'::jsonb END
    || CASE WHEN js.verification_attempt_id IS NOT NULL THEN jsonb_build_object('judge',
         jsonb_strip_nulls(jsonb_build_object('id',jv.id,'state',js.result->'outcome','reason',js.reason,
           'checks',js.result->'checks'))) ELSE '{}'::jsonb END
  FROM harniqo.experiment_manifests e JOIN harniqo.project_memberships m USING(organization_id,project_id)
    JOIN harniqo.trials t ON t.experiment_id=e.id AND t.ordinal=pos
    JOIN harniqo.dataset_material d ON (d.organization_id,d.project_id,d.id)=(e.organization_id,e.project_id,e.dataset_id)
    CROSS JOIN LATERAL (SELECT e.manifest->'tasks'->(t.task-1) AS pin,d.document->'tasks'->(t.task-1) AS task) spec
    JOIN harniqo.verification_attempts v ON v.trial_id=t.trial_id AND v.verifier_revision_id::text=pin->>'version_id'
    JOIN harniqo.score_results sr ON sr.verification_attempt_id=v.id
    JOIN harniqo.runs r ON r.id=v.run_id AND r.state='succeeded'
    JOIN harniqo.harbor_exchanges x ON x.run_id=r.id AND x.attempt_id=v.agent_attempt_id
      AND x.disposition='confirmed' AND x.receipt->>'state'='succeeded' AND x.receipt->>'output_sha256'=v.output_sha256
    LEFT JOIN harniqo.verification_attempts jv ON jv.agent_attempt_id=v.agent_attempt_id AND jv.trial_id=v.trial_id
      AND jv.kind='judge' AND v.kind<>'judge' AND jv.verifier_revision_id::text=pin#>>'{judge,version_id}'
    LEFT JOIN harniqo.score_results js ON js.verification_attempt_id=jv.id
  WHERE (e.organization_id,e.project_id,e.id)=(current_setting('app.organization_id')::uuid,pid,eid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read AND m.can_manage_deployments
    AND (NOT (pin?'judge') OR v.kind='judge' OR js.verification_attempt_id IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION harniqo.trial_review_summary(uuid,uuid),harniqo.trial_review_evidence(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.trial_review_summary(uuid,uuid),harniqo.trial_review_evidence(uuid,uuid,integer) TO harniqo_control;
