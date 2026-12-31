-- The reservation transaction is authoritative. A project reader can see
-- aggregate usage in that project and whether the organization would block
-- admission, without receiving totals or identities from other projects.
CREATE FUNCTION harniqo.project_run_budget(p_project uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
    SELECT jsonb_build_object(
      'organization_id', p.organization_id, 'project_id', p.project_id, 'budget_policy_id', p.budget_policy_id,
      'observed_at', to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'run_limit', p.run_limit, 'admitted_runs', p.admitted_runs,
      'concurrent_limit', p.concurrent_limit, 'active_reservations', active.project_count,
      'organization_run_exhausted', o.admitted_runs >= o.run_limit,
      'organization_concurrency_exhausted', active.org_count >= o.concurrent_limit)
    FROM harniqo.project_memberships m
    JOIN harniqo.workbench_project_budgets p USING (organization_id, project_id)
    JOIN harniqo.workbench_organization_budgets o USING (organization_id)
    CROSS JOIN LATERAL (
        SELECT count(*) AS org_count, count(*) FILTER (WHERE r.project_id=p.project_id) AS project_count
        FROM harniqo.workbench_budget_reservations r
        WHERE r.organization_id=p.organization_id AND r.finalized_at IS NULL
    ) active
    WHERE m.organization_id=nullif(current_setting('app.organization_id', true), '')::uuid
      AND m.principal_id=nullif(current_setting('app.principal_id', true), '')::uuid
      AND m.project_id=p_project AND m.can_read
$function$;
REVOKE ALL ON FUNCTION harniqo.project_run_budget(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION harniqo.project_run_budget(uuid) TO harniqo_control;
