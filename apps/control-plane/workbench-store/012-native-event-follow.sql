-- Per-Attempt replay position and finite user-visible native progress. Existing
-- attempts start with no claim about whether a native stream is available.
ALTER TABLE harniqo.hermes_attempts
    ADD COLUMN native_event_cursor bigint NOT NULL DEFAULT -1 CHECK (native_event_cursor BETWEEN -1 AND 9007199254740991),
    ADD COLUMN native_source_seq integer NOT NULL DEFAULT 0 CHECK (native_source_seq BETWEEN 0 AND 4096),
    ADD COLUMN native_preview_bytes integer NOT NULL DEFAULT 0 CHECK (native_preview_bytes BETWEEN 0 AND 262144),
    ADD COLUMN native_event_state text NOT NULL DEFAULT 'unobserved'
        CHECK (native_event_state IN ('unobserved', 'following', 'closed', 'truncated', 'unavailable', 'limited'));
GRANT UPDATE (native_event_cursor, native_source_seq, native_preview_bytes, native_event_state)
    ON harniqo.hermes_attempts TO harniqo_worker;
