-- Optional monetary admission. Currency amounts are decimals throughout. A
-- fixed, operator-sized hold is distinct from a rate estimate or final bill.
CREATE TABLE harniqo.project_spend_revisions (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    budget_policy_id uuid NOT NULL,
    revision_id uuid PRIMARY KEY,
    previous_revision_id uuid,
    published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    currency text NOT NULL CHECK (currency COLLATE "C" ~ '^[A-Z]{3}$'),
    amount_limit numeric NOT NULL CHECK (amount_limit > 0 AND amount_limit < 1e24 AND scale(amount_limit)<=12),
    per_run_hold numeric NOT NULL CHECK (per_run_hold > 0 AND per_run_hold <= amount_limit AND scale(per_run_hold)<=12),
    UNIQUE (organization_id,project_id,revision_id,currency),
    UNIQUE NULLS NOT DISTINCT (organization_id,project_id,previous_revision_id),
    FOREIGN KEY (organization_id,project_id,budget_policy_id)
      REFERENCES harniqo.workbench_project_budgets (organization_id,project_id,budget_policy_id),
    FOREIGN KEY (organization_id,project_id,previous_revision_id,currency)
      REFERENCES harniqo.project_spend_revisions (organization_id,project_id,revision_id,currency)
);
CREATE TABLE harniqo.project_spend_accounts (
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    currency text NOT NULL,
    revision_id uuid NOT NULL,
    held numeric NOT NULL DEFAULT 0 CHECK (held>=0),
    settled numeric NOT NULL DEFAULT 0 CHECK (settled>=0),
    awaiting_bills integer NOT NULL DEFAULT 0 CHECK (awaiting_bills>=0),
    PRIMARY KEY (organization_id,project_id),
    FOREIGN KEY (organization_id,project_id,revision_id,currency)
      REFERENCES harniqo.project_spend_revisions (organization_id,project_id,revision_id,currency)
);
CREATE TABLE harniqo.run_spend_holds (
    run_id uuid PRIMARY KEY REFERENCES harniqo.workbench_budget_reservations(run_id),
    revision_id uuid NOT NULL REFERENCES harniqo.project_spend_revisions(revision_id),
    state text NOT NULL CHECK (state IN ('reserved','awaiting_bill','released','settled')),
    settlement_id uuid UNIQUE,
    CHECK ((state='settled')=(settlement_id IS NOT NULL))
);
CREATE TABLE harniqo.run_spend_statements (
    run_id uuid NOT NULL REFERENCES harniqo.run_spend_holds(run_id),
    settlement_id uuid PRIMARY KEY,
    previous_settlement_id uuid,
    settled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    evidence_sha256 text NOT NULL CHECK (evidence_sha256 COLLATE "C" ~ '^[a-f0-9]{64}$'),
    charges jsonb NOT NULL CHECK (jsonb_typeof(charges)='array' AND jsonb_array_length(charges)>0),
    amount numeric NOT NULL CHECK (amount>=0 AND amount<1e45 AND scale(amount)<=12),
    UNIQUE (run_id,settlement_id),
    UNIQUE NULLS NOT DISTINCT (run_id,previous_settlement_id),
    CHECK (previous_settlement_id IS DISTINCT FROM settlement_id),
    FOREIGN KEY (run_id,previous_settlement_id) REFERENCES harniqo.run_spend_statements (run_id,settlement_id)
);
ALTER TABLE harniqo.run_spend_holds ADD FOREIGN KEY (run_id,settlement_id)
  REFERENCES harniqo.run_spend_statements (run_id,settlement_id);
ALTER TABLE harniqo.run_spend_statements ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.run_spend_statements FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.run_spend_statements TO CURRENT_USER USING(true);
CREATE FUNCTION harniqo.preserve_spend_history() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'immutable_spend_record';
END $$;
REVOKE ALL ON FUNCTION harniqo.preserve_spend_history() FROM PUBLIC;
CREATE TRIGGER immutable_invoice BEFORE UPDATE OR DELETE ON harniqo.run_spend_statements
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
CREATE TRIGGER immutable_spend_terms BEFORE UPDATE OR DELETE ON harniqo.project_spend_revisions
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
ALTER TABLE harniqo.project_spend_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.project_spend_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE harniqo.project_spend_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.project_spend_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE harniqo.run_spend_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.run_spend_holds FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.project_spend_revisions TO CURRENT_USER USING(true);
CREATE POLICY migration_owner ON harniqo.project_spend_accounts TO CURRENT_USER USING(true);
CREATE POLICY migration_owner ON harniqo.run_spend_holds TO CURRENT_USER USING(true);

