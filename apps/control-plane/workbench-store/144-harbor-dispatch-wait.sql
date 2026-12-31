-- The queue is just a wake-up. An accepted trial can outlive that message
-- while Harbor is preparing its first dispatch. Never expose the claim or
-- the reserved attempt to a worker. harbor_first remains the write fence.
CREATE FUNCTION harniqo.worker_waiting_for_harbor(rid uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS(
    SELECT FROM harniqo.harbor_exchanges x
    JOIN harniqo.runs r ON r.id=x.run_id
    JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
    WHERE x.run_id=rid AND NOT x.retry AND x.issued_at IS NULL AND x.disposition IS NULL
      AND r.state='accepted' AND r.active_attempt_id IS NULL
      AND (r.organization_id,r.project_id,r.principal_id)=(
        nullif(current_setting('app.organization_id',true),'')::uuid,
        nullif(current_setting('app.project_id',true),'')::uuid,
        nullif(current_setting('app.principal_id',true),'')::uuid)
      -- Harbor cannot issue after revocation or stop. Leave those Runs
      -- visible to recovery so their reservations can be finalized.
      AND m.can_submit
      AND EXISTS(SELECT FROM harniqo.workbench_budget_reservations b
        WHERE b.run_id=r.id AND b.finalized_at IS NULL)
      AND NOT EXISTS(SELECT FROM harniqo.commands c WHERE c.resource_id=r.id
        AND c.operation='request_stop' AND c.state IN ('accepted','applied'))
  )
$$;
REVOKE ALL ON FUNCTION harniqo.worker_waiting_for_harbor(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.worker_waiting_for_harbor(uuid) TO harniqo_worker;
