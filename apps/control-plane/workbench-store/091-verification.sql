-- An immutable revision binds both built-in algorithms to the exact guest program.
-- Keep old revisions when changing the active pin. Old plans are never rewritten.
CREATE TABLE harniqo.verifier_revisions(
  id uuid PRIMARY KEY, program_sha256 text NOT NULL UNIQUE CHECK(program_sha256 ~ '^[0-9a-f]{64}$'),
  kinds text[] NOT NULL
);
INSERT INTO harniqo.verifier_revisions VALUES
  ('c346725f-3f64-4444-b3c8-55727dadc009','548e1286f8b0f6655289577804c78301739befc6c105ed51ec3bb0f5b43bee44',
   ARRAY['exact_text','artifact_sha256']);

CREATE OR REPLACE FUNCTION harniqo.experiment_tasks(pid uuid,vid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_agg(jsonb_build_object('position',n,'id',CASE WHEN NOT v.confidential THEN t->>'id' END,
    'files',jsonb_array_length(t->'files'),'require_approval',t->'require_approval','input_sha256',t->'input_sha256',
    'verifier_sha256',t->'verifier_sha256','verifier',t->'verifier',
    'version_id',coalesce(pin.id::text,spec->>'version_id'),
    'version_sha256',coalesce(pin.program_sha256,CASE WHEN spec?'version_id' THEN spec->>'sha256' END)) ORDER BY n)
  FROM harniqo.dataset_versions v JOIN harniqo.dataset_material d USING(organization_id,project_id,id)
    JOIN harniqo.project_memberships m USING(organization_id,project_id)
    CROSS JOIN LATERAL jsonb_array_elements(d.samples) WITH ORDINALITY AS s(t,n)
    CROSS JOIN LATERAL (SELECT d.document->'tasks'->(n::int-1)->'verifier' AS spec) p
    LEFT JOIN harniqo.verifier_revisions pin ON pin.id='c346725f-3f64-4444-b3c8-55727dadc009'
      AND spec->>'kind'=ANY(pin.kinds)
  WHERE (v.organization_id,v.project_id,v.id)=(current_setting('app.organization_id')::uuid,pid,vid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read AND m.can_submit
$$;

ALTER TABLE harniqo.trials ADD COLUMN trial_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD UNIQUE(trial_id), ADD UNIQUE(experiment_id,ordinal,trial_id);
CREATE TABLE harniqo.verification_attempts(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL, project_id uuid NOT NULL, principal_id uuid NOT NULL,
  experiment_id uuid NOT NULL, ordinal integer NOT NULL, trial_id uuid NOT NULL,
  run_id uuid NOT NULL, agent_attempt_id uuid NOT NULL REFERENCES harniqo.harbor_exchanges(attempt_id),
  platform_epoch uuid NOT NULL, verifier_revision_id uuid NOT NULL REFERENCES harniqo.verifier_revisions,
  kind text NOT NULL, verifier_sha256 text NOT NULL CHECK(verifier_sha256 ~ '^[0-9a-f]{64}$'),
  output_sha256 text NOT NULL CHECK(output_sha256 ~ '^[0-9a-f]{64}$'),
  artifact_id uuid REFERENCES harniqo.workbench_artifacts(id), artifact_sha256 text,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(agent_attempt_id,verifier_revision_id),
  CHECK(id<>agent_attempt_id AND id<>trial_id AND (artifact_id IS NULL)=(artifact_sha256 IS NULL)),
  FOREIGN KEY(experiment_id,ordinal,trial_id) REFERENCES harniqo.trials(experiment_id,ordinal,trial_id),
  FOREIGN KEY(organization_id,project_id,principal_id,run_id,agent_attempt_id)
    REFERENCES harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id)
);
CREATE INDEX verification_by_project ON harniqo.verification_attempts(organization_id,project_id,platform_epoch,requested_at);
CREATE TABLE harniqo.score_results(
  verification_attempt_id uuid PRIMARY KEY REFERENCES harniqo.verification_attempts,
  result jsonb NOT NULL, reason text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK(result->>'verification_attempt_id'=verification_attempt_id::text)
);
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['verifier_revisions','verification_attempts','score_results'] LOOP
    EXECUTE format('ALTER TABLE harniqo.%I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('ALTER TABLE harniqo.%I FORCE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY migration_owner ON harniqo.%I TO CURRENT_USER USING(true)',relation);
    EXECUTE format('REVOKE ALL ON harniqo.%I FROM PUBLIC,harniqo_worker,harniqo_runner_api,harniqo_control',relation);
  END LOOP;
END $$;

-- One successful native Attempt produces one grading request, atomically with
-- the confirmed Harbor receipt. The expected answer stays in dataset_material.
CREATE FUNCTION harniqo.request_verification() RETURNS trigger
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
    LEFT JOIN harniqo.workbench_artifacts a ON pin->>'verifier'='artifact_sha256'
      AND (a.organization_id,a.project_id,a.principal_id,a.run_id,a.attempt_id,a.filename)=
          (j.organization_id,j.project_id,j.principal_id,j.run_id,NEW.attempt_id,spec->>'filename')
  WHERE j.run_id=NEW.run_id AND cardinality(t.issues)=0;
  RETURN NEW;
END $$;
CREATE TRIGGER request_verification AFTER UPDATE OF disposition ON harniqo.harbor_exchanges
  FOR EACH ROW WHEN (NEW.disposition='confirmed' AND OLD.disposition IS NULL AND NEW.receipt->>'state'='succeeded')
  EXECUTE FUNCTION harniqo.request_verification();

-- Private functions. Only a verification lease authority may call these.
-- No prompt, credentials, candidate workspace or storage locator goes to the guest.
CREATE FUNCTION harniqo.verification_material(vid uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object(
    'owner',jsonb_build_object('kind','verification_attempt','trial_id',v.trial_id,'verification_attempt_id',v.id),
    'agent_attempt_id',v.agent_attempt_id,'verifier_revision_id',v.verifier_revision_id,'kind',v.kind,
    'version_sha256',rev.program_sha256,'verifier_sha256',v.verifier_sha256,
    'success_condition',spec.task->'success_condition','verifier',spec.task->'verifier',
    'output',r.output_text,'output_sha256',v.output_sha256,
    'artifact',CASE WHEN v.artifact_id IS NOT NULL THEN jsonb_build_object(
      'filename',a.filename,'sha256',v.artifact_sha256,'size_bytes',a.size_bytes) END)
  FROM harniqo.verification_attempts v JOIN harniqo.verifier_revisions rev ON rev.id=v.verifier_revision_id
    JOIN harniqo.trials t USING(experiment_id,ordinal,trial_id)
    JOIN harniqo.experiment_manifests e ON e.id=v.experiment_id
    JOIN harniqo.dataset_material d ON (d.organization_id,d.project_id,d.id)=(v.organization_id,v.project_id,e.dataset_id)
    JOIN harniqo.runs r ON r.id=v.run_id
    CROSS JOIN LATERAL (SELECT d.document->'tasks'->(t.task-1) AS task) spec
    LEFT JOIN harniqo.workbench_artifacts a ON (a.id,a.run_id,a.attempt_id,a.sha256)=(v.artifact_id,v.run_id,v.agent_attempt_id,v.artifact_sha256)
  WHERE v.id=vid
$$;

CREATE FUNCTION harniqo.record_verification(vid uuid,report jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE v harniqo.verification_attempts; expected jsonb; hashes jsonb; reason text:=report->>'reason';
BEGIN
  SELECT * INTO STRICT v FROM harniqo.verification_attempts WHERE id=vid FOR UPDATE;
  hashes:=jsonb_build_array(v.output_sha256);
  IF v.artifact_sha256 IS NOT NULL AND v.artifact_sha256<>v.output_sha256 THEN
    hashes:=hashes||jsonb_build_array(v.artifact_sha256);
  END IF;
  expected:=jsonb_build_object('verification_attempt_id',vid,'trial_id',v.trial_id,'agent_attempt_id',v.agent_attempt_id,
    'verifier_revision_id',v.verifier_revision_id,'input_artifact_sha256s',hashes,'evidence_file_ids','[]'::jsonb);
  IF reason='matched' AND (v.kind='exact_text' OR v.artifact_id IS NOT NULL) THEN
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
REVOKE ALL ON FUNCTION harniqo.request_verification(),harniqo.verification_material(uuid),
  harniqo.record_verification(uuid,jsonb) FROM PUBLIC,harniqo_worker,harniqo_control,harniqo_runner_api;
