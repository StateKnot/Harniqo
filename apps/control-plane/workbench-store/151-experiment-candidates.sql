-- Existing manifests keep their original coordinates and digests.
ALTER TABLE harniqo.trials
  DROP CONSTRAINT trials_candidate_check,
  ADD CONSTRAINT trials_candidate_check CHECK (candidate BETWEEN 1 AND 32);
