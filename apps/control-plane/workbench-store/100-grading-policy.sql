-- Opt in with a new immutable policy revision. A Run and its independent
-- verification attempts have separate holds. Never price a historical lease
-- using today's terms.
ALTER TABLE harniqo.project_spend_revisions ADD COLUMN per_verification_hold numeric
  CHECK (per_verification_hold>0 AND per_verification_hold<=amount_limit AND scale(per_verification_hold)<=12);
