-- Operator-published versions are append only. Rates are decimal currency per
-- million tokens and per second of the exclusive allocation, respectively.
CREATE TABLE harniqo.deployment_rate_cards (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    deployment_id uuid NOT NULL,
    deployment_revision_id uuid NOT NULL,
    price_version uuid PRIMARY KEY,
    previous_version uuid REFERENCES harniqo.deployment_rate_cards(price_version),
    ordinal bigint GENERATED ALWAYS AS IDENTITY,
    published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    currency text CHECK (currency COLLATE "C" ~ '^[A-Z]{3}$'),
    input_per_million numeric CHECK (input_per_million BETWEEN 0 AND 999999999.999999 AND scale(input_per_million) <= 6),
    output_per_million numeric CHECK (output_per_million BETWEEN 0 AND 999999999.999999 AND scale(output_per_million) <= 6),
    environment_per_second numeric CHECK (environment_per_second BETWEEN 0 AND 999999999.999999999 AND scale(environment_per_second) <= 9),
    CHECK ((input_per_million IS NULL) = (output_per_million IS NULL)),
    -- An all-null entry withdraws pricing for future admissions only.
    CHECK ((currency IS NULL) = (input_per_million IS NULL AND environment_per_second IS NULL)),
    FOREIGN KEY (organization_id,project_id,deployment_id,deployment_revision_id)
        REFERENCES harniqo.deployment_configuration_revisions
                   (organization_id,project_id,deployment_id,deployment_revision_id),
    UNIQUE (deployment_revision_id, ordinal)
);
ALTER TABLE harniqo.deployment_rate_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.deployment_rate_cards FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.deployment_rate_cards TO CURRENT_USER USING (true);

-- Keep the exact unit rates used by each reservation visible only to the Run
-- reader. A catalog change cannot reprice an already admitted Run.
CREATE TABLE harniqo.run_rate_snapshots (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    run_id uuid PRIMARY KEY REFERENCES harniqo.workbench_budget_reservations(run_id),
    price_version uuid NOT NULL REFERENCES harniqo.deployment_rate_cards(price_version),
    model text NOT NULL,
    currency text NOT NULL,
    input_per_million numeric,
    output_per_million numeric,
    environment_per_second numeric,
    FOREIGN KEY (organization_id, project_id, principal_id, run_id)
        REFERENCES harniqo.runs (organization_id, project_id, principal_id, id)
);
ALTER TABLE harniqo.run_rate_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.run_rate_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.run_rate_snapshots TO CURRENT_USER USING (true);
CREATE POLICY project_read ON harniqo.run_rate_snapshots FOR SELECT TO harniqo_control USING (
    organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND principal_id = nullif(current_setting('app.principal_id', true), '')::uuid
    AND EXISTS (SELECT FROM harniqo.project_memberships m
        WHERE (m.organization_id, m.project_id, m.principal_id) =
          (run_rate_snapshots.organization_id, run_rate_snapshots.project_id, run_rate_snapshots.principal_id)
          AND m.can_read)
);
GRANT SELECT ON harniqo.run_rate_snapshots TO harniqo_control;

CREATE FUNCTION harniqo.freeze_run_rates() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
    INSERT INTO harniqo.run_rate_snapshots
        (organization_id, project_id, principal_id, run_id, price_version, model,
         currency, input_per_million, output_per_million, environment_per_second)
    SELECT r.organization_id, r.project_id, r.principal_id, r.id, card.price_version, c.snapshot->>'model',
        card.currency, card.input_per_million, card.output_per_million, card.environment_per_second
    FROM harniqo.runs r JOIN harniqo.deployment_configuration_revisions c
      ON (c.organization_id, c.project_id, c.deployment_revision_id, c.configuration_revision_id) =
         (r.organization_id, r.project_id, r.deployment_revision_id, r.configuration_revision_id)
    JOIN LATERAL (
        SELECT * FROM harniqo.deployment_rate_cards p
        WHERE p.deployment_revision_id = c.deployment_revision_id
        ORDER BY p.ordinal DESC LIMIT 1
    ) card ON card.currency IS NOT NULL
    WHERE r.id = NEW.run_id;
    RETURN NULL;
END
$function$;
REVOKE ALL ON FUNCTION harniqo.freeze_run_rates() FROM PUBLIC;
CREATE TRIGGER freeze_run_rates AFTER INSERT ON harniqo.workbench_budget_reservations
    FOR EACH ROW EXECUTE FUNCTION harniqo.freeze_run_rates();

CREATE TRIGGER immutable_rate_card BEFORE UPDATE OR DELETE ON harniqo.deployment_rate_cards
    FOR EACH ROW EXECUTE FUNCTION harniqo.keep_configuration_record();
CREATE TRIGGER immutable_run_price BEFORE UPDATE OR DELETE ON harniqo.run_rate_snapshots
    FOR EACH ROW EXECUTE FUNCTION harniqo.keep_configuration_record();
