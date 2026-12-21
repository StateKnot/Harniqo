-- Preserve previous program pins. Only inline, versioned Python I/O tests are eligible.
INSERT INTO harniqo.verifier_revisions VALUES
  ('53432448-8d75-4b38-a9e3-06ac5f749857','e7b9c69b1075bc6a9a30a6117312d11b915ea79e02c46075579b04fa8065e89d',ARRAY['code']);

CREATE OR REPLACE FUNCTION harniqo.experiment_tasks(pid uuid,vid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_agg(jsonb_build_object('position',n,'id',CASE WHEN NOT v.confidential THEN t->>'id' END,
    'files',jsonb_array_length(t->'files'),'require_approval',t->'require_approval','input_sha256',t->'input_sha256',
    'verifier_sha256',t->'verifier_sha256','verifier',t->'verifier',
    'version_id',coalesce(pin.id::text,spec->>'version_id'),
    'version_sha256',coalesce(pin.program_sha256,CASE WHEN spec?'version_id' AND spec->>'kind' NOT IN ('file','code') THEN spec->>'sha256' END)) ORDER BY n)
  FROM harniqo.dataset_versions v JOIN harniqo.dataset_material d USING(organization_id,project_id,id)
    JOIN harniqo.project_memberships m USING(organization_id,project_id)
    CROSS JOIN LATERAL jsonb_array_elements(d.samples) WITH ORDINALITY AS s(t,n)
    CROSS JOIN LATERAL (SELECT d.document->'tasks'->(n::int-1)->'verifier' AS spec) p
    LEFT JOIN harniqo.verifier_revisions pin ON pin.id=CASE
      WHEN spec->>'kind'='code' AND spec?'cases' THEN '53432448-8d75-4b38-a9e3-06ac5f749857'::uuid
      WHEN spec->>'kind'='file' AND spec?'checks' THEN '4c5e2549-97bb-47d2-8af9-ecf75bd225fc'::uuid
      ELSE 'c346725f-3f64-4444-b3c8-55727dadc009'::uuid END
      AND spec->>'kind'=ANY(pin.kinds)
  WHERE (v.organization_id,v.project_id,v.id)=(current_setting('app.organization_id')::uuid,pid,vid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read AND m.can_submit
$$;

CREATE OR REPLACE FUNCTION harniqo.request_verification() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO harniqo.verification_attempts(organization_id,project_id,principal_id,experiment_id,ordinal,
    trial_id,run_id,agent_attempt_id,platform_epoch,verifier_revision_id,kind,verifier_sha256,output_sha256,artifact_id,artifact_sha256)
  SELECT j.organization_id,j.project_id,j.principal_id,j.experiment_id,j.ordinal,t.trial_id,j.run_id,NEW.attempt_id,
    (e.manifest->>'platform_epoch')::uuid,v.id,pin->>'verifier',pin->>'verifier_sha256',NEW.receipt->>'output_sha256',a.id,a.sha256
  FROM harniqo.trial_jobs j JOIN harniqo.trials t USING(organization_id,project_id,experiment_id,ordinal)
    JOIN harniqo.experiment_manifests e ON e.id=j.experiment_id AND e.author_id=j.principal_id
    JOIN harniqo.dataset_material d ON (d.organization_id,d.project_id,d.id)=(j.organization_id,j.project_id,e.dataset_id)
    CROSS JOIN LATERAL (SELECT e.manifest->'tasks'->(t.task-1) AS pin,d.document->'tasks'->(t.task-1)->'verifier' AS spec) task
    JOIN harniqo.verifier_revisions v ON v.id::text=pin->>'version_id' AND v.program_sha256=pin->>'version_sha256'
      AND pin->>'verifier'=ANY(v.kinds)
    LEFT JOIN harniqo.workbench_artifacts a ON pin->>'verifier' IN ('artifact_sha256','file','code')
      AND (a.organization_id,a.project_id,a.principal_id,a.run_id,a.attempt_id,a.filename)=
          (j.organization_id,j.project_id,j.principal_id,j.run_id,NEW.attempt_id,spec->>'filename')
  WHERE j.run_id=NEW.run_id AND cardinality(t.issues)=0;
  RETURN NEW;
END $$;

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
  ELSIF v.kind='file' AND v.artifact_id IS NOT NULL AND reason IN ('matched','structure_mismatch') THEN
    -- Evidence is an ordered vector of booleans. No values supplied by the
    -- candidate or the hidden policy may enter the project-facing receipt.
    IF jsonb_typeof(checks) IS DISTINCT FROM 'array' OR jsonb_array_length(checks) NOT BETWEEN 1 AND 16
       OR jsonb_array_length(checks) IS DISTINCT FROM
          jsonb_array_length(harniqo.verification_material(vid)#>'{verifier,checks}')
       OR EXISTS(SELECT FROM jsonb_array_elements(checks) b WHERE jsonb_typeof(b)<>'boolean')
       OR (checks @> '[false]'::jsonb) IS DISTINCT FROM (reason='structure_mismatch') THEN
      RAISE EXCEPTION 'invalid_verification_evidence' USING ERRCODE='22023';
    END IF;
    expected:=expected||jsonb_build_object('checks',checks,'outcome',CASE WHEN reason='matched' THEN 'passed' ELSE 'failed' END,
      'score',CASE WHEN reason='matched' THEN 1 ELSE 0 END);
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

CREATE OR REPLACE FUNCTION harniqo.experiment_execution(pid uuid,eid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('experiment_id',e.id,'sha256',e.manifest->>'sha256',
    'can_control',m.can_submit AND e.author_id=m.principal_id,'revision',coalesce(c.revision,0),
    'state',CASE WHEN c.revision IS NULL THEN 'planned'
      WHEN c.action='cancel' THEN CASE WHEN q.active THEN 'cancelling' ELSE 'cancelled' END
      WHEN NOT q.active THEN 'finished' WHEN c.action='pause' THEN 'paused' ELSE 'running' END,
    'items',q.items)
  FROM harniqo.experiment_manifests e JOIN harniqo.project_memberships m USING(organization_id,project_id)
    LEFT JOIN LATERAL (SELECT revision,body->>'action' AS action FROM harniqo.experiment_commands
      WHERE experiment_id=e.id ORDER BY revision DESC LIMIT 1) c ON true
    CROSS JOIN LATERAL (
      WITH capacity AS MATERIALIZED (SELECT * FROM harniqo.trial_capacity(e.id)),
        occupied AS MATERIALIZED (SELECT harniqo.trial_full(e.id) AS full)
      SELECT bool_or(j.ordinal IS NOT NULL AND j.issue IS NULL AND r.ended_at IS NULL) AS active,
        jsonb_agg(jsonb_build_object('ordinal',t.ordinal,'session_id',j.session_id,'run_id',j.run_id,
          'attempt_id',coalesce(r.active_attempt_id,v.agent_attempt_id),'state',coalesce(r.state,CASE
            WHEN cardinality(t.issues)>0 THEN 'incompatible' WHEN j.issue='CANCELLED' THEN 'cancelled'
            WHEN j.issue IS NOT NULL THEN 'failed' WHEN j.session_id IS NOT NULL OR j.claim IS NOT NULL THEN 'preparing' ELSE 'pending' END),
          'issue',coalesce(t.issues[1],nullif(j.issue,'CANCELLED'),
            CASE WHEN j.issue IS NULL AND j.run_id IS NULL AND j.ordinal IS NOT NULL THEN
              CASE WHEN c.action='pause' THEN 'PAUSED'
                WHEN j.session_id IS NULL AND j.claim IS NULL AND occupied.full THEN 'EXPERIMENT_CONCURRENCY'
                ELSE coalesce(capacity.waiting,j.waiting) END END))
          || CASE WHEN h.retry_of IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('retry',jsonb_build_object(
            'first_attempt_id',h.retry_of,'reason',h.retry_reason,'attempt_id',h.attempt_id,
            'first_environment_ms',(extract(epoch FROM u.released_at-u.allocated_at)*1000)::bigint)) END
          || CASE WHEN v.id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('verification',jsonb_strip_nulls(
             jsonb_build_object('id',v.id,'state',coalesce(sr.result->>'outcome',CASE WHEN l.issued_at IS NULL THEN 'pending' ELSE 'running' END),
               'reason',sr.reason,'checks',sr.result->'checks','verdicts',sr.result->'verdicts'))) END
          ORDER BY t.ordinal) AS items
      FROM harniqo.trials t LEFT JOIN harniqo.trial_jobs j USING(experiment_id,ordinal)
      CROSS JOIN occupied LEFT JOIN capacity ON capacity.candidate=t.candidate
      LEFT JOIN harniqo.runs r ON r.id=j.run_id
      LEFT JOIN harniqo.hermes_attempts h ON h.run_id=r.id AND h.retry_of IS NOT NULL
      LEFT JOIN harniqo.attempt_environment_usage u ON u.attempt_id=h.retry_of
      -- Terminal Runs clear active_attempt_id. Only the final confirmed Harbor receipt can supply the graded Attempt.
      LEFT JOIN harniqo.harbor_exchanges x ON x.run_id=r.id AND x.retry=(h.attempt_id IS NOT NULL)
        AND r.state='succeeded' AND x.disposition='confirmed' AND x.receipt->>'state'='succeeded'
      LEFT JOIN harniqo.verification_attempts v ON v.agent_attempt_id=x.attempt_id AND v.run_id=x.run_id
        AND v.trial_id=t.trial_id AND v.verifier_revision_id::text=e.manifest->'tasks'->(t.task-1)->>'version_id'
      LEFT JOIN harniqo.verification_leases l ON l.verification_attempt_id=v.id
      LEFT JOIN harniqo.score_results sr ON sr.verification_attempt_id=v.id
      WHERE t.experiment_id=e.id
    ) q
  WHERE (e.organization_id,e.project_id,e.id)=(current_setting('app.organization_id')::uuid,pid,eid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
$$;
