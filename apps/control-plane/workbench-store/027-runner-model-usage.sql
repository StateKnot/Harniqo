-- Complete the placeholder inserted by access_runner_assignment_base in this
-- same transaction. Never rewrite a previously committed usage observation.
CREATE FUNCTION harniqo.runner_model_usage() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE metering jsonb:=NEW.terminal_result->'model_usage';
  model text:=metering->>'model'; tokens jsonb:=metering->'tokens';
  inputs bigint:=(tokens->>'input')::bigint; outputs bigint:=(tokens->>'output')::bigint;
  total bigint:=(tokens->>'total')::bigint;
BEGIN
  IF (model IS NOT NULL AND (model !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$' OR model LIKE '%://%'))
    OR (tokens IS NOT NULL AND (num_nonnulls(inputs,outputs,total)=0
      OR least(inputs,outputs,total)<=0 OR greatest(inputs,outputs,total)>9007199254740991
      OR total<inputs OR total<outputs OR total<>inputs+outputs))
    OR (model IS NULL AND tokens IS NULL) THEN
    RAISE EXCEPTION 'invalid_attempt_usage' USING ERRCODE='22023';
  END IF;
  UPDATE harniqo.attempt_model_usage SET
    served_model=model, input_tokens=inputs, output_tokens=outputs, total_tokens=total,
    precision=CASE WHEN tokens IS NULL THEN 'unknown' ELSE 'actual' END,
    source=CASE WHEN tokens IS NULL THEN 'unavailable' ELSE 'hermes_admission_usage' END
  WHERE run_id=NEW.run_id AND attempt_id=NEW.attempt_id AND native_run_id=NEW.terminal_result->>'native_run_id'
    AND precision='unknown' AND served_model IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing_attempt_usage' USING ERRCODE='HQ409'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.runner_model_usage() FROM PUBLIC;
CREATE TRIGGER runner_model_usage AFTER UPDATE OF terminal_result ON harniqo.runner_assignments
  FOR EACH ROW WHEN (OLD.terminal_result IS NULL AND NEW.terminal_result ? 'model_usage')
  EXECUTE FUNCTION harniqo.runner_model_usage();
