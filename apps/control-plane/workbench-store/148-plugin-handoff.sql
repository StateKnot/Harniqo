-- External text plugins register their interactive root in external_deployments,
-- never in legacy_runtime_links. Only a pinned root can receive a handoff.
-- create_session_branch still locks the first turn and checks live admission,
-- capability requirements, ownership and workspace separation.
CREATE OR REPLACE FUNCTION harniqo.handoff_mode(sid uuid, epoch uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE
    WHEN EXISTS(SELECT FROM harniqo.deployment_preparations g WHERE g.session_id=t.session_id
      AND g.state='ready' AND g.platform_epoch=epoch AND NOT g.is_branch) THEN 'managed'
    WHEN NOT EXISTS(SELECT FROM harniqo.legacy_runtime_links l WHERE l.session_id=t.session_id
      AND l.deployment_revision_id=t.deployment_revision_id)
      AND NOT EXISTS(
        SELECT FROM harniqo.external_deployments x
        JOIN harniqo.runtime_releases c ON c.id=x.release_id AND c.retired_at IS NULL
        WHERE (x.organization_id,x.project_id,x.deployment_id,x.session_id,x.deployment_revision_id)=
          (t.organization_id,t.project_id,t.deployment_id,t.session_id,t.deployment_revision_id)
          AND t.harness LIKE 'plugin-%' AND c.manifest->>'harness'=t.harness
          AND harniqo.missing_features(c.manifest,ARRAY['new_session'],false)='{}'
      ) THEN 'unavailable'
    WHEN EXISTS(SELECT FROM harniqo.runs r WHERE r.session_id=t.session_id) THEN 'unavailable'
    WHEN EXISTS(SELECT FROM harniqo.session_branches b WHERE b.session_id=t.session_id) THEN 'reserved'
    WHEN EXISTS(SELECT FROM harniqo.run_targets other WHERE other.workspace_id=t.workspace_id
      AND other.session_id<>t.session_id) THEN 'unavailable'
    ELSE 'fresh' END
  FROM harniqo.run_targets t JOIN harniqo.project_memberships m USING(organization_id,project_id,principal_id)
  WHERE t.session_id=sid AND NOT t.is_branch AND t.enabled AND m.can_read
    AND t.organization_id=nullif(current_setting('app.organization_id',true),'')::uuid
    AND t.principal_id=nullif(current_setting('app.principal_id',true),'')::uuid
$$;
