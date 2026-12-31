CREATE FUNCTION harniqo.grading_budget(pid uuid,n integer,grades integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH budget AS (SELECT harniqo.experiment_budget(pid,n) AS b)
  SELECT CASE WHEN v.per_verification_hold IS NULL THEN b ELSE jsonb_set(b,'{spend}',(b->'spend')||
    jsonb_build_object('verification_count',grades,'per_verification_hold',trim_scale(v.per_verification_hold)::text,
      'planned_hold',trim_scale(v.per_run_hold*n+v.per_verification_hold*grades)::text)) END
  FROM budget LEFT JOIN harniqo.project_spend_revisions v ON v.revision_id=(b#>>'{spend,revision_id}')::uuid
  WHERE grades BETWEEN n AND n*2
$$;
REVOKE ALL ON FUNCTION harniqo.grading_budget(uuid,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.grading_budget(uuid,integer,integer) TO harniqo_control;

CREATE TABLE harniqo.verification_spend_holds(
  run_id uuid NOT NULL REFERENCES harniqo.trial_jobs(run_id),
  judge boolean NOT NULL,
  revision_id uuid NOT NULL REFERENCES harniqo.project_spend_revisions,
  verification_id uuid UNIQUE REFERENCES harniqo.verification_attempts,
  state text NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','awaiting_bill','released','settled')),
  settlement_id uuid UNIQUE,
  PRIMARY KEY(run_id,judge),
  CHECK((state='settled')=(settlement_id IS NOT NULL)),
  CHECK(state IN ('reserved','released') OR verification_id IS NOT NULL)
);
CREATE TABLE harniqo.verification_spend_statements(
  verification_id uuid NOT NULL REFERENCES harniqo.verification_spend_holds(verification_id),
  settlement_id uuid PRIMARY KEY,
  previous_settlement_id uuid,
  settled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  evidence_sha256 text NOT NULL CHECK(evidence_sha256 COLLATE "C" ~ '^[a-f0-9]{64}$'),
  model numeric NOT NULL CHECK(model>=0 AND model<1e24 AND scale(model)<=12),
  environment numeric NOT NULL CHECK(environment>=0 AND environment<1e24 AND scale(environment)<=12),
  amount numeric GENERATED ALWAYS AS (model+environment) STORED,
  UNIQUE(verification_id,settlement_id),
  UNIQUE NULLS NOT DISTINCT (verification_id,previous_settlement_id),
  CHECK(previous_settlement_id IS DISTINCT FROM settlement_id),
  FOREIGN KEY(verification_id,previous_settlement_id) REFERENCES harniqo.verification_spend_statements(verification_id,settlement_id)
);
ALTER TABLE harniqo.verification_spend_holds ADD FOREIGN KEY(verification_id,settlement_id)
  REFERENCES harniqo.verification_spend_statements(verification_id,settlement_id);
ALTER TABLE harniqo.verification_spend_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.verification_spend_holds FORCE ROW LEVEL SECURITY;
ALTER TABLE harniqo.verification_spend_statements ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.verification_spend_statements FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.verification_spend_holds TO CURRENT_USER USING(true);
CREATE POLICY migration_owner ON harniqo.verification_spend_statements TO CURRENT_USER USING(true);
REVOKE ALL ON harniqo.verification_spend_holds,harniqo.verification_spend_statements
  FROM PUBLIC,harniqo_control,harniqo_worker,harniqo_runner_api;
CREATE TRIGGER immutable_verification_bill BEFORE UPDATE OR DELETE ON harniqo.verification_spend_statements
  FOR EACH ROW EXECUTE FUNCTION harniqo.preserve_spend_history();

-- Called after the Run hold, inside the same transaction. The account row
-- serializes admissions with both kinds of invoice correction.
CREATE FUNCTION harniqo.reserve_grading(rid uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE rule harniqo.project_spend_revisions; task jsonb; plan jsonb; eid uuid; cap numeric; units integer;
BEGIN
  SELECT v.* INTO rule FROM harniqo.run_spend_holds h JOIN harniqo.project_spend_revisions v USING(revision_id)
    WHERE h.run_id=rid;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT e.manifest,e.id,e.manifest->'tasks'->(t.task-1) INTO STRICT plan,eid,task
    FROM harniqo.trial_jobs j JOIN harniqo.trials t USING(experiment_id,ordinal)
    JOIN harniqo.experiment_manifests e ON e.id=t.experiment_id
    WHERE j.run_id=rid AND j.organization_id=rule.organization_id AND j.project_id=rule.project_id;
  IF rule.per_verification_hold IS NULL OR task->>'verifier' IS NULL OR
     (plan#>>'{budget,spend,revision_id}')::uuid IS DISTINCT FROM rule.revision_id OR
     (plan#>>'{budget,spend,per_verification_hold}')::numeric IS DISTINCT FROM rule.per_verification_hold THEN
    RAISE EXCEPTION 'missing_grading_terms' USING ERRCODE='HQ409';
  END IF;
  INSERT INTO harniqo.verification_spend_holds(run_id,judge,revision_id)
    SELECT rid,false,rule.revision_id WHERE task->>'verifier'<>'judge'
    UNION ALL SELECT rid,true,rule.revision_id WHERE task->>'verifier'='judge' OR task?'judge';
  GET DIAGNOSTICS units=ROW_COUNT;
  UPDATE harniqo.project_spend_accounts SET held=held+units*rule.per_verification_hold
    WHERE revision_id=rule.revision_id AND held+settled+units*rule.per_verification_hold<=rule.amount_limit;
  IF NOT FOUND THEN RAISE EXCEPTION 'project_spend_exhausted' USING ERRCODE='HQ402'; END IF;
  cap:=(plan#>>'{draft,max_spend}')::numeric;
  IF cap IS NOT NULL AND cap<(
    SELECT sum(cost) FROM (
      SELECT CASE h.state WHEN 'settled' THEN s.amount ELSE rule.per_run_hold END AS cost
        FROM harniqo.trial_jobs j JOIN harniqo.run_spend_holds h USING(run_id)
        LEFT JOIN harniqo.run_spend_statements s USING(settlement_id)
        WHERE j.experiment_id=eid AND h.state<>'released'
      UNION ALL
      SELECT CASE h.state WHEN 'settled' THEN s.amount ELSE rule.per_verification_hold END
        FROM harniqo.trial_jobs j JOIN harniqo.verification_spend_holds h USING(run_id)
        LEFT JOIN harniqo.verification_spend_statements s USING(settlement_id)
        WHERE j.experiment_id=eid AND h.state<>'released'
    ) costs
  ) THEN RAISE EXCEPTION 'experiment_spend_exhausted' USING ERRCODE='HQ402'; END IF;
END $$;

CREATE FUNCTION harniqo.track_grading_spend() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE rev uuid; units integer; unused boolean;
BEGIN
  IF TG_TABLE_NAME='trial_jobs' THEN
    IF NEW.run_id IS NOT NULL AND (TG_OP='INSERT' OR OLD.run_id IS NULL) THEN
      PERFORM harniqo.reserve_grading(NEW.run_id);
    END IF;
    RETURN NEW;
  ELSIF TG_TABLE_NAME='verification_attempts' THEN
    UPDATE harniqo.verification_spend_holds SET verification_id=NEW.id
      WHERE run_id=NEW.run_id AND judge=(NEW.kind='judge') AND state='reserved' AND verification_id IS NULL;
    IF NOT FOUND AND EXISTS(SELECT FROM harniqo.verification_spend_holds WHERE run_id=NEW.run_id) THEN
      RAISE EXCEPTION 'grading_hold_conflict';
    END IF;
    RETURN NEW;
  ELSIF TG_TABLE_NAME='harbor_exchanges' THEN
    -- A superseded native attempt is followed by another attempt on the same Run.
    IF NEW.disposition='superseded' OR NEW.receipt->>'state'='succeeded' THEN RETURN NEW; END IF;
    unused:=true;
    WITH released AS (
      UPDATE harniqo.verification_spend_holds SET state='released'
        WHERE run_id=NEW.run_id AND verification_id IS NULL AND state='reserved' RETURNING revision_id
    ) SELECT revision_id,count(*) INTO rev,units FROM released GROUP BY revision_id;
  ELSE
    unused:=NEW.stop_proof->>'method'='libvirt_absent_without_dispatch';
    units:=1;
    UPDATE harniqo.verification_spend_holds SET state=CASE WHEN unused THEN 'released' ELSE 'awaiting_bill' END
      WHERE verification_id=NEW.verification_attempt_id AND state='reserved' RETURNING revision_id INTO rev;
  END IF;
  IF rev IS NOT NULL THEN
    UPDATE harniqo.project_spend_accounts a SET
      held=held-CASE WHEN unused THEN v.per_verification_hold*units ELSE 0 END,
      awaiting_bills=awaiting_bills+CASE WHEN unused THEN 0 ELSE units END
    FROM harniqo.project_spend_revisions v WHERE v.revision_id=rev
      AND (a.organization_id,a.project_id)=(v.organization_id,v.project_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'missing_spend_account'; END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.reserve_grading(uuid),harniqo.track_grading_spend() FROM PUBLIC;
CREATE TRIGGER reserve_grading AFTER INSERT OR UPDATE OF run_id ON harniqo.trial_jobs
  FOR EACH ROW EXECUTE FUNCTION harniqo.track_grading_spend();
CREATE TRIGGER bind_grading AFTER INSERT ON harniqo.verification_attempts
  FOR EACH ROW EXECUTE FUNCTION harniqo.track_grading_spend();
CREATE TRIGGER release_unneeded_grading AFTER UPDATE OF disposition ON harniqo.harbor_exchanges
  FOR EACH ROW WHEN (OLD.disposition IS NULL AND NEW.disposition IS NOT NULL)
  EXECUTE FUNCTION harniqo.track_grading_spend();
CREATE TRIGGER finalize_grading_spend AFTER UPDATE OF finished_at ON harniqo.verification_leases
  FOR EACH ROW WHEN (OLD.finished_at IS NULL AND NEW.finished_at IS NOT NULL)
  EXECUTE FUNCTION harniqo.track_grading_spend();
-- Keep the execution-only aggregate intact. Bind the separate grading list
-- to exactly the authorized page without multiplying native attempts by grades.
ALTER FUNCTION harniqo.experiment_usage(uuid,uuid,integer) RENAME TO experiment_run_usage;
REVOKE ALL ON FUNCTION harniqo.experiment_run_usage(uuid,uuid,integer) FROM harniqo_control;
CREATE FUNCTION harniqo.experiment_usage(pid uuid,eid uuid,after_ordinal integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH plan AS MATERIALIZED (
  SELECT harniqo.experiment_run_usage(pid,eid,after_ordinal) AS base
), costs AS MATERIALIZED (
  SELECT j.ordinal,h.judge,h.verification_id,h.state,
    CASE WHEN h.state IN ('reserved','awaiting_bill') THEN v.per_verification_hold END AS held,
    h.settlement_id,s.model,s.environment,s.amount,prior.amount AS previous_amount
  FROM plan p JOIN harniqo.trial_jobs j ON j.experiment_id=(p.base->>'experiment_id')::uuid
    JOIN harniqo.verification_spend_holds h USING(run_id)
    JOIN harniqo.project_spend_revisions v USING(revision_id)
    LEFT JOIN harniqo.verification_spend_statements s ON s.settlement_id=h.settlement_id
    LEFT JOIN harniqo.verification_spend_statements prior ON prior.settlement_id=s.previous_settlement_id
  UNION ALL
  SELECT v.ordinal,v.kind='judge',v.id,'unpriced',NULL,NULL,NULL,NULL,NULL,NULL
    FROM plan p JOIN harniqo.verification_attempts v ON v.experiment_id=(p.base->>'experiment_id')::uuid
    WHERE NOT EXISTS(SELECT FROM harniqo.verification_spend_holds WHERE verification_id=v.id)
), totals AS (
  SELECT count(*) FILTER(WHERE state='reserved') AS reserved,
    count(*) FILTER(WHERE state='awaiting_bill') AS awaiting,
    count(*) FILTER(WHERE state='unpriced') AS unpriced,
    count(*) FILTER(WHERE state='released') AS released,
    count(amount) AS settled,count(previous_amount) AS corrected,
    sum(held) AS held,sum(amount) AS amount,sum(model) AS model,sum(environment) AS environment
  FROM costs
), page AS (
  SELECT coalesce(jsonb_agg(jsonb_build_object('ordinal',c.ordinal,'judge',c.judge,
    'verification_id',c.verification_id,'billing',c.state,'held',trim_scale(c.held)::text,
    'settlement_id',c.settlement_id,'amount',trim_scale(c.amount)::text,'previous_amount',trim_scale(c.previous_amount)::text,
    'model',trim_scale(c.model)::text,'environment',trim_scale(c.environment)::text,
    'input_tokens',s.judge_usage->'prompt_tokens','output_tokens',s.judge_usage->'completion_tokens')
    ORDER BY c.ordinal,c.judge),'[]') AS items
  FROM costs c LEFT JOIN harniqo.score_results s ON s.verification_attempt_id=c.verification_id
  WHERE c.ordinal>after_ordinal AND c.ordinal<=after_ordinal+30
)
SELECT jsonb_set(base,'{billing,over_limit}',coalesce(to_jsonb(
    coalesce(combined.held,0)+coalesce(combined.amount,0)>(e.manifest#>>'{draft,max_spend}')::numeric),'null'::jsonb))
  ||jsonb_build_object('grading',jsonb_build_object(
    'reserved',t.reserved,'awaiting_bill',t.awaiting,'unpriced',t.unpriced,'released',t.released,
    'settled',t.settled,'corrected',t.corrected,'held',trim_scale(t.held)::text,
    'amount',trim_scale(t.amount)::text,'model',trim_scale(t.model)::text,'environment',trim_scale(t.environment)::text,
    'combined_held',trim_scale(combined.held)::text,'combined_amount',trim_scale(combined.amount)::text,'items',page.items))
FROM plan p JOIN harniqo.experiment_manifests e ON e.id=(p.base->>'experiment_id')::uuid
CROSS JOIN totals t CROSS JOIN page
CROSS JOIN LATERAL (
  SELECT sum(h) AS held,sum(a) AS amount FROM
   (VALUES(t.held,t.amount),((base#>>'{billing,held}')::numeric,(base#>>'{billing,amount}')::numeric)) x(h,a)
) combined
$$;
REVOKE ALL ON FUNCTION harniqo.experiment_usage(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.experiment_usage(uuid,uuid,integer) TO harniqo_control;
