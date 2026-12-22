SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY workspace_id), '[]'::jsonb) AS bindings FROM (
 SELECT p.organization_id,p.project_id,p.workspace_id,p.preparation_id,p.runtime_instance_id,
        p.execution_target_id,p.vm_runner_id AS runner_id,p.principal_id,p.platform_epoch,
        p.deployment_id,p.deployment_revision_id AS source_id,r.configuration_sha256 AS source_sha256,
        jsonb_build_object('source',jsonb_build_object('profile','workspace_vm',
          'harness_release_id',r.snapshot->>'harness_release_id','adapter_release_id',r.snapshot->>'adapter_release_id',
          'image_digest',r.snapshot->>'image_digest')) AS releases
 FROM harniqo.deployment_preparations p
 JOIN harniqo.deployment_configuration_revisions r
   USING(organization_id,project_id,deployment_id,deployment_revision_id)
 WHERE p.state <> 'cleaned' AND (p.vm_slot IS NOT NULL OR p.state IN ('ready','awaiting_binding'))
 {exclude}
) t
