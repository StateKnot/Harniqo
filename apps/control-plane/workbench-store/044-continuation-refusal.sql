-- A refusal is not model output. Keep it visible even after event pruning.
ALTER TABLE harniqo.runs ADD COLUMN continuation_refusal text
  CHECK (continuation_refusal IS NULL OR
    (state='failed' AND native_session IS NULL AND active_attempt_id IS NULL
      AND continuation_refusal IN ('native_session_unavailable','native_session_binding_changed')));
GRANT UPDATE (continuation_refusal) ON harniqo.runs TO harniqo_worker;
