-- Counters include reserved, unpublished and deleting objects until storage confirms deletion.
ALTER TABLE harniqo.workbench_organization_budgets
  ADD COLUMN quota_revision integer NOT NULL DEFAULT 0 CHECK(quota_revision>=0),
  ADD COLUMN storage_limit bigint CHECK(storage_limit>=0),
  ADD COLUMN storage_used bigint NOT NULL DEFAULT 0 CHECK(storage_used>=0);
ALTER TABLE harniqo.workbench_project_budgets
  ADD COLUMN quota_revision integer NOT NULL DEFAULT 0 CHECK(quota_revision>=0),
  ADD COLUMN storage_limit bigint CHECK(storage_limit>=0),
  ADD COLUMN storage_used bigint NOT NULL DEFAULT 0 CHECK(storage_used>=0);

LOCK TABLE harniqo.workbench_objects IN SHARE ROW EXCLUSIVE MODE;
UPDATE harniqo.workbench_project_budgets p SET storage_used=s.bytes
FROM (SELECT organization_id,project_id,sum(size_bytes) AS bytes FROM harniqo.workbench_objects
      WHERE state<>'deleted' GROUP BY organization_id,project_id) s
WHERE (p.organization_id,p.project_id)=(s.organization_id,s.project_id);
UPDATE harniqo.workbench_organization_budgets o SET storage_used=s.bytes
FROM (SELECT organization_id,sum(storage_used) AS bytes FROM harniqo.workbench_project_budgets GROUP BY organization_id) s
WHERE o.organization_id=s.organization_id;
DO $$
BEGIN
  IF EXISTS(SELECT FROM harniqo.workbench_objects o LEFT JOIN harniqo.workbench_project_budgets p
            USING(organization_id,project_id) WHERE o.state<>'deleted' AND p.project_id IS NULL)
  THEN RAISE EXCEPTION 'missing_object_budget'; END IF;
END $$;

CREATE FUNCTION harniqo.account_object_storage() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE delta bigint;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state='deleted' THEN RETURN NULL; END IF;
    delta:=NEW.size_bytes;
  ELSE
    IF (OLD.organization_id,OLD.project_id,OLD.size_bytes)<>(NEW.organization_id,NEW.project_id,NEW.size_bytes)
        OR (OLD.state='deleted' AND NEW.state<>'deleted') THEN RAISE EXCEPTION 'immutable_object_scope'; END IF;
    IF NEW.state<>'deleted' OR OLD.state='deleted' THEN RETURN NULL; END IF;
    delta:=-OLD.size_bytes;
  END IF;
  UPDATE harniqo.workbench_organization_budgets SET storage_used=storage_used+delta
    WHERE organization_id=NEW.organization_id AND (delta<=0 OR storage_limit IS NULL OR storage_used+delta<=storage_limit);
  IF NOT FOUND THEN RAISE EXCEPTION 'organization_storage_limit' USING ERRCODE='HQ108'; END IF;
  UPDATE harniqo.workbench_project_budgets SET storage_used=storage_used+delta
    WHERE organization_id=NEW.organization_id AND project_id=NEW.project_id
      AND (delta<=0 OR storage_limit IS NULL OR storage_used+delta<=storage_limit);
  IF NOT FOUND THEN RAISE EXCEPTION 'project_storage_limit' USING ERRCODE='HQ108'; END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION harniqo.account_object_storage() FROM PUBLIC;
CREATE TRIGGER charge_object_storage AFTER INSERT OR UPDATE OF state,organization_id,project_id,size_bytes
 ON harniqo.workbench_objects FOR EACH ROW EXECUTE FUNCTION harniqo.account_object_storage();

