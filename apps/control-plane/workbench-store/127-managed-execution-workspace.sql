-- Keep the pinned configuration digest and the boolean enabled flag in column order.
CREATE OR REPLACE FUNCTION harniqo.allocate_execution_workspace(pid uuid,cid uuid,root uuid,epoch uuid,eid uuid,n integer,candidate jsonb) RETURNS jsonb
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
        (candidate->>'harness_release_id')::uuid,epoch,1,candidate->>'configuration_sha256',true);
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

CREATE INDEX pending_branch_cleanup ON harniqo.deployment_preparations(changed_at,preparation_id)
  WHERE is_branch AND state IN ('queued','failed','preparing','awaiting_binding','ready');

-- A one-use workspace can outlive its Run while a physical writer, artifact
-- transfer or stop receipt is outstanding. Only enqueue cleanup here; the
-- provisioner still owns destruction and the slot until it confirms 'cleaned'.
CREATE FUNCTION harniqo.release_execution_workspace() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p harniqo.deployment_preparations;
BEGIN
  SELECT d.* INTO p FROM harniqo.deployment_preparations d
    JOIN harniqo.comparison_workspaces w USING(session_id,workspace_id)
    JOIN (
      SELECT session_id,issue,run_id,comparison_id,root_id,NULL::uuid experiment_id,NULL::integer trial_ordinal
        FROM harniqo.comparison_jobs WHERE session_id IS NOT NULL
      UNION ALL
      SELECT session_id,issue,run_id,NULL,NULL,experiment_id,ordinal
        FROM harniqo.trial_jobs WHERE session_id IS NOT NULL
    ) j ON j.session_id=w.session_id AND ((j.comparison_id,j.root_id)=(w.comparison_id,w.root_id)
      OR (j.experiment_id,j.trial_ordinal)=(w.experiment_id,w.trial_ordinal))
    LEFT JOIN harniqo.runs r ON (r.id,r.session_id,r.workspace_id)=(j.run_id,d.session_id,d.workspace_id)
    WHERE d.is_branch AND d.state IN ('queued','failed','preparing','awaiting_binding','ready')
      AND (d.lease_until IS NULL OR d.lease_until<=clock_timestamp())
      AND ((j.issue IS NOT NULL AND j.run_id IS NULL) OR r.ended_at IS NOT NULL)
      AND NOT EXISTS(SELECT FROM harniqo.runs active WHERE active.session_id=d.session_id
        AND (active.id IS DISTINCT FROM j.run_id OR active.ended_at IS NULL))
      AND NOT EXISTS(SELECT FROM harniqo.hermes_attempts a WHERE a.workspace_id=d.workspace_id AND a.released_at IS NULL)
      AND NOT EXISTS(SELECT FROM harniqo.runner_assignments a WHERE a.run_id=j.run_id
        AND (a.terminal_result IS NULL OR (a.vm_launch IS NOT NULL AND a.vm_stop IS NULL)))
    ORDER BY d.changed_at,d.preparation_id LIMIT 1 FOR UPDATE OF d SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE harniqo.hermes_execution_bindings SET enabled=false,ready_until=NULL,configuration_confirmed_until=NULL
    WHERE runtime_instance_id=p.runtime_instance_id AND workspace_id=p.workspace_id;
  UPDATE harniqo.deployment_preparations SET state='cleanup_queued',diagnostic_code=NULL,revision=revision+1,
    lease_until=NULL,lease_token=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp()
    WHERE preparation_id=p.preparation_id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION harniqo.release_execution_workspace() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.release_execution_workspace() TO harniqo_control;

CREATE OR REPLACE FUNCTION harniqo.claim_runtime_preparation(org uuid,proj uuid,target uuid,epoch uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result jsonb; p harniqo.deployment_preparations; h harniqo.vm_preparation_hosts; reason text;
BEGIN
  result:=harniqo.claim_scoped_preparation(org,proj,target,epoch);
  IF result IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO STRICT p FROM harniqo.deployment_preparations WHERE preparation_id=(result->>'preparation_id')::uuid;
  IF p.vm_runner_id IS NULL THEN RETURN result; END IF;
  SELECT * INTO STRICT h FROM harniqo.vm_preparation_hosts WHERE runner_id=p.vm_runner_id FOR UPDATE;
  IF p.state<>'cleaning' THEN
    IF result->'option'->>'image_digest' IS DISTINCT FROM h.pins->>'image_digest'
      OR NOT (result->'option'->'limits' @> '{"vcpus":1,"memory_mib":1024,"disk_mib":8192}')
      OR (result->'option'->'limits'->>'wall_time_seconds')::int NOT BETWEEN 1 AND 120 THEN reason:='configuration_changed';
    ELSIF NOT EXISTS (SELECT FROM harniqo.runner_registrations WHERE runner_id=h.runner_id AND revoked_at IS NULL
      AND certificate_expires_at>clock_timestamp()) THEN reason:='target_offline';
    ELSIF p.vm_slot IS NULL THEN
      SELECT idx INTO p.vm_slot FROM generate_series(1,h.slots) idx WHERE NOT EXISTS(
        SELECT FROM harniqo.deployment_preparations held WHERE held.vm_runner_id=h.runner_id AND held.vm_slot=idx
          AND held.state<>'cleaned') ORDER BY idx LIMIT 1;
      IF NOT FOUND THEN
        -- A matrix can outnumber its slots. Yield to pending cleanup and keep
        -- the same identity until the dispatcher's preparation deadline.
        IF p.is_branch AND EXISTS(SELECT FROM harniqo.comparison_workspaces w
          WHERE w.session_id=p.session_id AND w.workspace_id=p.workspace_id
            AND (w.comparison_id IS NOT NULL OR w.experiment_id IS NOT NULL)) THEN
          UPDATE harniqo.deployment_preparations SET state='queued',revision=revision+1,
            lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=clock_timestamp()
            WHERE preparation_id=p.preparation_id;
          RETURN NULL;
        END IF;
        reason:='capacity_unavailable';
      ELSE UPDATE harniqo.deployment_preparations SET vm_slot=p.vm_slot WHERE preparation_id=p.preparation_id; END IF;
    END IF;
    IF reason IS NOT NULL THEN
      UPDATE harniqo.deployment_preparations SET state='failed',diagnostic_code=reason,revision=revision+1,
        lease_token=NULL,lease_until=NULL,lease_epoch=NULL,lease_grant_id=NULL,changed_at=statement_timestamp()
        WHERE preparation_id=p.preparation_id;
      RETURN NULL;
    END IF;
  END IF;
  RETURN result||jsonb_build_object('vm',h.pins||jsonb_build_object('slot',p.vm_slot,'resource_id',p.preparation_id,
    'template_id','managed-'||p.preparation_id::text));
END $$;
