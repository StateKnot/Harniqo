-- An experiment advisory lock serializes commands and admission. No Trial is ever
-- replaced. Once a Run exists it alone owns execution and stop recovery.
CREATE TABLE harniqo.experiment_commands(
  organization_id uuid NOT NULL,project_id uuid NOT NULL,principal_id uuid NOT NULL,
  experiment_id uuid NOT NULL,request_key text NOT NULL,body jsonb NOT NULL,
  revision integer NOT NULL CHECK(revision>0),
  PRIMARY KEY(organization_id,project_id,principal_id,request_key), UNIQUE(experiment_id,revision),
  FOREIGN KEY(organization_id,project_id,experiment_id) REFERENCES harniqo.experiment_manifests(organization_id,project_id,id)
);
CREATE TABLE harniqo.trial_jobs(
  organization_id uuid NOT NULL,project_id uuid NOT NULL,principal_id uuid NOT NULL,
  experiment_id uuid NOT NULL,ordinal integer NOT NULL,
  session_id uuid UNIQUE REFERENCES harniqo.run_targets(session_id),
  snapshot_id uuid,run_id uuid UNIQUE REFERENCES harniqo.runs(id),
  issue text,waiting text,ready_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  claimed_at timestamptz,claim uuid,preparing_since timestamptz,
  PRIMARY KEY(experiment_id,ordinal),
  FOREIGN KEY(experiment_id,ordinal) REFERENCES harniqo.trials,
  FOREIGN KEY(organization_id,project_id,experiment_id) REFERENCES harniqo.experiment_manifests(organization_id,project_id,id),
  FOREIGN KEY(organization_id,project_id,principal_id,snapshot_id) REFERENCES harniqo.input_snapshots,
  CHECK(run_id IS NULL OR (session_id IS NOT NULL AND issue IS NULL AND snapshot_id IS NOT NULL))
);
CREATE INDEX trial_due ON harniqo.trial_jobs(ready_at,experiment_id,ordinal) WHERE run_id IS NULL AND issue IS NULL;
ALTER TABLE harniqo.experiment_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.experiment_commands FORCE ROW LEVEL SECURITY;
ALTER TABLE harniqo.trial_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE harniqo.trial_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY migration_owner ON harniqo.experiment_commands TO CURRENT_USER USING(true);
CREATE POLICY migration_owner ON harniqo.trial_jobs TO CURRENT_USER USING(true);
CREATE POLICY author ON harniqo.experiment_commands TO harniqo_control USING(
  organization_id=current_setting('app.organization_id')::uuid AND principal_id=current_setting('app.principal_id')::uuid
  AND EXISTS(SELECT FROM harniqo.experiment_manifests e WHERE e.id=experiment_id AND e.author_id=principal_id));
CREATE POLICY author ON harniqo.trial_jobs TO harniqo_control USING(
  organization_id=current_setting('app.organization_id')::uuid AND principal_id=current_setting('app.principal_id')::uuid);
GRANT SELECT,INSERT ON harniqo.experiment_commands,harniqo.trial_jobs TO harniqo_control;
GRANT UPDATE(session_id,snapshot_id,run_id,issue,waiting,ready_at,claim,preparing_since) ON harniqo.trial_jobs TO harniqo_control;

CREATE FUNCTION harniqo.experiment_execution(pid uuid,eid uuid) RETURNS jsonb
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
      SELECT bool_or(j.ordinal IS NOT NULL AND j.issue IS NULL AND r.ended_at IS NULL) AS active,
        jsonb_agg(jsonb_build_object('ordinal',t.ordinal,'session_id',j.session_id,'run_id',j.run_id,
          'attempt_id',r.active_attempt_id,'state',coalesce(r.state,CASE
            WHEN cardinality(t.issues)>0 THEN 'incompatible' WHEN j.issue='CANCELLED' THEN 'cancelled'
            WHEN j.issue IS NOT NULL THEN 'failed' WHEN j.preparing_since IS NOT NULL THEN 'preparing' ELSE 'pending' END),
          'issue',coalesce(t.issues[1],nullif(j.issue,'CANCELLED'),j.waiting)) ORDER BY t.ordinal) AS items
      FROM harniqo.trials t LEFT JOIN harniqo.trial_jobs j USING(experiment_id,ordinal)
      LEFT JOIN harniqo.runs r ON r.id=j.run_id WHERE t.experiment_id=e.id
    ) q
  WHERE (e.organization_id,e.project_id,e.id)=(current_setting('app.organization_id')::uuid,pid,eid)
    AND m.principal_id=current_setting('app.principal_id')::uuid AND m.can_read