-- A budget grant confers no file, secret or execution permissions.
CREATE TABLE harniqo.budget_administrators (
  organization_id uuid NOT NULL REFERENCES harniqo.workbench_organization_budgets,
  principal_id uuid NOT NULL, enabled boolean NOT NULL,
  PRIMARY KEY(organization_id,principal_id)
);
CREATE TABLE harniqo.budget_grant_history (
  organization_id uuid NOT NULL, principal_id uuid NOT NULL, enabled boolean NOT NULL,
  change_id uuid NOT NULL, changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_by name NOT NULL DEFAULT session_user, PRIMARY KEY(organization_id,change_id),
  FOREIGN KEY(organization_id,principal_id) REFERENCES harniqo.budget_administrators
);
CREATE TABLE harniqo.quota_history (
  organization_id uuid NOT NULL REFERENCES harniqo.workbench_organization_budgets,
  project_id uuid, actor_id uuid NOT NULL, context_project uuid NOT NULL,
  request_key text NOT NULL CHECK(length(request_key) BETWEEN 1 AND 128),
  revision integer NOT NULL CHECK(revision>0),
  previous jsonb NOT NULL, command jsonb NOT NULL, changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,actor_id,request_key),
  UNIQUE NULLS NOT DISTINCT(organization_id,project_id,revision),
  FOREIGN KEY(organization_id,project_id) REFERENCES harniqo.workbench_project_budgets
);
REVOKE ALL ON harniqo.budget_administrators,harniqo.budget_grant_history,harniqo.quota_history FROM PUBLIC,
  harniqo_control,harniqo_worker,harniqo_runner_api;
CREATE TRIGGER immutable_quota_audit BEFORE UPDATE OR DELETE ON harniqo.quota_history
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();
CREATE TRIGGER immutable_budget_grants BEFORE UPDATE OR DELETE ON harniqo.budget_grant_history
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();

