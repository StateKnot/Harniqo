-- A platform operator can group multiple endpoint references behind one
-- upstream account. The original Run reservation is the only slot lifetime.
CREATE TABLE harniqo.provider_pools(
  id uuid PRIMARY KEY, revision integer NOT NULL CHECK(revision>0),
  concurrent_limit integer NOT NULL CHECK(concurrent_limit>0),
  interactive_reserve integer NOT NULL CHECK(interactive_reserve>=0 AND interactive_reserve<concurrent_limit)
);
CREATE TABLE harniqo.provider_endpoints(
  endpoint_ref uuid PRIMARY KEY, pool_id uuid NOT NULL REFERENCES harniqo.provider_pools
);
CREATE INDEX provider_members ON harniqo.provider_endpoints(pool_id);
REVOKE ALL ON harniqo.provider_pools,harniqo.provider_endpoints FROM PUBLIC;

-- Resolve from server-owned immutable revisions, or a pinned pre-bound
-- service. Never use a client-supplied provider label or a mutable draft.
CREATE VIEW harniqo.run_provider AS
  SELECT r.id AS run_id, w.experiment_id IS NOT NULL AS trial,
    coalesce(d.snapshot->>'endpoint_ref',p.profile->>'endpoint_ref')::uuid AS endpoint_ref
  FROM harniqo.runs r
  LEFT JOIN harniqo.deployment_configuration_revisions d USING(organization_id,project_id,deployment_revision_id,configuration_revision_id)
  LEFT JOIN harniqo.comparison_workspaces w USING(session_id)
  LEFT JOIN harniqo.session_branches b ON b.session_id=r.session_id
  LEFT JOIN harniqo.comparison_profiles p ON p.session_id=coalesce(w.root_id,b.target_session_id,r.session_id)
    AND p.configuration_revision_id=r.configuration_revision_id;

CREATE VIEW harniqo.provider_capacity AS
  SELECT p.id, p.concurrent_limit-count(a.run_id) AS free,
    p.concurrent_limit-p.interactive_reserve-count(a.run_id) FILTER(WHERE a.trial) AS trial_free
  FROM harniqo.provider_pools p LEFT JOIN (
    SELECT e.pool_id,r.run_id,r.trial FROM harniqo.workbench_budget_reservations s
      JOIN harniqo.run_provider r USING(run_id) JOIN harniqo.provider_endpoints e USING(endpoint_ref)
      WHERE s.finalized_at IS NULL
  ) a ON a.pool_id=p.id
  GROUP BY p.id;
REVOKE ALL ON harniqo.run_provider,harniqo.provider_capacity FROM PUBLIC;

-- Admission already holds the organization and project budget locks.
-- Serialize the remaining cross-tenant check for this pool, including
-- comparisons and interactive Runs. A missed preflight race rolls back
-- the whole admission, including the job and any workspace allocation.
CREATE FUNCTION harniqo.reserve_provider() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE pool uuid; batch boolean;
BEGIN
  LOCK TABLE harniqo.provider_endpoints IN ROW SHARE MODE;
  IF NOT EXISTS(SELECT FROM harniqo.provider_endpoints) THEN RETURN NEW; END IF;
  SELECT p.id,r.trial INTO pool,batch FROM harniqo.run_provider r
    JOIN harniqo.provider_endpoints e USING(endpoint_ref) JOIN harniqo.provider_pools p ON p.id=e.pool_id
    WHERE r.run_id=NEW.run_id FOR UPDATE OF p;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'provider admission requires read committed';
  END IF;
  IF NOT EXISTS(SELECT FROM harniqo.provider_capacity c WHERE c.id=pool AND c.free>0 AND (NOT batch OR c.trial_free>0))
    THEN RAISE EXCEPTION USING ERRCODE='HQ429',MESSAGE='PROVIDER_CONCURRENCY'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION harniqo.reserve_provider() FROM PUBLIC;
CREATE TRIGGER reserve_provider BEFORE INSERT ON harniqo.workbench_budget_reservations
  FOR EACH ROW EXECUTE FUNCTION harniqo.reserve_provider();

