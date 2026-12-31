-- One small, redacted JSON file per finished scoring lease. Store the bytes as
-- text so later PostgreSQL JSON formatting changes cannot alter a download.
CREATE TABLE harniqo.verification_archives(
  verification_attempt_id uuid PRIMARY KEY REFERENCES harniqo.score_results(verification_attempt_id),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, experiment_id uuid NOT NULL,
  document text NOT NULL CHECK(octet_length(document) BETWEEN 1 AND 16384),
  sha256 text NOT NULL CHECK(sha256=encode(sha256(convert_to(document,'UTF8')),'hex')),
  FOREIGN KEY(organization_id,project_id,experiment_id) REFERENCES harniqo.experiment_manifests(organization_id,project_id,id),
  CHECK((document::jsonb#>>'{verification,id}')::uuid=verification_attempt_id)
);
ALTER TABLE harniqo.verification_archives ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.verification_archives FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.verification_archives TO CURRENT_USER USING(true);
REVOKE ALL ON harniqo.verification_archives FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;
CREATE POLICY read_archives ON harniqo.verification_archives FOR SELECT TO harniqo_control USING(
  organization_id=current_setting('app.organization_id')::uuid AND EXISTS(
    SELECT FROM harniqo.project_memberships m WHERE (m.organization_id,m.project_id,m.principal_id)=
      (verification_archives.organization_id,verification_archives.project_id,current_setting('app.principal_id')::uuid)
      AND m.can_read));
GRANT SELECT ON harniqo.verification_archives TO harniqo_control;

-- Only the trusted settlement path calls this function. Never include raw
-- candidate text, rules, test inputs, storage keys or reusable proof fields.
CREATE FUNCTION harniqo.archive_verification(vid uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE doc text; org uuid; pid uuid; eid uuid;
BEGIN
  SELECT v.organization_id,v.project_id,v.experiment_id,
    (jsonb_build_object(
      'format','harniqo.verification.v1','organization_id',v.organization_id,'project_id',v.project_id,
      'experiment_id',v.experiment_id,'manifest_sha256',e.manifest->'sha256','ordinal',v.ordinal,
      'task',t.task,'candidate',t.candidate,'repetition',t.repetition,
      'trial_id',v.trial_id,'run_id',v.run_id,'agent_attempt_id',v.agent_attempt_id,
      'input_sha256',pin->'input_sha256','output_sha256',v.output_sha256,'artifact_sha256',v.artifact_sha256,
      'verifier',v.kind,'verifier_revision_id',v.verifier_revision_id,'program_sha256',rev.program_sha256,
      'rule_sha256',v.verifier_sha256,'environment_sha256',l.claims->'configuration_sha256',
      'verification',jsonb_strip_nulls(jsonb_build_object('id',v.id,'state',sr.result->'outcome',
        'reason',sr.reason,'checks',sr.result->'checks','verdicts',sr.result->'verdicts')),
      'score',sr.result->'score',
      'requested_at',to_char(v.requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'issued_at',to_char(l.issued_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'recorded_at',to_char(sr.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'finished_at',to_char(l.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'stop',jsonb_build_object('method',l.stop_proof->'method',
        'confirmed_at',to_char(to_timestamp((l.stop_proof->>'confirmed_at')::bigint) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'proof_sha256',encode(sha256(convert_to(l.stop_proof::text,'UTF8')),'hex')))
    || CASE WHEN v.kind='judge' THEN jsonb_build_object('judge',jsonb_build_object(
      'model',pin#>'{judge,model}','profile_id',pin#>'{judge,profile_id}','criteria',pin#>'{judge,criteria}',
      'usage',sr.judge_usage)) ELSE '{}'::jsonb END)::text
  INTO STRICT org,pid,eid,doc
  FROM harniqo.verification_attempts v
    JOIN harniqo.verification_leases l ON l.verification_attempt_id=v.id
    JOIN harniqo.score_results sr ON sr.verification_attempt_id=v.id
    JOIN harniqo.trials t USING(experiment_id,ordinal,trial_id)
    JOIN harniqo.experiment_manifests e ON e.id=v.experiment_id
    JOIN harniqo.verifier_revisions rev ON rev.id=v.verifier_revision_id
    CROSS JOIN LATERAL (SELECT e.manifest->'tasks'->(t.task-1) AS pin) spec
    CROSS JOIN LATERAL (SELECT CASE WHEN v.kind='judge' THEN pin->'judge' ELSE pin END AS rule) version
  WHERE v.id=vid AND l.finished_at IS NOT NULL AND l.stop_proof->>'attempt_id'=vid::text
    AND v.verifier_revision_id::text=rule->>'version_id' AND rev.program_sha256=rule->>'version_sha256'
    AND v.verifier_sha256=rule->>'verifier_sha256' AND pin->>'input_sha256' ~ '^[0-9a-f]{64}$'
    AND sr.result->>'agent_attempt_id'=v.agent_attempt_id::text AND sr.result->>'trial_id'=v.trial_id::text;
  INSERT INTO harniqo.verification_archives(verification_attempt_id,organization_id,project_id,experiment_id,document,sha256)
    VALUES(vid,org,pid,eid,doc,encode(sha256(convert_to(doc,'UTF8')),'hex'));
END $$;

CREATE FUNCTION harniqo.archive_finished_grading() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM harniqo.archive_verification(NEW.verification_attempt_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.archive_verification(uuid),harniqo.archive_finished_grading() FROM PUBLIC;
CREATE TRIGGER archive_finished_grading AFTER UPDATE OF finished_at ON harniqo.verification_leases
  FOR EACH ROW WHEN (OLD.finished_at IS NULL AND NEW.finished_at IS NOT NULL)
  EXECUTE FUNCTION harniqo.archive_finished_grading();

DO $$
BEGIN
  PERFORM harniqo.archive_verification(verification_attempt_id)
    FROM harniqo.verification_leases WHERE finished_at IS NOT NULL;
END $$;
