-- Replay the candidate's output against the original page, never a candidate-provided snapshot.
INSERT INTO harniqo.verifier_revisions VALUES
  ('ec10ecd0-4c15-41ad-b769-bb08144de5a0','2b321fc0f8c8e1f59d7c828a6c00c59d2ae4d90839582a9e1e3f562f643118ec',ARRAY['browser']);

CREATE OR REPLACE FUNCTION harniqo.experiment_tasks(pid uuid,vid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_agg(jsonb_build_object('position',n,'id',CASE WHEN NOT v.confidential THEN t->>'id' END,
    'files',jsonb_array_length(t->'files'),'require_approval',t->'require_approval','input_sha256',t->'input_sha256',
    'verifier_sha256',t->'verifier_sha256','verifier',t->'verifier',
    'version_id',coalesce(pin.id::text,spec->>'version_id'),
    'version_sha256',coalesce(pin.program_sha256,CASE WHEN spec?'version_id' AND spec->>'kind' NOT IN ('file','code','browser') THEN spec->>'sha256' END)) ORDER BY n)
  FROM harniqo.dataset_versions v JOIN harniqo.dataset_material d USING(organization_id,project_id,id)
    JOIN harniqo.project_memberships m USING(organization_id,project_id)
    CROSS JOIN LATERAL jsonb_array_elements(d.samples) WITH ORDINALITY AS s(t,n)
    CROSS JOIN LATERAL (SELECT d.document->'tasks'->(n::int-1)->'verifier' AS spec) p
    LEFT JOIN harniqo.verifier_revisions pin ON pin.id=CASE
      WHEN spec->>'kind'='browser' AND spec?'checks' THEN 'ec10ecd0-4c15-41ad-b769-bb08144de5a0'::uuid
      WHEN spec->>'kind'='code' AND spec?'cases' THEN '53432448-8d75-4b38-a9e3-06ac5f749857'::uuid
      WHEN spec->>'kind'='file' AND spec?'checks' THEN '4c5e2549-97bb-47d2-8af9-ecf75bd225fc'::uuid
      ELSE 'c346725f-3f64-4444-b3c8-55727dadc009'::uuid END
      AND spec->>'kind'=ANY(pin.kinds)
  WHERE (v.organization_id,v.project_id,v.id)=(current_setting('app.organization_id')::uuid,pid,vid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read AND m.can_submit
$$;

CREATE OR REPLACE FUNCTION harniqo.verification_material(vid uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object(
    'owner',jsonb_build_object('kind','verification_attempt','trial_id',v.trial_id,'verification_attempt_id',v.id),
    'agent_attempt_id',v.agent_attempt_id,'verifier_revision_id',v.verifier_revision_id,'kind',v.kind,
    'version_sha256',rev.program_sha256,'verifier_sha256',v.verifier_sha256,
    'success_condition',spec.task->'success_condition','verifier',spec.task->'verifier',
    'output',r.output_text,'output_sha256',v.output_sha256,
    'artifact',CASE WHEN v.artifact_id IS NOT NULL THEN jsonb_build_object(
      'filename',a.filename,'sha256',v.artifact_sha256,'size_bytes',a.size_bytes) END)
    || CASE WHEN v.kind='browser' THEN jsonb_build_object('page_base64',spec.task#>>'{files,0,base64}')
            ELSE '{}'::jsonb END
  FROM harniqo.verification_attempts v JOIN harniqo.verifier_revisions rev ON rev.id=v.verifier_revision_id
    JOIN harniqo.trials t USING(experiment_id,ordinal,trial_id)
    JOIN harniqo.experiment_manifests e ON e.id=v.experiment_id
    JOIN harniqo.dataset_material d ON (d.organization_id,d.project_id,d.id)=(v.organization_id,v.project_id,e.dataset_id)
    JOIN harniqo.runs r ON r.id=v.run_id
    CROSS JOIN LATERAL (SELECT d.document->'tasks'->(t.task-1) AS task) spec
    LEFT JOIN harniqo.workbench_artifacts a ON (a.id,a.run_id,a.attempt_id,a.sha256)=(v.artifact_id,v.run_id,v.agent_attempt_id,v.artifact_sha256)
  WHERE v.id=vid
$$;

CREATE OR REPLACE FUNCTION harniqo.record_verification(vid uuid,report jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE verdicts jsonb:=report#>'{result,verdicts}';
  v harniqo.verification_attempts; expected jsonb; checks jsonb:=report#>'{result,checks}'; hashes jsonb; reason text:=report->>'reason';
BEGIN
  SELECT * INTO STRICT v FROM harniqo.verification_attempts WHERE id=vid FOR UPDATE;
  hashes:=jsonb_build_array(v.output_sha256);
  IF v.artifact_sha256 IS NOT NULL AND v.artifact_sha256<>v.output_sha256 THEN
    hashes:=hashes||jsonb_build_array(v.artifact_sha256);
  END IF;
  expected:=jsonb_build_object('verification_attempt_id',vid,'trial_id',v.trial_id,'agent_attempt_id',v.agent_attempt_id,
    'verifier_revision_id',v.verifier_revision_id,'input_artifact_sha256s',hashes,'evidence_file_ids','[]'::jsonb);
  IF v.kind='code' AND v.artifact_id IS NOT NULL AND reason IN ('matched','tests_failed') THEN
    IF jsonb_typeof(verdicts) IS DISTINCT FROM 'array' OR jsonb_array_length(verdicts) NOT BETWEEN 1 AND 8
       OR jsonb_array_length(verdicts) IS DISTINCT FROM
          jsonb_array_length(harniqo.verification_material(vid)#>'{verifier,cases}')
       OR NOT (verdicts <@ '["passed","wrong_output","runtime_error","time_limit","output_limit"]'::jsonb)
       OR EXISTS(SELECT FROM jsonb_array_elements(verdicts) x WHERE jsonb_typeof(x)<>'string')
       OR (verdicts <@ '["passed"]'::jsonb) IS DISTINCT FROM (reason='matched') THEN
      RAISE EXCEPTION 'invalid_code_evidence' USING ERRCODE='22023';
    END IF;
    expected:=expected||jsonb_build_object('verdicts',verdicts,'outcome',CASE WHEN reason='matched' THEN 'passed' ELSE 'failed' END,
      'score',CASE WHEN reason='matched' THEN 1 ELSE 0 END);
  ELSIF v.kind='code' AND reason=(CASE WHEN v.artifact_id IS NULL THEN 'artifact_missing' ELSE 'source_limit' END) THEN
    expected:=expected||'{"outcome":"failed","score":0}';
  ELSIF (v.kind='file' AND v.artifact_id IS NOT NULL AND reason IN ('matched','structure_mismatch'))
     OR (v.kind='browser' AND v.artifact_id IS NULL AND reason IN ('matched','state_mismatch')) THEN
    -- Evidence is an ordered vector of booleans. No values supplied by the
    -- candidate or the hidden policy may enter the project-facing receipt.
    IF jsonb_typeof(checks) IS DISTINCT FROM 'array' OR jsonb_array_length(checks) NOT BETWEEN 1 AND 16
       OR jsonb_array_length(checks) IS DISTINCT FROM
          jsonb_array_length(harniqo.verification_material(vid)#>'{verifier,checks}')
       OR EXISTS(SELECT FROM jsonb_array_elements(checks) b WHERE jsonb_typeof(b)<>'boolean')
       OR (checks @> '[false]'::jsonb) IS DISTINCT FROM (reason<>'matched') THEN
      RAISE EXCEPTION 'invalid_verification_evidence' USING ERRCODE='22023';
    END IF;
    expected:=expected||jsonb_build_object('checks',checks,'outcome',CASE WHEN reason='matched' THEN 'passed' ELSE 'failed' END,
      'score',CASE WHEN reason='matched' THEN 1 ELSE 0 END);
  ELSIF v.kind='browser' AND v.artifact_id IS NULL AND reason IN ('invalid_actions','action_unavailable') THEN
    expected:=expected||'{"outcome":"failed","score":0}';
  ELSIF v.kind='file' AND reason=(CASE WHEN v.artifact_id IS NULL THEN 'artifact_missing' ELSE 'invalid_document' END) THEN
    expected:=expected||'{"outcome":"failed","score":0}';
  ELSIF reason='matched' AND (v.kind='exact_text' OR (v.kind='artifact_sha256' AND v.artifact_id IS NOT NULL)) THEN
    expected:=expected||'{"outcome":"passed","score":1}';
  ELSIF (v.kind='exact_text' AND reason='text_mismatch') OR
    (v.kind='artifact_sha256' AND reason=CASE WHEN v.artifact_id IS NULL THEN 'artifact_missing' ELSE 'artifact_mismatch' END) THEN
    expected:=expected||'{"outcome":"failed","score":0}';
  ELSIF reason IN ('VERIFIER_VERSION_MISMATCH','VERIFIER_MATERIAL_MISMATCH','VERIFIER_UNSUPPORTED',
                   'OUTPUT_INTEGRITY','ARTIFACT_INTEGRITY','VERIFIER_UNAVAILABLE') THEN
    expected:=expected||jsonb_build_object('outcome','verifier_error','error_code',reason);
  ELSE
    RAISE EXCEPTION 'invalid_verification_reason' USING ERRCODE='22023';
  END IF;
  IF report IS DISTINCT FROM jsonb_build_object('reason',reason,'result',expected) THEN
    RAISE EXCEPTION 'verification_binding_mismatch' USING ERRCODE='22023';
  END IF;
  INSERT INTO harniqo.score_results(verification_attempt_id,result,reason) VALUES(vid,expected,reason)
    ON CONFLICT(verification_attempt_id) DO NOTHING;
  IF NOT FOUND AND NOT EXISTS(SELECT FROM harniqo.score_results s WHERE s.verification_attempt_id=vid
        AND s.result=expected AND s.reason=report->>'reason') THEN
    RAISE EXCEPTION 'verification_already_recorded' USING ERRCODE='HQ409';
  END IF;
  RETURN expected;
END $$;