CREATE FUNCTION harniqo.reserve_project_spend() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE rule harniqo.project_spend_revisions; started boolean;
BEGIN
  IF TG_OP='INSERT' THEN
    -- The admission function already owns the project budget row. Publication
    -- takes the same lock, including when creating a project's first policy.
    SELECT v.* INTO rule FROM harniqo.project_spend_accounts a
      JOIN harniqo.project_spend_revisions v USING (revision_id)
      WHERE a.organization_id=NEW.organization_id AND a.project_id=NEW.project_id FOR UPDATE OF a;
    IF NOT FOUND THEN RETURN NULL; END IF;
    UPDATE harniqo.project_spend_accounts SET held=held+rule.per_run_hold
      WHERE organization_id=NEW.organization_id AND project_id=NEW.project_id
        AND held+settled+rule.per_run_hold<=rule.amount_limit;
    IF NOT FOUND THEN RAISE EXCEPTION 'project_spend_exhausted' USING ERRCODE='HQ402'; END IF;
    INSERT INTO harniqo.run_spend_holds(run_id,revision_id,state) VALUES(NEW.run_id,rule.revision_id,'reserved');
  ELSIF OLD.finalized_at IS NULL AND NEW.finalized_at IS NOT NULL THEN
    SELECT v.* INTO rule FROM harniqo.run_spend_holds h JOIN harniqo.project_spend_revisions v USING (revision_id)
      WHERE h.run_id=NEW.run_id AND h.state='reserved' FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- Runner completion can release the writer later in this same transaction.
    -- Even a failed Attempt may have incurred VM cost or an in-flight request.
    started:=EXISTS(SELECT FROM harniqo.hermes_attempts WHERE run_id=NEW.run_id);
    UPDATE harniqo.run_spend_holds SET state=CASE WHEN started THEN 'awaiting_bill' ELSE 'released' END
      WHERE run_id=NEW.run_id;
    UPDATE harniqo.project_spend_accounts SET
      held=held-CASE WHEN started THEN 0 ELSE rule.per_run_hold END,
      awaiting_bills=awaiting_bills+CASE WHEN started THEN 1 ELSE 0 END
      WHERE organization_id=NEW.organization_id AND project_id=NEW.project_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'missing_spend_account'; END IF;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION harniqo.reserve_project_spend() FROM PUBLIC;
CREATE TRIGGER reserve_project_spend AFTER INSERT OR UPDATE OF finalized_at ON harniqo.workbench_budget_reservations
  FOR EACH ROW EXECUTE FUNCTION harniqo.reserve_project_spend();

ALTER FUNCTION harniqo.project_run_budget(uuid) RENAME TO project_run_capacity;
REVOKE ALL ON FUNCTION harniqo.project_run_capacity(uuid) FROM harniqo_control;
CREATE FUNCTION harniqo.project_run_budget(p_project uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE capacity jsonb; spend jsonb;
BEGIN
  capacity:=harniqo.project_run_capacity(p_project);
  IF capacity IS NULL THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('currency',a.currency,'amount_limit',trim_scale(v.amount_limit)::text,
      'per_run_hold',trim_scale(v.per_run_hold)::text,'held',trim_scale(a.held)::text,
      'settled',trim_scale(a.settled)::text,'awaiting_bills',a.awaiting_bills)
    INTO spend FROM harniqo.project_spend_accounts a JOIN harniqo.project_spend_revisions v USING (revision_id)
    WHERE a.organization_id=(capacity->>'organization_id')::uuid AND a.project_id=p_project;
  IF NOT FOUND THEN RETURN capacity; END IF;
  RETURN capacity||jsonb_build_object('spend',spend);
END $$;
REVOKE ALL ON FUNCTION harniqo.project_run_budget(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.project_run_budget(uuid) TO harniqo_control;

-- Per-Run details are restricted to the owner. Keep external evidence hashes,
-- billing IDs and the private charge list off both public endpoints.
CREATE FUNCTION harniqo.run_spend_summary(p_run uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('state',h.state,'currency',v.currency,'original_hold',trim_scale(v.per_run_hold)::text)
    || CASE WHEN h.state='settled' THEN jsonb_build_object(
        'source','operator_reconciliation',
        'settled_at',to_char(s.settled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'total_amount',trim_scale(s.amount)::text,
        'model_amount',(SELECT trim_scale(sum((entry->>'model')::numeric))::text FROM jsonb_array_elements(s.charges) entry),
        'environment_amount',(SELECT trim_scale(sum((entry->>'environment')::numeric))::text FROM jsonb_array_elements(s.charges) entry))
      ELSE '{}'::jsonb END
    FROM harniqo.run_spend_holds h JOIN harniqo.project_spend_revisions v USING (revision_id)
    LEFT JOIN harniqo.run_spend_statements s ON s.settlement_id=h.settlement_id
    JOIN harniqo.workbench_budget_reservations b ON b.run_id=h.run_id
    JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(b.organization_id,b.project_id,b.principal_id)
    WHERE h.run_id=p_run AND m.can_read AND m.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
      AND m.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
$$;
REVOKE ALL ON FUNCTION harniqo.run_spend_summary(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.run_spend_summary(uuid) TO harniqo_control;
