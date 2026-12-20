-- The harness belongs to the immutable personal target, never to its display name.
ALTER TABLE harniqo.run_targets ADD COLUMN harness text NOT NULL DEFAULT 'hermes'
  CHECK (harness IN ('hermes','openclaw'));
CREATE FUNCTION harniqo.keep_target_harness() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.harness<>OLD.harness THEN RAISE EXCEPTION 'immutable_target_harness'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER keep_target_harness BEFORE UPDATE OF harness ON harniqo.run_targets
  FOR EACH ROW EXECUTE FUNCTION harniqo.keep_target_harness();
REVOKE ALL ON FUNCTION harniqo.keep_target_harness() FROM PUBLIC;
