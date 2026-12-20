-- OpenCode allocates its own physical Session before a dedicated target is published.
ALTER TABLE harniqo.run_targets DROP CONSTRAINT run_targets_harness_check,
  ADD CONSTRAINT run_targets_harness_check CHECK (harness IN ('hermes','openclaw','opencode')),
  ADD COLUMN opencode_session_id text,
  ADD CONSTRAINT opencode_binding CHECK (
    (harness='opencode' AND opencode_session_id IS NOT NULL AND opencode_session_id ~ '^ses_[A-Za-z0-9]{26}$')
    OR (harness<>'opencode' AND opencode_session_id IS NULL));
CREATE UNIQUE INDEX one_opencode_session ON harniqo.run_targets(opencode_session_id)
  WHERE opencode_session_id IS NOT NULL;

CREATE OR REPLACE FUNCTION harniqo.keep_target_harness() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.opencode_session_id IS DISTINCT FROM OLD.opencode_session_id OR NEW.harness<>OLD.harness OR NEW.output_approval<>OLD.output_approval THEN
    RAISE EXCEPTION 'immutable_target_harness';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER keep_target_harness ON harniqo.run_targets;
CREATE TRIGGER keep_target_harness BEFORE UPDATE OF harness,output_approval,opencode_session_id ON harniqo.run_targets
  FOR EACH ROW EXECUTE FUNCTION harniqo.keep_target_harness();

CREATE OR REPLACE FUNCTION harniqo.missing_features(doc jsonb,features text[],files_enabled boolean) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT ARRAY(SELECT DISTINCT f FROM unnest(features) f WHERE
    doc IS NULL OR coalesce(doc->>'harness','') NOT IN ('hermes','openclaw','opencode')
    OR (doc->>'harness'='openclaw' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '2026.10.8'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad'
      OR f IN ('clarification','strong_stop')))
    OR (doc->>'harness'='opencode' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '1.19.5'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c'
      OR f NOT IN ('new_session','native_resume','usage')))
    OR doc->>'integration_mode' IS DISTINCT FROM 'managed_native'
    OR doc->>'stage' NOT IN ('stable','preview')
    OR doc->'features'->(CASE WHEN f='strong_stop' THEN 'reliable_stop' ELSE f END)->>'status' IS DISTINCT FROM 'supported'
    OR (f='strong_stop' AND doc->>'stop_guarantee' NOT IN ('process_tree','workspace_vm'))
    OR (f='files' AND NOT files_enabled) ORDER BY f)
$$;

ALTER TABLE harniqo.attempt_model_usage DROP CONSTRAINT native_measurement_origin,
  ADD CONSTRAINT native_measurement_origin CHECK (
    (precision,source) IN (('actual','hermes_admission_usage'),('actual','openclaw_history_usage'),('actual','opencode_message_usage'),('unknown','unavailable')));
CREATE OR REPLACE FUNCTION harniqo.measurement_origin() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE runtime text;
BEGIN
  SELECT t.harness INTO STRICT runtime FROM harniqo.runs r JOIN harniqo.run_targets t
    USING(organization_id,project_id,principal_id,session_id)
    WHERE (r.organization_id,r.project_id,r.principal_id,r.id)=(NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.run_id);
  IF runtime='openclaw' THEN
    NEW.source:='openclaw_history_usage';
  ELSIF runtime='opencode' THEN
    NEW.source:='opencode_message_usage';
  ELSIF NEW.source<>'hermes_admission_usage' THEN
    RAISE EXCEPTION 'measurement_runtime_mismatch';
  END IF;
  RETURN NEW;
END $$;