CREATE FUNCTION harniqo.change_budget_grant(org uuid,actor uuid,allow_access boolean,change uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior harniqo.budget_grant_history;
BEGIN
  PERFORM FROM harniqo.workbench_organization_budgets WHERE organization_id=org FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_organization'; END IF;
  SELECT * INTO prior FROM harniqo.budget_grant_history WHERE organization_id=org AND change_id=change;
  IF FOUND THEN
    IF (prior.principal_id,prior.enabled)<>(actor,allow_access) THEN RAISE EXCEPTION 'grant_conflict'; END IF;
    RETURN;
  END IF;
  IF allow_access AND NOT EXISTS(SELECT FROM harniqo.external_identities
      WHERE organization_id=org AND principal_id=actor AND enabled) THEN RAISE EXCEPTION 'unknown_principal'; END IF;
  INSERT INTO harniqo.budget_administrators VALUES(org,actor,allow_access)
    ON CONFLICT (organization_id,principal_id) DO UPDATE SET enabled=excluded.enabled;
  INSERT INTO harniqo.budget_grant_history(organization_id,principal_id,enabled,change_id)
    VALUES(org,actor,allow_access,change);
END $$;
REVOKE ALL ON FUNCTION harniqo.change_budget_grant(uuid,uuid,boolean,uuid) FROM PUBLIC;

-- A separate lock for monetary postings avoids reversing the admission lock
-- order during settlement. A correction can exceed the cap but must still post.
CREATE TABLE harniqo.organization_spend (
  organization_id uuid NOT NULL REFERENCES harniqo.workbench_organization_budgets,
  currency text NOT NULL CHECK(currency COLLATE "C" ~ '^[A-Z]{3}$'),
  amount_limit numeric CHECK(amount_limit>0 AND amount_limit<1e24 AND scale(amount_limit)<=12),
  held numeric NOT NULL DEFAULT 0 CHECK(held>=0), settled numeric NOT NULL DEFAULT 0 CHECK(settled>=0),
  PRIMARY KEY(organization_id,currency)
);
CREATE UNIQUE INDEX one_organization_spend_cap ON harniqo.organization_spend(organization_id) WHERE amount_limit IS NOT NULL;
REVOKE ALL ON harniqo.organization_spend FROM PUBLIC,harniqo_control,harniqo_runner_api,harniqo_worker;
INSERT INTO harniqo.organization_spend(organization_id,currency,held,settled)
  SELECT organization_id,currency,sum(held),sum(settled) FROM harniqo.project_spend_accounts GROUP BY organization_id,currency;

CREATE FUNCTION harniqo.account_organization_spend() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE dh numeric:=NEW.held; ds numeric:=NEW.settled;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (OLD.organization_id,OLD.project_id,OLD.currency)<>(NEW.organization_id,NEW.project_id,NEW.currency)
      THEN RAISE EXCEPTION 'immutable_spend_scope'; END IF;
    dh:=dh-OLD.held;
    ds:=ds-OLD.settled;
  ELSE
    IF EXISTS(SELECT FROM harniqo.organization_spend WHERE organization_id=NEW.organization_id
       AND amount_limit IS NOT NULL AND currency<>NEW.currency)
      THEN RAISE EXCEPTION 'organization_currency_conflict' USING ERRCODE='HQ400'; END IF;
    INSERT INTO harniqo.organization_spend(organization_id,currency) VALUES(NEW.organization_id,NEW.currency)
      ON CONFLICT DO NOTHING;
  END IF;
  UPDATE harniqo.organization_spend SET held=held+dh,settled=settled+ds
    WHERE organization_id=NEW.organization_id AND currency=NEW.currency
      AND (dh<=0 OR amount_limit IS NULL OR held+settled+dh+ds<=amount_limit);
  IF NOT FOUND THEN RAISE EXCEPTION 'organization_spend_exhausted' USING ERRCODE='HQ402'; END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION harniqo.account_organization_spend() FROM PUBLIC;
CREATE TRIGGER organization_posting AFTER INSERT OR UPDATE ON harniqo.project_spend_accounts
  FOR EACH ROW EXECUTE FUNCTION harniqo.account_organization_spend();

CREATE FUNCTION harniqo.require_priced_reservation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  -- reserve_workbench_run already locks this organization's budget before the project.
  IF EXISTS(SELECT FROM harniqo.organization_spend s WHERE s.organization_id=NEW.organization_id
      AND s.amount_limit IS NOT NULL AND NOT EXISTS(SELECT FROM harniqo.project_spend_accounts a
        WHERE (a.organization_id,a.project_id,a.currency)=(s.organization_id,NEW.project_id,s.currency)))
    THEN RAISE EXCEPTION 'organization_requires_priced_project' USING ERRCODE='HQ402'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.require_priced_reservation() FROM PUBLIC;
CREATE TRIGGER require_priced_reservation BEFORE INSERT ON harniqo.workbench_budget_reservations
  FOR EACH ROW EXECUTE FUNCTION harniqo.require_priced_reservation();


-- One provider-confirmed total per UTC billing month and project. Corrections
-- append to a single chain. Missing invoices have no zero-valued substitute.
CREATE TABLE harniqo.storage_statements (
  organization_id uuid NOT NULL,project_id uuid NOT NULL,period date NOT NULL CHECK(extract(day FROM period)=1),
  settlement_id uuid PRIMARY KEY,previous_settlement_id uuid,
  evidence_sha256 text NOT NULL CHECK(evidence_sha256 COLLATE "C" ~ '^[0-9a-f]{64}$'),
  amount numeric NOT NULL CHECK(amount>=0 AND amount<1e24 AND scale(amount)<=12),
  posted_at timestamptz NOT NULL DEFAULT clock_timestamp(), posted_by name NOT NULL DEFAULT session_user,
  UNIQUE(organization_id,project_id,period,settlement_id),
  UNIQUE NULLS NOT DISTINCT(organization_id,project_id,period,previous_settlement_id),
  CHECK(previous_settlement_id IS DISTINCT FROM settlement_id),
  FOREIGN KEY(organization_id,project_id) REFERENCES harniqo.project_spend_accounts,
  FOREIGN KEY(organization_id,project_id,period,previous_settlement_id)
    REFERENCES harniqo.storage_statements(organization_id,project_id,period,settlement_id)
);
CREATE UNIQUE INDEX storage_successor ON harniqo.storage_statements(previous_settlement_id) WHERE previous_settlement_id IS NOT NULL;
REVOKE ALL ON harniqo.storage_statements FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;
CREATE TRIGGER immutable_storage_statement BEFORE UPDATE OR DELETE ON harniqo.storage_statements
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();

CREATE FUNCTION harniqo.project_statement_summary(uuid,uuid,text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
SELECT to_jsonb(report) FROM (
-- One statement snapshot. Only the current settlement of each hold is billable.
-- The revision on a hold remains authoritative after the next policy is published.
WITH terms AS MATERIALIZED (
  SELECT revision_id,per_run_hold,per_verification_hold FROM harniqo.project_spend_revisions
  WHERE organization_id=$1 AND project_id=$2 AND currency=$3
), runs AS MATERIALIZED (
  SELECT h.run_id,h.state,t.per_run_hold AS price,s.amount,s.charges,s.previous_settlement_id
  FROM terms t JOIN harniqo.run_spend_holds h USING(revision_id)
  LEFT JOIN harniqo.run_spend_statements s USING(run_id,settlement_id)
), grading AS (
  SELECT h.state,t.per_verification_hold AS price,s.amount,s.previous_settlement_id
  FROM terms t JOIN harniqo.verification_spend_holds h USING(revision_id)
  LEFT JOIN harniqo.verification_spend_statements s USING(verification_id,settlement_id)
), postings AS (
  SELECT state,price,amount,previous_settlement_id,'run' AS kind FROM runs
  UNION ALL
  SELECT state,price,amount,previous_settlement_id,'grade' FROM grading
  UNION ALL
  SELECT 'settled',0,s.amount,s.previous_settlement_id,'storage' FROM harniqo.storage_statements s
  WHERE s.organization_id=$1 AND s.project_id=$2 AND NOT EXISTS(
    SELECT FROM harniqo.storage_statements newer WHERE newer.previous_settlement_id=s.settlement_id)
), totals AS (
  SELECT coalesce(sum(price) FILTER(WHERE state='reserved'),0) AS reserved,
    coalesce(sum(price) FILTER(WHERE state='awaiting_bill'),0) AS pending,
    count(*) FILTER(WHERE state='awaiting_bill') AS awaiting,
    coalesce(sum(amount),0) AS billed,coalesce(sum(amount) FILTER(WHERE kind='grade'),0) AS grading,
    sum(amount) FILTER(WHERE kind='storage') AS storage,
    count(amount) AS settled_count,count(previous_settlement_id) AS corrected_count
  FROM postings
), details AS (
  SELECT coalesce(sum((item->>'model')::numeric),0) AS model,
    coalesce(sum((item->>'environment')::numeric),0) AS environment,
    coalesce(sum((item->>'model')::numeric+(item->>'environment')::numeric)
      FILTER(WHERE a.retry_of IS NOT NULL),0) AS retry,
    count(*) FILTER(WHERE a.attempt_id IS NULL) AS unmatched
  FROM runs r CROSS JOIN LATERAL jsonb_array_elements(r.charges) item
  LEFT JOIN harniqo.hermes_attempts a ON a.run_id=r.run_id AND a.attempt_id=(item->>'attempt_id')::uuid
), coverage AS (
  SELECT
    (SELECT count(*) FROM harniqo.workbench_budget_reservations b
      WHERE b.organization_id=$1 AND b.project_id=$2
        AND NOT EXISTS (SELECT FROM runs r WHERE r.run_id=b.run_id)) AS unpriced_runs,
    (SELECT count(*) FROM harniqo.verification_attempts v
      WHERE v.organization_id=$1 AND v.project_id=$2
        AND NOT EXISTS (SELECT FROM harniqo.verification_spend_holds h
                        JOIN terms t USING(revision_id) WHERE h.verification_id=v.id)) AS unpriced_grades
), balances AS (
  SELECT a.revision_id,v.amount_limit,a.held,a.settled,a.awaiting_bills,
    a.held-t.reserved-t.pending AS held_delta,a.settled-t.billed AS settled_delta,
    a.awaiting_bills-t.awaiting AS count_delta,v.amount_limit-a.held-a.settled AS available,
    t.*,d.*
  FROM harniqo.project_spend_accounts a JOIN harniqo.project_spend_revisions v USING(revision_id)
  CROSS JOIN totals t CROSS JOIN details d
  WHERE a.organization_id=$1 AND a.project_id=$2 AND a.currency=$3
)
SELECT statement_timestamp() AS observed_at,revision_id,trim_scale(amount_limit)::text AS amount_limit,
  trim_scale(available)::text AS available,trim_scale(held)::text AS held,trim_scale(settled)::text AS settled,
  awaiting_bills,unpriced_runs::text,unpriced_grades::text,trim_scale(reserved)::text AS reserved,trim_scale(pending)::text AS pending_hold,
  trim_scale(billed)::text AS billed,settled_count::text,corrected_count::text,
  trim_scale(model)::text AS model,trim_scale(environment)::text AS environment,
  trim_scale(storage)::text AS storage,trim_scale(grading)::text AS grading,trim_scale(retry)::text AS retry_included,
  trim_scale(held_delta)::text AS held_delta,trim_scale(settled_delta)::text AS settled_delta,count_delta::text,
  array_remove(ARRAY[
    CASE WHEN held_delta<>0 OR settled_delta<>0 OR count_delta<>0 THEN 'account_mismatch' END,
    CASE WHEN model+environment+grading+coalesce(storage,0)<>billed OR unmatched<>0 THEN 'charge_mismatch' END,
    CASE WHEN unpriced_runs+unpriced_grades>0 THEN 'unpriced_activity' END,
    CASE WHEN available<0 THEN 'over_limit' END,
    CASE WHEN awaiting>0 THEN 'pending_bills' END
  ],NULL) AS alerts
FROM balances CROSS JOIN coverage
) report
$$;
REVOKE ALL ON FUNCTION harniqo.project_statement_summary(uuid,uuid,text) FROM PUBLIC;

CREATE FUNCTION harniqo.change_usage_limits(pid uuid,request text,body jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  target uuid:=CASE WHEN body->>'scope'='project' THEN pid END;
  runs integer:=(body->>'run_limit')::integer;
  concurrency integer:=(body->>'concurrent_limit')::integer;
  storage bigint:=(body->>'storage_limit')::bigint;
  money jsonb:=nullif(body->'money','null'::jsonb);
  unit text:=money->>'currency';
  cap numeric:=(money->>'amount_limit')::numeric;
  prior harniqo.quota_history;
  old_limits jsonb;
  old_money jsonb;
  account harniqo.project_spend_accounts;
  policy uuid;
  rev integer;
  next_id uuid;
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.budget_administrators WHERE organization_id=org AND principal_id=actor AND enabled)
    THEN RAISE EXCEPTION 'budget_admin_required' USING ERRCODE='HQ403'; END IF;
  -- The same order as Run admission and storage registration. Recheck access
  -- after waiting on the lock, including for idempotent retries.
  PERFORM FROM harniqo.workbench_organization_budgets WHERE organization_id=org FOR UPDATE;
  PERFORM FROM harniqo.budget_administrators WHERE organization_id=org AND principal_id=actor AND enabled FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'budget_admin_required' USING ERRCODE='HQ403'; END IF;
  PERFORM FROM harniqo.project_memberships WHERE organization_id=org AND project_id=pid AND principal_id=actor AND can_read FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'project_required' USING ERRCODE='HQ403'; END IF;
  SELECT * INTO prior FROM harniqo.quota_history WHERE organization_id=org AND actor_id=actor AND request_key=request;
  IF FOUND THEN
    IF prior.context_project<>pid OR prior.command<>body THEN RAISE EXCEPTION 'quota_change_conflict' USING ERRCODE='HQ109'; END IF;
    RETURN;
  END IF;
  IF NOT coalesce((body->>'scope') IN ('organization','project') AND length(btrim(body->>'reason')) BETWEEN 1 AND 240
      AND runs>0 AND concurrency BETWEEN 1 AND runs AND (storage IS NULL OR storage>=0)
      AND body ?& ARRAY['revision','storage_limit','money'] AND (money IS NULL OR
        (unit COLLATE "C" ~ '^[A-Z]{3}$' AND cap>0 AND cap<1e24 AND scale(cap)<=12)),false)
    THEN RAISE EXCEPTION 'invalid_quota' USING ERRCODE='HQ400'; END IF;
  IF target IS NULL THEN
    SELECT quota_revision,jsonb_build_object('run_limit',run_limit,'concurrent_limit',concurrent_limit,
      'storage_limit',storage_limit::text) INTO rev,old_limits
      FROM harniqo.workbench_organization_budgets WHERE organization_id=org AND admitted_runs<=runs;
  ELSE
    SELECT quota_revision,budget_policy_id,jsonb_build_object('run_limit',run_limit,'concurrent_limit',concurrent_limit,
      'storage_limit',storage_limit::text) INTO rev,policy,old_limits
      FROM harniqo.workbench_project_budgets WHERE organization_id=org AND project_id=target AND admitted_runs<=runs FOR UPDATE;
  END IF;
  IF rev IS NULL THEN RAISE EXCEPTION 'below_admitted' USING ERRCODE='HQ400'; END IF;
  IF rev IS DISTINCT FROM (body->>'revision')::integer THEN RAISE EXCEPTION 'quota_changed' USING ERRCODE='HQ062'; END IF;

  IF target IS NULL THEN
    SELECT jsonb_build_object('currency',currency,'amount_limit',trim_scale(amount_limit)::text)
      INTO old_money FROM harniqo.organization_spend WHERE organization_id=org AND amount_limit IS NOT NULL;
    IF money IS NOT NULL THEN
      IF old_money->>'currency'<>unit OR EXISTS(SELECT FROM harniqo.project_spend_accounts
          WHERE organization_id=org AND currency<>unit)
        OR EXISTS(SELECT FROM harniqo.workbench_budget_reservations b WHERE b.organization_id=org AND b.finalized_at IS NULL
          AND NOT EXISTS(SELECT FROM harniqo.run_spend_holds h WHERE h.run_id=b.run_id))
        THEN RAISE EXCEPTION 'incompatible_budget' USING ERRCODE='HQ400'; END IF;
      INSERT INTO harniqo.organization_spend(organization_id,currency,amount_limit) VALUES(org,unit,cap)
        ON CONFLICT(organization_id,currency) DO UPDATE SET amount_limit=excluded.amount_limit;
    END IF;
    UPDATE harniqo.workbench_organization_budgets SET run_limit=runs,concurrent_limit=concurrency,
      storage_limit=storage,quota_revision=rev+1 WHERE organization_id=org;
  ELSE
    SELECT * INTO account FROM harniqo.project_spend_accounts WHERE organization_id=org AND project_id=pid FOR UPDATE;
    IF account.revision_id IS NOT NULL THEN
      SELECT jsonb_build_object('revision_id',revision_id,'currency',currency,'amount_limit',trim_scale(amount_limit)::text,
        'per_run_hold',trim_scale(per_run_hold)::text,'per_verification_hold',trim_scale(per_verification_hold)::text)
        INTO old_money FROM harniqo.project_spend_revisions WHERE revision_id=account.revision_id;
    END IF;
    IF money IS NOT NULL THEN
      IF account.revision_id IS DISTINCT FROM (money->>'previous_revision_id')::uuid
        THEN RAISE EXCEPTION 'spend_changed' USING ERRCODE='HQ062'; END IF;
      IF account.currency<>unit OR EXISTS(SELECT FROM harniqo.organization_spend
           WHERE organization_id=org AND amount_limit IS NOT NULL AND currency<>unit)
        OR (account.revision_id IS NULL AND EXISTS(SELECT FROM harniqo.workbench_budget_reservations
          WHERE organization_id=org AND project_id=pid AND finalized_at IS NULL))
        OR NOT coalesce((money->>'per_run_hold')::numeric>0 AND (money->>'per_run_hold')::numeric<=cap
          AND (money->>'per_verification_hold')::numeric>0 AND (money->>'per_verification_hold')::numeric<=cap,false)
        THEN RAISE EXCEPTION 'incompatible_budget' USING ERRCODE='HQ400'; END IF;
      next_id:=gen_random_uuid();
      INSERT INTO harniqo.project_spend_revisions(organization_id,project_id,budget_policy_id,revision_id,
          previous_revision_id,currency,amount_limit,per_run_hold,per_verification_hold)
        VALUES(org,pid,policy,next_id,account.revision_id,unit,cap,(money->>'per_run_hold')::numeric,
          (money->>'per_verification_hold')::numeric);
      INSERT INTO harniqo.project_spend_accounts(organization_id,project_id,currency,revision_id)
        VALUES(org,pid,unit,next_id) ON CONFLICT(organization_id,project_id) DO UPDATE SET revision_id=excluded.revision_id;
    END IF;
    UPDATE harniqo.workbench_project_budgets SET run_limit=runs,concurrent_limit=concurrency,
      storage_limit=storage,quota_revision=rev+1 WHERE organization_id=org AND project_id=pid;
  END IF;
  INSERT INTO harniqo.quota_history(organization_id,project_id,actor_id,context_project,request_key,revision,previous,command)
    VALUES(org,target,actor,pid,request,rev+1,old_limits||jsonb_build_object('money',old_money),body);
END $$;
REVOKE ALL ON FUNCTION harniqo.change_usage_limits(uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.change_usage_limits(uuid,text,jsonb) TO harniqo_control;

CREATE FUNCTION harniqo.read_usage_limits(pid uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  org uuid:=nullif(current_setting('app.organization_id',true),'')::uuid;
  actor uuid:=nullif(current_setting('app.principal_id',true),'')::uuid;
  admin boolean;
  result jsonb;
  history jsonb;
  project_money jsonb;
  org_money jsonb;
  org_currency text;
  currencies jsonb;
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.project_memberships WHERE organization_id=org AND project_id=pid
       AND principal_id=actor AND can_read) THEN RETURN NULL; END IF;
  admin:=EXISTS(SELECT FROM harniqo.budget_administrators WHERE organization_id=org AND principal_id=actor AND enabled);
  SELECT (harniqo.project_statement_summary(org,pid,a.currency)-'observed_at')||
    jsonb_build_object('currency',a.currency,'per_run_hold',trim_scale(v.per_run_hold)::text,
      'per_verification_hold',trim_scale(v.per_verification_hold)::text)
    INTO project_money FROM harniqo.project_spend_accounts a JOIN harniqo.project_spend_revisions v USING(revision_id)
    WHERE a.organization_id=org AND a.project_id=pid;
  SELECT currency,jsonb_build_object('currency',currency,'amount_limit',trim_scale(amount_limit)::text,
      'held',trim_scale(held)::text,'settled',trim_scale(settled)::text,
      'available',trim_scale(amount_limit-held-settled)::text)
    INTO org_currency,org_money FROM harniqo.organization_spend WHERE organization_id=org AND amount_limit IS NOT NULL;
  IF admin THEN
    WITH outstanding AS (
      SELECT revision_id,per_run_hold AS price FROM harniqo.run_spend_holds h
        JOIN harniqo.project_spend_revisions v USING(revision_id) WHERE v.organization_id=org AND h.state='awaiting_bill'
      UNION ALL
      SELECT revision_id,per_verification_hold FROM harniqo.verification_spend_holds h
        JOIN harniqo.project_spend_revisions v USING(revision_id) WHERE v.organization_id=org AND h.state='awaiting_bill'
    ), pending AS (
      SELECT currency,sum(price) AS amount,count(*) AS bills FROM outstanding
        JOIN harniqo.project_spend_revisions USING(revision_id) GROUP BY currency
    )
    SELECT jsonb_agg(jsonb_build_object('currency',currency,'held',trim_scale(held)::text,
      'settled',trim_scale(settled)::text,'pending_hold',trim_scale(coalesce(amount,0))::text,
      'awaiting_bills',coalesce(bills,0)::text) ORDER BY currency) INTO currencies
      FROM harniqo.organization_spend LEFT JOIN pending USING(currency) WHERE organization_id=org;
  END IF;
  SELECT jsonb_build_object('organization_id',org,'project_id',pid,
    'observed_at',to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'organization_storage_exhausted',coalesce(o.storage_used>=o.storage_limit,false),
    'organization_funds_exhausted',org_money IS NOT NULL AND
      (project_money IS NULL OR project_money->>'currency'<>org_currency OR
        (org_money->>'available')::numeric<(project_money->>'per_run_hold')::numeric),
    'project',jsonb_build_object('revision',p.quota_revision,'run_limit',p.run_limit,'admitted_runs',p.admitted_runs,
      'concurrent_limit',p.concurrent_limit,'active_reservations',active.project_count,
      'storage_limit',p.storage_limit::text,'storage_used',p.storage_used::text,'money',project_money),
    'organization',CASE WHEN admin THEN jsonb_build_object('revision',o.quota_revision,'run_limit',o.run_limit,
      'admitted_runs',o.admitted_runs,'concurrent_limit',o.concurrent_limit,'active_reservations',active.org_count,
      'storage_limit',o.storage_limit::text,'storage_used',o.storage_used::text,'money',org_money,'currencies',coalesce(currencies,'[]'::jsonb)) END)
  INTO result FROM harniqo.workbench_project_budgets p JOIN harniqo.workbench_organization_budgets o USING(organization_id)
    CROSS JOIN LATERAL (SELECT count(*) AS org_count,count(*) FILTER(WHERE r.project_id=p.project_id) AS project_count
      FROM harniqo.workbench_budget_reservations r WHERE r.organization_id=org AND r.finalized_at IS NULL) active
    WHERE p.organization_id=org AND p.project_id=pid;
  IF admin THEN
    SELECT jsonb_agg(jsonb_build_object('scope',command->>'scope','revision',revision,'actor_id',actor_id,
      'reason',command->>'reason','changed_at',to_char(changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      ORDER BY changed_at DESC,revision DESC) INTO history
      FROM (SELECT * FROM harniqo.quota_history WHERE organization_id=org AND (project_id IS NULL OR project_id=pid)
        ORDER BY changed_at DESC,revision DESC LIMIT 20) recent;
  END IF;
  RETURN result||jsonb_build_object('history',coalesce(history,'[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION harniqo.read_usage_limits(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.read_usage_limits(uuid) TO harniqo_control;
