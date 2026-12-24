-- The approval profile is inseparable from the target and its connector route.
ALTER TABLE harniqo.run_targets ADD COLUMN output_approval boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT output_approval OR harness='openclaw');

CREATE OR REPLACE FUNCTION harniqo.keep_target_harness() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.harness<>OLD.harness OR NEW.output_approval<>OLD.output_approval THEN
    RAISE EXCEPTION 'immutable_target_harness';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER keep_target_harness ON harniqo.run_targets;
CREATE TRIGGER keep_target_harness BEFORE UPDATE OF harness,output_approval ON harniqo.run_targets
  FOR EACH ROW EXECUTE FUNCTION harniqo.keep_target_harness();
