-- The database derives the source from the bound target, never from client input.
ALTER TABLE harniqo.attempt_model_usage DROP CONSTRAINT native_measurement_origin,
  ADD CONSTRAINT octop_measured_turn CHECK (
    source <> 'octop_service_usage' OR (served_model IS NOT NULL AND input_tokens IS NOT NULL
      AND output_tokens IS NOT NULL AND total_tokens IS NOT NULL AND input_tokens > 0 AND output_tokens > 0
      AND total_tokens = input_tokens + output_tokens)),
  ADD CONSTRAINT native_measurement_origin CHECK (
    (precision,source) IN (('actual','hermes_admission_usage'),('actual','openclaw_history_usage'),('actual','opencode_message_usage'),('actual','octop_service_usage'),('unknown','unavailable')));
CREATE OR REPLACE FUNCTION harniqo.measurement_origin() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE runtime text;
BEGIN
  SELECT t.harness INTO STRICT runtime FROM harniqo.runs r JOIN harniqo.run_targets t
    USING(organization_id,project_id,principal_id,session_id)
    WHERE (r.organization_id,r.project_id,r.principal_id,r.id)=(NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.run_id);
  IF runtime='openclaw' THEN
    NEW.source:='openclaw_history_usage';
  ELSIF runtime='octop' THEN
    NEW.source:='octop_service_usage';
  ELSIF runtime='opencode' THEN
    NEW.source:='opencode_message_usage';
  ELSIF NEW.source<>'hermes_admission_usage' THEN
    RAISE EXCEPTION 'measurement_runtime_mismatch';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION harniqo.missing_features(doc jsonb,features text[],files_enabled boolean) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT ARRAY(SELECT DISTINCT f FROM unnest(features) f WHERE
    doc IS NULL OR coalesce(doc->>'harness','') NOT IN ('hermes','openclaw','opencode','octop')
    OR (doc->>'harness'='openclaw' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '2026.10.8'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad'
      OR f IN ('clarification','strong_stop')))
    OR (doc->>'harness'='octop' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '1.0.3b1'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:8dbb51439f4ff7597352035e30e7d0099e3ba6e143fd538c9a2f4a4cd0f932c7'
      OR f NOT IN ('new_session','native_resume','files','tool_approval','usage')))
    OR (doc->>'harness'='opencode' AND (
      doc->>'profile' IS DISTINCT FROM 'dedicated' OR doc->>'harness_version' IS DISTINCT FROM '1.19.5'
      OR doc->>'image_digest' IS DISTINCT FROM 'sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c'
      OR f NOT IN ('new_session','native_resume','usage','tool_approval','files')))
    OR doc->>'integration_mode' IS DISTINCT FROM 'managed_native'
    OR doc->>'stage' NOT IN ('stable','preview')
    OR doc->'features'->(CASE WHEN f='strong_stop' THEN 'reliable_stop' ELSE f END)->>'status' IS DISTINCT FROM 'supported'
    OR (f='strong_stop' AND doc->>'stop_guarantee' NOT IN ('process_tree','workspace_vm'))
    OR (f='files' AND NOT files_enabled) ORDER BY f)
$$;
