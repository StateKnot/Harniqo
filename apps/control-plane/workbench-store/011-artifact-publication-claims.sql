-- Apply after 010, as the same independent schema owner, in one transaction.
-- Publication exclusivity is short-lived; writer_until retains its separate
-- 15-minute protection against GC racing an uncertain object-store write.
ALTER TABLE harniqo.workbench_objects ADD COLUMN claim_until timestamptz;
UPDATE harniqo.workbench_objects
  SET claim_until = LEAST(writer_until, statement_timestamp() + interval '60 seconds')
  WHERE writer_token IS NOT NULL;
ALTER TABLE harniqo.workbench_objects ADD CONSTRAINT workbench_object_publication_claim
  CHECK ((writer_token IS NULL) = (claim_until IS NULL)
    AND (claim_until IS NULL OR (purpose = 'artifact' AND isfinite(claim_until))));
GRANT INSERT (claim_until), UPDATE (claim_until)
  ON harniqo.workbench_objects TO harniqo_control, harniqo_worker;

CREATE FUNCTION harniqo.workbench_object_claim_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, harniqo AS $function$
DECLARE owner_role boolean;
BEGIN
  SELECT current_user = pg_get_userbyid(relowner) INTO owner_role
    FROM pg_class WHERE oid = 'harniqo.workbench_objects'::regclass;
  IF owner_role THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.writer_token, NEW.claim_until) IS NOT DISTINCT FROM (OLD.writer_token, OLD.claim_until) THEN
      RETURN NEW;
    END IF;
    IF OLD.state <> 'registered' THEN
      RAISE EXCEPTION 'object_already_reclaiming' USING ERRCODE = '23514';
    END IF;
    IF NEW.writer_token IS NOT NULL AND OLD.writer_token IS NOT NULL
      AND NEW.writer_token IS DISTINCT FROM OLD.writer_token AND OLD.claim_until > clock_timestamp() THEN
      RAISE EXCEPTION 'artifact_publication_already_claimed' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.claim_until IS NOT NULL AND
    (NEW.claim_until <= clock_timestamp() OR NEW.claim_until > clock_timestamp() + interval '60 seconds') THEN
    RAISE EXCEPTION 'invalid_artifact_publication_claim' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $function$;
REVOKE ALL ON FUNCTION harniqo.workbench_object_claim_guard() FROM PUBLIC;
CREATE TRIGGER workbench_object_claim_guard BEFORE INSERT OR UPDATE ON harniqo.workbench_objects
  FOR EACH ROW EXECUTE FUNCTION harniqo.workbench_object_claim_guard();
