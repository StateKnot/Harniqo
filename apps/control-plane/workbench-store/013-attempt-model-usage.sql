-- A receipt must refer to the native Run on this exact scoped Attempt.
ALTER TABLE harniqo.hermes_attempts ADD CONSTRAINT hermes_attempt_native_identity
    UNIQUE (organization_id, project_id, principal_id, run_id, attempt_id, native_run_id);

CREATE TABLE harniqo.attempt_model_usage (
    usage_id uuid PRIMARY KEY,
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    run_id uuid NOT NULL,
    attempt_id uuid NOT NULL,
    native_run_id text NOT NULL,
    precision text NOT NULL CHECK (precision IN ('actual', 'unknown')),
    source text NOT NULL,
    served_model text CHECK (char_length(served_model) BETWEEN 1 AND 200),
    input_tokens bigint CHECK (input_tokens BETWEEN 0 AND 9007199254740991),
    output_tokens bigint CHECK (output_tokens BETWEEN 0 AND 9007199254740991),
    total_tokens bigint CHECK (total_tokens BETWEEN 0 AND 9007199254740991),
    recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    UNIQUE (organization_id, project_id, principal_id, run_id, attempt_id, precision),
    FOREIGN KEY (organization_id, project_id, principal_id, run_id, attempt_id, native_run_id)
        REFERENCES harniqo.hermes_attempts
          (organization_id, project_id, principal_id, run_id, attempt_id, native_run_id),
    CHECK ((precision = 'actual') = (num_nonnulls(input_tokens, output_tokens, total_tokens) > 0)),
    CHECK ((precision, source) IN (('actual', 'hermes_admission_usage'), ('unknown', 'unavailable'))),
    CHECK (total_tokens >= input_tokens AND total_tokens >= output_tokens)
);

ALTER TABLE harniqo.attempt_model_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.attempt_model_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.attempt_model_usage TO CURRENT_USER USING (true);
CREATE POLICY project_read ON harniqo.attempt_model_usage FOR SELECT TO harniqo_control USING (
    EXISTS (SELECT 1 FROM harniqo.project_memberships m
        WHERE (m.organization_id, m.project_id, m.principal_id) =
          (attempt_model_usage.organization_id, attempt_model_usage.project_id, attempt_model_usage.principal_id)
          AND m.can_read)
);
CREATE POLICY worker_scoped ON harniqo.attempt_model_usage TO harniqo_worker USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND project_id = nullif(current_setting('app.project_id', true), '')::uuid
    AND principal_id = nullif(current_setting('app.principal_id', true), '')::uuid
);
GRANT SELECT ON harniqo.attempt_model_usage TO harniqo_control;
GRANT SELECT, INSERT ON harniqo.attempt_model_usage TO harniqo_worker;
