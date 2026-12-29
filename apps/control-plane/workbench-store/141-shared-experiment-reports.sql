-- The retention wrappers (116) remain the only callable report and usage
-- functions. Reuse the team read grant (118) without changing the submitter
-- used to join runs, charges and verification records. No new table grants.
CREATE OR REPLACE FUNCTION harniqo.experiment_run_usage(pid uuid,eid uuid,after_ordinal integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH plan AS MATERIALIZED (
  SELECT e.id,e.organization_id,e.project_id,e.author_id,e.manifest->>'sha256' AS sha256,
    e.manifest#>>'{budget,spend,currency}' AS currency,(e.manifest#>>'{draft,max_spend}')::numeric AS cap
  FROM harniqo.experiment_manifests e JOIN harniqo.project_memberships m USING(organization_id,project_id)
  WHERE e.id=eid AND e.project_id=pid AND e.organization_id=current_setting('app.organization_id')::uuid
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
    AND (m.principal_id=e.author_id OR harniqo.shared_reader(e.organization_id,pid))
    AND after_ordinal BETWEEN 0 AND 4095
), jobs AS MATERIALIZED (
  -- Never join attempts when adding holds or invoices: even a retry has one Run hold.
  SELECT t.ordinal,r.id AS run_id,CASE WHEN r.id IS NULL THEN 'no_run' ELSE coalesce(h.state,'unpriced') END AS billing,
    CASE WHEN h.state IN ('reserved','awaiting_bill') THEN v.per_run_hold END AS held,
    s.settlement_id,s.amount,s.charges,prior.amount AS previous_amount
  FROM plan p JOIN harniqo.trials t ON t.experiment_id=p.id
  LEFT JOIN harniqo.trial_jobs j ON (j.experiment_id,j.ordinal,j.organization_id,j.project_id,j.principal_id)=
    (p.id,t.ordinal,p.organization_id,p.project_id,p.author_id)
  LEFT JOIN harniqo.runs r ON (r.id,r.organization_id,r.project_id,r.principal_id,r.session_id)=
    (j.run_id,p.organization_id,p.project_id,p.author_id,j.session_id)
  LEFT JOIN harniqo.run_spend_holds h ON h.run_id=r.id
  LEFT JOIN harniqo.project_spend_revisions v ON v.revision_id=h.revision_id
  LEFT JOIN harniqo.run_spend_statements s ON s.run_id=r.id AND s.settlement_id=h.settlement_id
  LEFT JOIN harniqo.run_spend_statements prior ON prior.run_id=r.id AND prior.settlement_id=s.previous_settlement_id
), attempts AS MATERIALIZED (
  SELECT j.ordinal,a.attempt_id,a.lease_generation,a.retry_of IS NOT NULL AS retry,
    u.input_tokens,u.output_tokens,u.total_tokens,x.duration_ms,
    (bill.entry->>'model')::numeric AS model,(bill.entry->>'environment')::numeric AS environment,
    CASE WHEN j.settlement_id IS NULL THEN rate.currency END AS estimate_currency,
    CASE WHEN j.settlement_id IS NULL THEN rate.price_version END AS price_version,
    CASE WHEN j.settlement_id IS NULL THEN est.model END AS estimated_model,
    CASE WHEN j.settlement_id IS NULL THEN est.environment END AS estimated_environment
  FROM jobs j JOIN harniqo.hermes_attempts a ON a.run_id=j.run_id
  LEFT JOIN harniqo.attempt_environment_usage x ON x.attempt_id=a.attempt_id
  LEFT JOIN harniqo.attempt_model_usage u ON u.run_id=j.run_id AND u.attempt_id=a.attempt_id AND u.precision='actual'
  LEFT JOIN harniqo.run_rate_snapshots rate ON rate.run_id=j.run_id
  LEFT JOIN LATERAL harniqo.comparison_estimates(rate,u,x.duration_ms) est ON true
  LEFT JOIN LATERAL jsonb_array_elements(j.charges) bill(entry) ON bill.entry->>'attempt_id'=a.attempt_id::text
), budget AS (
  SELECT count(*) AS planned,count(run_id) AS admitted,count(amount) AS settled,count(previous_amount) AS corrected,
    count(*) FILTER(WHERE billing='reserved') AS reserved,
    count(*) FILTER(WHERE billing='awaiting_bill') AS awaiting,
    count(*) FILTER(WHERE billing='released') AS released,
    count(*) FILTER(WHERE billing='unpriced') AS unpriced,
    sum(held) AS held,sum(amount) AS billed,
    sum(held) FILTER(WHERE billing='awaiting_bill') AS pending_hold
  FROM jobs
), usage AS (
  SELECT count(*) AS attempts,count(*) FILTER(WHERE retry) AS retries,
    sum(model) AS model,sum(environment) AS environment,
    sum(input_tokens) AS inputs,sum(output_tokens) AS outputs,sum(total_tokens) AS tokens,sum(duration_ms) AS duration,
    count(input_tokens) AS inputs_known,count(output_tokens) AS outputs_known,
    count(total_tokens) AS tokens_known,count(duration_ms) AS duration_known
  FROM attempts
), estimates AS (
  SELECT estimate_currency AS currency,sum(estimated_model) AS model,sum(estimated_environment) AS environment,
    count(estimated_model) AS models,count(estimated_environment) AS environments
  FROM attempts WHERE estimated_model IS NOT NULL OR estimated_environment IS NOT NULL GROUP BY estimate_currency
), page AS (
  SELECT * FROM jobs WHERE ordinal>after_ordinal ORDER BY ordinal LIMIT 30
), details AS (
  SELECT a.ordinal,jsonb_agg(jsonb_build_object('attempt_id',a.attempt_id,'retry',a.retry,
    'input_tokens',a.input_tokens,'output_tokens',a.output_tokens,'total_tokens',a.total_tokens,'environment_ms',a.duration_ms,
    'model',trim_scale(a.model)::text,'environment',trim_scale(a.environment)::text,
    'estimate',CASE WHEN a.estimated_model IS NOT NULL OR a.estimated_environment IS NOT NULL THEN
      jsonb_build_object('currency',a.estimate_currency,'price_version',a.price_version,
        'model',trim_scale(a.estimated_model)::text,'environment',trim_scale(a.estimated_environment)::text) END)
    ORDER BY a.lease_generation) AS items
  FROM attempts a JOIN page USING(ordinal) GROUP BY a.ordinal
)
SELECT jsonb_build_object('experiment_id',p.id,'sha256',p.sha256,
  'as_of',to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'planned',b.planned,'admitted',b.admitted,'currency',p.currency,
  'billing',jsonb_build_object('reserved',b.reserved,'awaiting_bill',b.awaiting,'released',b.released,
    'settled',b.settled,'corrected',b.corrected,'unpriced',b.unpriced,
    'held',trim_scale(b.held)::text,'pending_hold',trim_scale(b.pending_hold)::text,
    'amount',trim_scale(b.billed)::text,'model',trim_scale(u.model)::text,'environment',trim_scale(u.environment)::text,
    'over_limit',CASE WHEN p.cap IS NOT NULL THEN coalesce(b.billed,0)+coalesce(b.held,0)>p.cap END),
  'usage',jsonb_build_object('attempts',u.attempts,'retries',u.retries,
    'input_tokens',u.inputs::text,'output_tokens',u.outputs::text,'total_tokens',u.tokens::text,'environment_ms',u.duration::text,
    'inputs_known',u.inputs_known,'outputs_known',u.outputs_known,'tokens_known',u.tokens_known,'duration_known',u.duration_known),
  'estimates',coalesce((SELECT jsonb_agg(jsonb_build_object('currency',currency,'model',trim_scale(model)::text,
    'environment',trim_scale(environment)::text,'models',models,'environments',environments) ORDER BY currency) FROM estimates),'[]'),
  'items',coalesce((SELECT jsonb_agg(jsonb_build_object('ordinal',j.ordinal,'run_id',j.run_id,'billing',j.billing,
    'held',trim_scale(j.held)::text,'amount',trim_scale(j.amount)::text,'settlement_id',j.settlement_id,
    'previous_amount',trim_scale(j.previous_amount)::text,'attempts',coalesce(d.items,'[]')) ORDER BY j.ordinal)
    FROM page j LEFT JOIN details d USING(ordinal)),'[]'))
FROM plan p CROSS JOIN budget b CROSS JOIN usage u
$$;

CREATE OR REPLACE FUNCTION harniqo.retained_report_facts(pid uuid,eid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH plan AS MATERIALIZED (
  SELECT e.id,e.manifest,e.author_id,e.organization_id
  FROM harniqo.experiment_manifests e JOIN harniqo.project_memberships m USING(organization_id,project_id)
  WHERE (e.organization_id,e.project_id,e.id)=(current_setting('app.organization_id')::uuid,pid,eid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
    AND (m.principal_id=e.author_id OR harniqo.shared_reader(e.organization_id,pid))
), jobs AS MATERIALIZED (
  SELECT t.ordinal,t.trial_id,t.candidate,t.task,t.repetition,j.queued_at,j.admission_closed_at,
    e.manifest->'tasks'->(t.task-1) AS pin,
    CASE WHEN e.manifest#>'{draft,injections,runner_after_start}' @> jsonb_build_array(t.ordinal) THEN 'reconciling'
         WHEN e.manifest#>'{draft,injections,run_cancel}' @> jsonb_build_array(t.ordinal) AND r.state='cancelled' THEN 'running'
    END AS transition,
    r.id AS run_id,r.started_at,r.ended_at,
    coalesce(r.ended_at,statement_timestamp()) AS until_at,
    a.attempt_id,x.allocated_at,coalesce(r.events_pruned_through>0,false) AS pruned
  FROM plan e JOIN harniqo.trials t ON t.experiment_id=e.id
    LEFT JOIN harniqo.trial_jobs j ON (j.experiment_id,j.ordinal,j.principal_id)=(t.experiment_id,t.ordinal,e.author_id)
    LEFT JOIN harniqo.runs r ON (r.id,r.organization_id,r.project_id,r.principal_id)=(j.run_id,e.organization_id,pid,e.author_id)
    LEFT JOIN harniqo.hermes_attempts a ON a.run_id=r.id AND a.retry_of IS NULL
    LEFT JOIN harniqo.attempt_environment_usage x ON x.attempt_id=a.attempt_id
), interactions AS (
  SELECT a.run_id,a.created_at,coalesce(a.decided_at,a.expires_at) AS until_at,
    (a.decided_at IS NOT NULL)::integer AS decisions,0 AS answers
  FROM jobs j JOIN harniqo.output_approvals a ON a.run_id=j.run_id
  UNION ALL
  SELECT q.run_id,q.created_at,coalesce(q.answered_at,q.expires_at),0,(q.answered_at IS NOT NULL)::integer
  FROM jobs j JOIN harniqo.input_requests q ON q.run_id=j.run_id
), waits AS (
  SELECT j.run_id,sum(i.decisions) AS decisions,sum(i.answers) AS answers,
    range_agg(tstzrange(greatest(i.created_at,j.started_at),least(i.until_at,j.until_at),'[)'))
      FILTER(WHERE j.started_at IS NOT NULL AND greatest(i.created_at,j.started_at)<least(i.until_at,j.until_at)) AS spans
  FROM jobs j JOIN interactions i ON i.run_id=j.run_id GROUP BY j.run_id
), grading AS (
  SELECT v.trial_id,min(v.requested_at) AS requested_at,
    CASE WHEN count(l.finished_at)=count(*) THEN max(l.finished_at) ELSE statement_timestamp() END AS until_at
  FROM plan e JOIN harniqo.verification_attempts v ON v.experiment_id=e.id
    LEFT JOIN harniqo.verification_leases l ON l.verification_attempt_id=v.id
  GROUP BY v.trial_id
)
SELECT jsonb_agg(jsonb_build_object(
  'ordinal',j.ordinal,'trial_id',j.trial_id,'candidate',j.candidate,'task',j.task,'repetition',j.repetition,
  'first_attempt_id',j.attempt_id,'pruned',j.pruned,
  -- The submitter owns the Run. Derive the marked event here so a reader
  -- sees the same reliability result without access to the raw job tables.
  'transition_seq',CASE WHEN j.transition IS NOT NULL THEN (
    SELECT min(ev.seq) FROM harniqo.run_events ev
    WHERE ev.run_id=r.id AND ev.seq>r.events_pruned_through
      AND ev.platform->>'type'='run.status_changed' AND ev.platform#>>'{payload,state}'=j.transition
      AND (j.transition='running' OR (ev.persisted_at>=r.started_at AND
        ev.platform#>>'{payload,previous_state}' IN ('running','waiting_input','waiting_approval','stopping')))
  ) END,
  'wait_ms',harniqo.elapsed_ms(j.queued_at,coalesce(j.allocated_at,j.admission_closed_at,j.until_at)),
  'startup_ms',harniqo.elapsed_ms(j.allocated_at,coalesce(j.started_at,j.until_at)),
  'execution_ms',CASE WHEN j.until_at>=j.started_at THEN greatest(0,harniqo.elapsed_ms(j.started_at,j.until_at)-human.ms) END,
  'human_ms',CASE WHEN j.started_at IS NOT NULL THEN human.ms END,
  'grading_ms',harniqo.elapsed_ms(g.requested_at,g.until_at),
  'decisions',coalesce(w.decisions,0),'answers',coalesce(w.answers,0),
  'requires_file',j.pin->>'verifier' IN ('artifact_sha256','file','code'),
  'archive_id',va.verification_attempt_id,'artifact_id',v.artifact_id,'digest',v.artifact_sha256,
  'output_intact',CASE WHEN v.id IS NOT NULL THEN
    encode(sha256(convert_to(coalesce(r.output_text,''),'UTF8')),'hex')=v.output_sha256 END
) ORDER BY j.ordinal)
FROM jobs j LEFT JOIN waits w ON w.run_id=j.run_id
  LEFT JOIN grading g ON g.trial_id=j.trial_id
  LEFT JOIN harniqo.runs r ON r.id=j.run_id
  LEFT JOIN harniqo.harbor_exchanges h ON h.run_id=j.run_id AND h.disposition='confirmed' AND h.receipt->>'state'='succeeded'
  LEFT JOIN harniqo.verification_attempts v ON v.trial_id=j.trial_id AND v.agent_attempt_id=h.attempt_id
    AND v.verifier_revision_id::text=j.pin->>'version_id'
  LEFT JOIN harniqo.verification_archives va ON va.verification_attempt_id=v.id
  CROSS JOIN LATERAL (SELECT coalesce(sum(harniqo.elapsed_ms(lower(s),upper(s))),0) AS ms FROM unnest(w.spans) s) human
$$;