-- One availability decision per candidate, never one provider query per
-- repetition. Only a wait code may reach a project reader.
CREATE FUNCTION harniqo.trial_capacity(eid uuid) RETURNS TABLE(candidate integer,waiting text)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT c.n::integer,CASE
    WHEN used.org_count>=o.concurrent_limit THEN 'ORGANIZATION_CONCURRENCY'
    WHEN used.project_count>=p.concurrent_limit THEN 'PROJECT_CONCURRENCY'
    WHEN cap.free<=0 THEN 'PROVIDER_CONCURRENCY'
    WHEN cap.trial_free<=0 THEN 'PROVIDER_INTERACTIVE_RESERVE' END
  FROM harniqo.experiment_manifests e
    JOIN harniqo.workbench_organization_budgets o USING(organization_id)
    JOIN harniqo.workbench_project_budgets p USING(organization_id,project_id)
    CROSS JOIN LATERAL (
      SELECT count(*) AS org_count,count(*) FILTER(WHERE r.project_id=e.project_id) AS project_count
      FROM harniqo.workbench_budget_reservations r
      WHERE r.organization_id=e.organization_id AND r.finalized_at IS NULL
    ) used
    CROSS JOIN LATERAL jsonb_array_elements(e.manifest->'candidates') WITH ORDINALITY c(pin,n)
    LEFT JOIN harniqo.provider_endpoints f ON f.endpoint_ref=(c.pin#>>'{pin,endpoint_ref}')::uuid
    LEFT JOIN harniqo.provider_capacity cap ON cap.id=f.pool_id
  WHERE e.id=eid
$$;
REVOKE ALL ON FUNCTION harniqo.trial_capacity(uuid) FROM PUBLIC;

-- Last allocated turn persists across replicas, pauses, completed plans and
-- restarts. Opening extra experiments cannot move a project ahead of its peers.
CREATE INDEX trial_org_turn ON harniqo.trial_jobs(organization_id,claimed_at DESC) WHERE claimed_at IS NOT NULL;
CREATE INDEX trial_project_turn ON harniqo.trial_jobs(organization_id,project_id,claimed_at DESC) WHERE claimed_at IS NOT NULL;
CREATE INDEX trial_experiment_turn ON harniqo.trial_jobs(experiment_id,claimed_at DESC) WHERE claimed_at IS NOT NULL;
CREATE INDEX trial_occupied ON harniqo.trial_jobs(experiment_id) WHERE issue IS NULL AND (session_id IS NOT NULL OR claim IS NOT NULL);

CREATE FUNCTION harniqo.trial_full(eid uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT (SELECT count(*) FROM harniqo.trial_jobs j LEFT JOIN harniqo.runs r ON r.id=j.run_id
    WHERE j.experiment_id=e.id AND j.issue IS NULL AND (j.session_id IS NOT NULL OR j.claim IS NOT NULL)
      AND r.ended_at IS NULL)>=(e.manifest#>>'{draft,concurrency}')::int
  FROM harniqo.experiment_manifests e WHERE e.id=eid
$$;
REVOKE ALL ON FUNCTION harniqo.trial_full(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION harniqo.next_trial() RETURNS harniqo.trial_jobs
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE job harniqo.trial_jobs;
BEGIN
  IF NOT EXISTS(SELECT FROM harniqo.trial_jobs WHERE run_id IS NULL AND issue IS NULL AND ready_at<=statement_timestamp())
    THEN RETURN NULL; END IF;
  WITH due AS MATERIALIZED (
    SELECT DISTINCT experiment_id FROM harniqo.trial_jobs WHERE run_id IS NULL AND issue IS NULL AND ready_at<=statement_timestamp()
  ), turns AS MATERIALIZED (
    SELECT e.id,harniqo.trial_full(e.id) AS full,
      (SELECT max(claimed_at) FROM harniqo.trial_jobs WHERE organization_id=e.organization_id AND claimed_at IS NOT NULL) AS org_turn,
      (SELECT max(claimed_at) FROM harniqo.trial_jobs WHERE organization_id=e.organization_id AND project_id=e.project_id
        AND claimed_at IS NOT NULL) AS project_turn,
      (SELECT max(claimed_at) FROM harniqo.trial_jobs WHERE experiment_id=e.id AND claimed_at IS NOT NULL) AS experiment_turn
    FROM due JOIN harniqo.experiment_manifests e ON e.id=due.experiment_id
    WHERE (SELECT body->>'action' FROM harniqo.experiment_commands WHERE experiment_id=e.id ORDER BY revision DESC LIMIT 1)
      IN ('start','resume')
  ), ready AS MATERIALIZED (
    SELECT x.*,c.candidate FROM turns x CROSS JOIN LATERAL harniqo.trial_capacity(x.id) c WHERE c.waiting IS NULL
  )
  SELECT j.* INTO job FROM ready q JOIN harniqo.trials t ON t.experiment_id=q.id AND t.candidate=q.candidate
    JOIN harniqo.trial_jobs j ON j.experiment_id=t.experiment_id AND j.ordinal=t.ordinal
    WHERE j.run_id IS NULL AND j.issue IS NULL AND j.ready_at<=statement_timestamp()
      AND (j.session_id IS NOT NULL OR j.claim IS NOT NULL OR NOT q.full)
    ORDER BY q.org_turn NULLS FIRST,q.project_turn NULLS FIRST,q.experiment_turn NULLS FIRST,
      j.ready_at,j.experiment_id,j.ordinal LIMIT 1 FOR UPDATE OF j SKIP LOCKED;
  IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(job.experiment_id::text,86)) THEN RETURN NULL; END IF;
  IF (SELECT body->>'action' FROM harniqo.experiment_commands WHERE experiment_id=job.experiment_id
      ORDER BY revision DESC LIMIT 1) NOT IN ('start','resume')
      OR (job.session_id IS NULL AND job.claim IS NULL AND harniqo.trial_full(job.experiment_id))
    THEN RETURN NULL; END IF;
  UPDATE harniqo.trial_jobs SET claim=gen_random_uuid(),claimed_at=clock_timestamp(),waiting=NULL,
    preparing_since=coalesce(preparing_since,clock_timestamp()),ready_at=clock_timestamp()+interval '90 seconds'
    WHERE experiment_id=job.experiment_id AND ordinal=job.ordinal RETURNING * INTO job;
  RETURN job;
END $$;

CREATE OR REPLACE FUNCTION harniqo.experiment_execution(pid uuid,eid uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('experiment_id',e.id,'sha256',e.manifest->>'sha256',
    'can_control',m.can_submit AND e.author_id=m.principal_id,'revision',coalesce(c.revision,0),
    'state',CASE WHEN c.revision IS NULL THEN 'planned'
      WHEN c.action='cancel' THEN CASE WHEN q.active THEN 'cancelling' ELSE 'cancelled' END
      WHEN NOT q.active THEN 'finished' WHEN c.action='pause' THEN 'paused' ELSE 'running' END,
    'items',q.items)
  FROM harniqo.experiment_manifests e JOIN harniqo.project_memberships m USING(organization_id,project_id)
    LEFT JOIN LATERAL (SELECT revision,body->>'action' AS action FROM harniqo.experiment_commands
      WHERE experiment_id=e.id ORDER BY revision DESC LIMIT 1) c ON true
    CROSS JOIN LATERAL (
      WITH capacity AS MATERIALIZED (SELECT * FROM harniqo.trial_capacity(e.id)),
        occupied AS MATERIALIZED (SELECT harniqo.trial_full(e.id) AS full)
      SELECT bool_or(j.ordinal IS NOT NULL AND j.issue IS NULL AND r.ended_at IS NULL) AS active,
        jsonb_agg(jsonb_build_object('ordinal',t.ordinal,'session_id',j.session_id,'run_id',j.run_id,
          'attempt_id',r.active_attempt_id,'state',coalesce(r.state,CASE
            WHEN cardinality(t.issues)>0 THEN 'incompatible' WHEN j.issue='CANCELLED' THEN 'cancelled'
            WHEN j.issue IS NOT NULL THEN 'failed' WHEN j.session_id IS NOT NULL OR j.claim IS NOT NULL THEN 'preparing' ELSE 'pending' END),
          'issue',coalesce(t.issues[1],nullif(j.issue,'CANCELLED'),
            CASE WHEN j.issue IS NULL AND j.run_id IS NULL AND j.ordinal IS NOT NULL THEN
              CASE WHEN c.action='pause' THEN 'PAUSED'
                WHEN j.session_id IS NULL AND j.claim IS NULL AND occupied.full THEN 'EXPERIMENT_CONCURRENCY'
                ELSE coalesce(capacity.waiting,j.waiting) END END)) ORDER BY t.ordinal) AS items
      FROM harniqo.trials t LEFT JOIN harniqo.trial_jobs j USING(experiment_id,ordinal)
      CROSS JOIN occupied LEFT JOIN capacity ON capacity.candidate=t.candidate
      LEFT JOIN harniqo.runs r ON r.id=j.run_id WHERE t.experiment_id=e.id
    ) q
  WHERE (e.organization_id,e.project_id,e.id)=(current_setting('app.organization_id')::uuid,pid,eid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
$$;
