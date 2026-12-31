-- Keep terminal text independently of the shorter event replay window. Existing
-- terminal runs remain NULL until a bounded maintenance pass proves their full
-- event history is still present; missing history is never replaced by ''.
ALTER TABLE harniqo.runs
    ADD COLUMN output_text text,
    ADD COLUMN events_pruned_through bigint NOT NULL DEFAULT 0,
    ADD CONSTRAINT runs_output_text CHECK (output_text IS NULL OR
        (ended_at IS NOT NULL AND char_length(output_text) <= 262144)),
    ADD CONSTRAINT runs_events_pruned_through CHECK (
        events_pruned_through BETWEEN 0 AND last_seq AND
        (events_pruned_through = 0 OR output_text IS NOT NULL));

GRANT UPDATE (output_text) ON harniqo.runs TO harniqo_worker;
-- No runtime role receives DELETE or permission to move the replay watermark.
CREATE INDEX runs_event_retention ON harniqo.runs
    (organization_id, project_id, principal_id, ended_at, id)
    WHERE ended_at IS NOT NULL AND events_pruned_through < last_seq;