$$;

-- One short claim per input preparation. Rows with an unconfirmed Run
-- retain their slot. Rotate experiments by the last claim, then ordinal.
CREATE FUNCTION harniqo.next_trial() RETURNS harniqo.trial_jobs
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE job harniqo.trial_jobs;
BEGIN
  -- Start at the partial due index. Completed manifests must not cause
  -- repeated scans of historical executions on an idle system.
  WITH due AS MATERIALIZED (
    SELECT DISTINCT experiment_id FROM harniqo.trial_jobs
    WHERE run_id IS NULL AND issue IS NULL AND ready_at<=statement_timestamp()
  )
  SELECT j.* INTO job FROM due JOIN harniqo.experiment_manifests e ON e.id=due.experiment_id
    CROSS JOIN LATERAL (SELECT body->>'action' AS action FROM harniqo.experiment_commands cmd
      WHERE cmd.experiment_id=e.id ORDER BY revision DESC LIMIT 1) c
    CROSS JOIN LATERAL (SELECT max(o.claimed_at) AS last_turn,
      count(*) FILTER(WHERE o.issue IS NULL AND (o.session_id IS NOT NULL OR o.claim IS NOT NULL) AND r.ended_at IS NULL) AS occupied
      FROM harniqo.trial_jobs o LEFT JOIN harniqo.runs r ON r.id=o.run_id WHERE o.experiment_id=e.id) q
    JOIN harniqo.trial_jobs j ON j.experiment_id=e.id
    WHERE c.action IN ('start','resume') AND j.run_id IS NULL AND j.issue IS NULL AND j.ready_at<=statement_timestamp()
      AND (j.session_id IS NOT NULL OR j.claim IS NOT NULL OR q.occupied<(e.manifest#>>'{draft,concurrency}')::int)
    ORDER BY q.last_turn NULLS FIRST,j.ready_at,j.experiment_id,j.ordinal LIMIT 1 FOR UPDATE OF j SKIP LOCKED;
  IF NOT FOUND OR NOT pg_try_advisory_xact_lock(hashtextextended(job.experiment_id::text,86)) THEN RETURN NULL; END IF;
  -- Recheck from a fresh snapshot after the lock. Concurrent workers may
  -- have claimed another row since the initial ordering query.
  IF (SELECT body->>'action' FROM harniqo.experiment_commands WHERE experiment_id=job.experiment_id
      ORDER BY revision DESC LIMIT 1) NOT IN ('start','resume') OR (job.session_id IS NULL AND job.claim IS NULL AND
      (SELECT count(*) FROM harniqo.trial_jobs o LEFT JOIN harniqo.runs r ON r.id=o.run_id
        WHERE o.experiment_id=job.experiment_id AND o.issue IS NULL AND (o.session_id IS NOT NULL OR o.claim IS NOT NULL) AND r.ended_at IS NULL)
      >= (SELECT (manifest#>>'{draft,concurrency}')::int FROM harniqo.experiment_manifests WHERE id=job.experiment_id))
    THEN RETURN NULL; END IF;
  UPDATE harniqo.trial_jobs SET claim=gen_random_uuid(),claimed_at=clock_timestamp(),
    preparing_since=coalesce(preparing_since,clock_timestamp()),ready_at=clock_timestamp()+interval '90 seconds'
    WHERE experiment_id=job.experiment_id AND ordinal=job.ordinal RETURNING * INTO job;
  RETURN job;
END $$;

-- Only the selected task input crosses the worker boundary. Verifier
-- answers and success conditions stay in the dataset store.
CREATE FUNCTION harniqo.trial_input(eid uuid,n integer,token uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object('prompt',x.task->'prompt','files',x.task->'files')
  FROM harniqo.trial_jobs j JOIN harniqo.trials t USING(organization_id,project_id,experiment_id,ordinal)
    JOIN harniqo.experiment_manifests e ON e.id=j.experiment_id AND e.author_id=j.principal_id
    JOIN harniqo.dataset_material d ON d.id=e.dataset_id AND d.organization_id=e.organization_id AND d.project_id=e.project_id
    JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(j.organization_id,j.project_id,j.principal_id)
    CROSS JOIN LATERAL (SELECT d.document->'tasks'->(t.task-1) AS task) x
  WHERE j.organization_id=current_setting('app.organization_id')::uuid AND j.principal_id=current_setting('app.principal_id')::uuid
    AND j.experiment_id=eid AND j.ordinal=n AND j.claim=token AND j.issue IS NULL AND j.run_id IS NULL
    AND m.can_read AND m.can_submit AND cardinality(t.issues)=0
$$;

-- Both paths consume the same isolated single-use pool. The private
-- allocator is only called by checked SECURITY DEFINER wrappers.
ALTER TABLE harniqo.comparison_workspaces ADD COLUMN experiment_id uuid, ADD COLUMN trial_ordinal integer,
  ADD FOREIGN KEY(experiment_id,trial_ordinal) REFERENCES harniqo.trials MATCH FULL,
  ADD UNIQUE(experiment_id,trial_ordinal), ADD CHECK(experiment_id IS NULL OR comparison_id IS NULL);
DROP INDEX harniqo.free_comparison_workspace;
CREATE INDEX free_comparison_workspace ON harniqo.comparison_workspaces(root_id,release_id)
  WHERE comparison_id IS NULL AND experiment_id IS NULL;
CREATE FUNCTION harniqo.allocate_execution_workspace(pid uuid,cid uuid,root uuid,epoch uuid,eid uuid,n integer,candidate jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; actor uuid:=current_setting('app.principal_id')::uuid;
  t harniqo.run_targets; p harniqo.deployment_preparations; current_source jsonb;
  sid uuid; release uuid;
BEGIN
  current_source:=harniqo.comparison_source(pid,root,epoch);
  IF current_source->'candidate' IS DISTINCT FROM candidate THEN RETURN '{"error":"REVISION_CONFLICT"}'; END IF;
  release:=(candidate->>'release_id')::uuid;
  SELECT * INTO STRICT t FROM harniqo.run_targets WHERE session_id=root;
  IF harniqo.handoff_mode(root,epoch)='managed' THEN
    sid:=gen_random_uuid();
    INSERT INTO harniqo.deployment_preparations(organization_id,project_id,deployment_id,deployment_revision_id,
      principal_id,requested_by,execution_target_id,platform_epoch,source_session_id,session_id,is_branch)
      VALUES(org,pid,t.deployment_id,t.deployment_revision_id,actor,actor,t.execution_target_id,epoch,sid,sid,true)
      RETURNING * INTO p;
    INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,deployment_name,
      deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,is_branch)
      VALUES(org,pid,actor,sid,p.workspace_id,t.deployment_id,t.deployment_name,t.deployment_revision_id,
        t.configuration_revision_id,p.input_snapshot_id,t.budget_policy_id,t.execution_target_id,true);
    INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,workspace_id,execution_target_id,
      deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,expected_configuration_sha256,enabled)
      VALUES(org,pid,actor,p.workspace_id,t.execution_target_id,t.deployment_revision_id,p.runtime_instance_id,
        (candidate->>'harness_release_id')::uuid,epoch,1,true,candidate->>'configuration_sha256');
    INSERT INTO harniqo.comparison_workspaces VALUES(sid,root,p.workspace_id,release,cid,eid,n);
  ELSE
    SELECT w.session_id INTO sid FROM harniqo.comparison_workspaces w
      JOIN harniqo.run_targets r USING(session_id,workspace_id)
      JOIN harniqo.legacy_runtime_links l USING(session_id,release_id,deployment_revision_id)
      JOIN harniqo.hermes_execution_bindings b USING(organization_id,project_id,principal_id,execution_target_id,deployment_revision_id,workspace_id)
      WHERE w.root_id=root AND w.release_id=release AND w.comparison_id IS NULL AND w.experiment_id IS NULL AND r.enabled AND b.enabled
        AND b.platform_epoch=epoch AND b.ready_until>statement_timestamp()
        AND NOT EXISTS(SELECT FROM harniqo.runs q WHERE q.session_id=w.session_id)
      ORDER BY w.session_id LIMIT 1 FOR UPDATE OF w SKIP LOCKED;
    IF NOT FOUND THEN RETURN '{"error":"ISOLATED_WORKSPACE_UNAVAILABLE"}'; END IF;
    UPDATE harniqo.comparison_workspaces SET comparison_id=cid,experiment_id=eid,trial_ordinal=n WHERE session_id=sid;
  END IF;
  RETURN jsonb_build_object('session_id',sid);
END $$;
REVOKE ALL ON FUNCTION harniqo.allocate_execution_workspace(uuid,uuid,uuid,uuid,uuid,integer,jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION harniqo.claim_comparison_workspace(pid uuid,cid uuid,root uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE org uuid:=current_setting('app.organization_id')::uuid; actor uuid:=current_setting('app.principal_id')::uuid;
  candidate jsonb;
  sid uuid;
BEGIN
  SELECT c INTO candidate FROM harniqo.comparisons x
    JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    CROSS JOIN LATERAL jsonb_array_elements(x.plan->'candidates') c
    WHERE (x.organization_id,x.project_id,x.principal_id,x.id)=(org,pid,actor,cid)
      AND m.can_read AND m.can_submit AND x.plan->>'platform_epoch'=epoch::text AND c->>'session_id'=root::text
    FOR UPDATE OF x;
  IF NOT FOUND THEN RETURN '{"error":"NOT_FOUND"}'; END IF;
  SELECT session_id INTO sid FROM harniqo.comparison_workspaces WHERE comparison_id=cid AND root_id=root;
  IF FOUND THEN RETURN jsonb_build_object('session_id',sid); END IF;
  RETURN harniqo.allocate_execution_workspace(pid,cid,root,epoch,NULL,NULL,candidate);
END $$;

CREATE FUNCTION harniqo.claim_trial_workspace(eid uuid,n integer,token uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE j harniqo.trial_jobs; pin jsonb;
BEGIN
  SELECT * INTO j FROM harniqo.trial_jobs WHERE experiment_id=eid AND ordinal=n AND claim=token
    AND organization_id=current_setting('app.organization_id')::uuid AND principal_id=current_setting('app.principal_id')::uuid
    AND issue IS NULL AND run_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"NOT_FOUND"}'; END IF;
  SELECT e.manifest->'candidates'->(t.candidate-1)->'pin' INTO pin FROM harniqo.trials t
    JOIN harniqo.experiment_manifests e ON e.id=t.experiment_id
    JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(e.organization_id,e.project_id,e.author_id)
    WHERE t.experiment_id=eid AND t.ordinal=n AND e.author_id=j.principal_id AND m.can_submit AND m.can_read
      AND e.manifest->>'platform_epoch'=epoch::text AND cardinality(t.issues)=0;
  IF pin->>'session_id' IS NULL THEN RETURN '{"error":"REVISION_CONFLICT"}'; END IF;
  IF j.session_id IS NOT NULL THEN RETURN jsonb_build_object('session_id',j.session_id); END IF;
  RETURN harniqo.allocate_execution_workspace(j.project_id,NULL,(pin->>'session_id')::uuid,epoch,eid,n,pin);
END $$;

CREATE OR REPLACE FUNCTION harniqo.guard_comparison_workspace() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE cid uuid; frozen jsonb;
BEGIN
  SELECT comparison_id INTO cid FROM harniqo.comparison_workspaces WHERE session_id=NEW.session_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF cid IS NULL AND EXISTS(
    SELECT FROM harniqo.comparison_workspaces w
      JOIN harniqo.trial_jobs j ON j.experiment_id=w.experiment_id AND j.ordinal=w.trial_ordinal
      JOIN harniqo.trials t ON t.experiment_id=j.experiment_id AND t.ordinal=j.ordinal
      JOIN harniqo.experiment_manifests e ON e.id=t.experiment_id AND e.author_id=j.principal_id
      JOIN harniqo.dataset_material d ON d.id=e.dataset_id
    WHERE w.session_id=NEW.session_id AND j.session_id=w.session_id AND j.run_id IS NULL AND j.issue IS NULL
      AND (j.organization_id,j.project_id,j.principal_id,j.snapshot_id)=(NEW.organization_id,NEW.project_id,NEW.principal_id,NEW.input_snapshot_id)
      AND j.claim=nullif(current_setting('app.trial_claim',true),'')::uuid
      AND NEW.prompt=d.document->'tasks'->(t.task-1)->>'prompt'
      AND NOT EXISTS(SELECT FROM harniqo.runs WHERE session_id=NEW.session_id)
  ) THEN RETURN NEW; END IF;
  IF cid IS NULL OR cid IS DISTINCT FROM nullif(current_setting('app.comparison_id',true),'')::uuid
    THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='COMPARISON_ONLY'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.session_id::text,1));
  SELECT plan->'draft' INTO frozen FROM harniqo.comparisons WHERE id=cid AND
    (organization_id,project_id,principal_id)=(NEW.organization_id,NEW.project_id,NEW.principal_id);
  IF frozen IS NULL OR NEW.prompt IS DISTINCT FROM frozen->>'prompt'
    OR ((frozen->>'input_snapshot_id') IS NOT NULL AND NEW.input_snapshot_id<>(frozen->>'input_snapshot_id')::uuid)
    OR ((frozen->>'input_snapshot_id') IS NULL AND EXISTS(SELECT FROM harniqo.input_snapshot_files WHERE snapshot_id=NEW.input_snapshot_id))
    OR EXISTS(SELECT FROM harniqo.runs WHERE session_id=NEW.session_id)
    THEN RAISE EXCEPTION USING ERRCODE='HQ051',MESSAGE='COMPARISON_INPUT_MISMATCH'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION harniqo.release_unstarted_comparison() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p harniqo.deployment_preparations;
BEGIN
  SELECT d.* INTO p FROM (
    SELECT session_id,issue,run_id FROM harniqo.comparison_jobs
    UNION ALL SELECT session_id,issue,run_id FROM harniqo.trial_jobs
  ) j JOIN harniqo.comparison_workspaces w USING(session_id)
    JOIN harniqo.deployment_preparations d USING(session_id,workspace_id)
    WHERE j.issue IS NOT NULL AND j.run_id IS NULL AND j.session_id IS NOT NULL AND d.is_branch
      AND d.state IN ('queued','failed','preparing','awaiting_binding','ready')
      AND (d.lease_until IS NULL OR d.lease_until<=clock_timestamp())
      AND NOT EXISTS(SELECT FROM harniqo.runs r WHERE r.session_id=d.session_id)
    LIMIT 1 FOR UPDATE OF d SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE harniqo.hermes_execution_bindings SET enabled=false,ready_until=NULL,configuration_confirmed_until=NULL
    WHERE runtime_instance_id=p.runtime_instance_id;
  UPDATE harniqo.deployment_preparations SET state='cleanup_queued',diagnostic_code=NULL,revision=revision+1,
    lease_until=NULL,lease_token=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp()
    WHERE preparation_id=p.preparation_id;
END $$;
-- Check the actual reservation made by the shared Run transaction. A
-- corrected invoice supersedes a hold, including while later Trials queue.
CREATE FUNCTION harniqo.trial_receipt(eid uuid,n integer,rid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(SELECT FROM harniqo.experiment_manifests e
    JOIN harniqo.trials t ON t.experiment_id=e.id AND t.ordinal=n
    JOIN harniqo.comparison_workspaces w ON w.experiment_id=t.experiment_id AND w.trial_ordinal=t.ordinal
    JOIN harniqo.runs r ON r.session_id=w.session_id AND r.id=rid
    LEFT JOIN harniqo.run_rate_snapshots rate ON rate.run_id=r.id
    LEFT JOIN harniqo.run_spend_holds h ON h.run_id=r.id
    WHERE e.id=eid AND e.organization_id=current_setting('app.organization_id')::uuid
      AND e.author_id=current_setting('app.principal_id')::uuid
      AND r.runtime_release_id=w.release_id AND r.budget_policy_id=(e.manifest#>>'{budget,budget_policy_id}')::uuid
      AND rate.price_version IS NOT DISTINCT FROM (SELECT price_version FROM harniqo.deployment_rate_cards
        WHERE price_version=(e.manifest->'candidates'->(t.candidate-1)->'pin'->>'rate_version')::uuid AND currency IS NOT NULL)
      AND h.revision_id IS NOT DISTINCT FROM (e.manifest#>>'{budget,spend,revision_id}')::uuid
      AND ((e.manifest#>>'{draft,max_spend}') IS NULL OR (
        SELECT coalesce(sum(CASE a.state WHEN 'released' THEN 0 WHEN 'settled' THEN b.amount ELSE v.per_run_hold END),0)
        FROM harniqo.trial_jobs j JOIN harniqo.run_spend_holds a ON a.run_id=j.run_id
          JOIN harniqo.project_spend_revisions v ON v.revision_id=a.revision_id
          LEFT JOIN harniqo.run_spend_statements b ON b.settlement_id=a.settlement_id
        WHERE j.experiment_id=e.id
      ) <= (e.manifest#>>'{draft,max_spend}')::numeric))
$$;
REVOKE ALL ON FUNCTION harniqo.experiment_execution(uuid,uuid),harniqo.next_trial(),
  harniqo.claim_trial_workspace(uuid,integer,uuid,uuid),harniqo.trial_input(uuid,integer,uuid),
  harniqo.trial_receipt(uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.experiment_execution(uuid,uuid),harniqo.next_trial(),
  harniqo.claim_trial_workspace(uuid,integer,uuid,uuid),harniqo.trial_input(uuid,integer,uuid),
  harniqo.trial_receipt(uuid,integer,uuid) TO harniqo_control;
