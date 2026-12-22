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
  SELECT state,price,amount,previous_settlement_id,false AS grading FROM runs
  UNION ALL
  SELECT state,price,amount,previous_settlement_id,true FROM grading
), totals AS (
  SELECT coalesce(sum(price) FILTER(WHERE state='reserved'),0) AS reserved,
    coalesce(sum(price) FILTER(WHERE state='awaiting_bill'),0) AS pending,
    count(*) FILTER(WHERE state='awaiting_bill') AS awaiting,
    coalesce(sum(amount),0) AS billed,coalesce(sum(amount) FILTER(WHERE grading),0) AS grading,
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
  awaiting_bills,unpriced_runs,unpriced_grades,trim_scale(reserved)::text AS reserved,trim_scale(pending)::text AS pending_hold,
  trim_scale(billed)::text AS billed,settled_count,corrected_count,
  trim_scale(model)::text AS model,trim_scale(environment)::text AS environment,
  trim_scale(grading)::text AS grading,trim_scale(retry)::text AS retry_included,
  trim_scale(held_delta)::text AS held_delta,trim_scale(settled_delta)::text AS settled_delta,count_delta,
  array_remove(ARRAY[
    CASE WHEN held_delta<>0 OR settled_delta<>0 OR count_delta<>0 THEN 'account_mismatch' END,
    CASE WHEN model+environment+grading<>billed OR unmatched<>0 THEN 'charge_mismatch' END,
    CASE WHEN unpriced_runs+unpriced_grades>0 THEN 'unpriced_activity' END,
    CASE WHEN available<0 THEN 'over_limit' END,
    CASE WHEN awaiting>0 THEN 'pending_bills' END
  ],NULL) AS alerts
FROM balances CROSS JOIN coverage
