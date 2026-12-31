const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

// The input contains identities/host references only. A separately authenticated
// worker must still inspect the real immutable container before accepting Runs.
export async function bindConfiguration(client, spec) {
  const keys = ['organizationId','projectId','deploymentId','deploymentRevisionId','principalId','sessionId','workspaceId',
    'runtimeInstanceId','inputSnapshotId','platformEpoch'];
  if (!spec || typeof spec !== 'object' || Object.keys(spec).length !== keys.length
      || !keys.every(key => typeof spec[key] === 'string' && uuid.test(spec[key]))) throw new Error('INVALID_CONFIGURATION_BINDING');
  const { organizationId, projectId, deploymentId, deploymentRevisionId, principalId, sessionId, workspaceId,
    runtimeInstanceId, inputSnapshotId, platformEpoch } = spec;
  const scope = [organizationId, projectId, deploymentId];
  await client.query('SELECT 1 FROM harniqo.deployment_admissions WHERE (organization_id,project_id,deployment_id)=($1,$2,$3) FOR UPDATE', scope);
  const {rows:[r]} = await client.query(`SELECT r.configuration_revision_id AS crev,r.configuration_sha256 AS digest,r.snapshot,
    n.display_name AS name FROM harniqo.deployment_configuration_state s
    JOIN harniqo.deployment_configuration_revisions r ON r.deployment_revision_id=s.published_deployment_revision_id
    JOIN harniqo.deployment_configuration_options o ON (o.organization_id,o.project_id,o.deployment_id,o.option_id)=
        (r.organization_id,r.project_id,r.deployment_id,r.option_id)
    JOIN harniqo.deployment_directory_names n ON (n.organization_id,n.project_id,n.deployment_id)=(s.organization_id,s.project_id,s.deployment_id)
    JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id)=(s.organization_id,s.project_id)
    JOIN harniqo.workbench_project_budgets budget ON (budget.organization_id,budget.project_id,budget.budget_policy_id)=
        (s.organization_id,s.project_id,o.budget_policy_id)
    WHERE (s.organization_id,s.project_id,s.deployment_id,r.deployment_revision_id,m.principal_id)=($1,$2,$3,$4,$5)
      AND o.enabled AND m.can_submit AND m.can_read FOR SHARE OF o,m,budget`, [...scope, deploymentRevisionId, principalId]);
  if (!r) throw new Error('PUBLISHED_CONFIGURATION_OR_PROJECT_BUDGET_UNAVAILABLE');
  const o = r.snapshot;
  const binding = {organizationId,projectId,principalId,workspaceId,executionTargetId:o.execution_target_id,
    deploymentRevisionId,configurationRevisionId:r.crev,budgetPolicyId:o.budget_policy_id,runtimeInstanceId,
    harnessReleaseId:o.harness_release_id,platformEpoch,instanceGeneration:1};
  const before = await client.query(`SELECT t.session_id,b.runtime_instance_id,b.platform_epoch,b.expected_configuration_sha256,
    t.workspace_id,t.input_snapshot_id,t.deployment_revision_id FROM harniqo.run_targets t
    LEFT JOIN harniqo.hermes_execution_bindings b USING (organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id)
    WHERE (t.organization_id,t.project_id,t.deployment_id,t.principal_id)=($1,$2,$3,$4) AND t.enabled AND NOT t.is_branch FOR UPDATE OF t`, [...scope,principalId]);
  const current = before.rows[0];
  if (current?.session_id === sessionId) {
    if (current.runtime_instance_id !== runtimeInstanceId || current.platform_epoch !== platformEpoch || current.expected_configuration_sha256 !== r.digest
      || current.workspace_id !== workspaceId || current.input_snapshot_id !== inputSnapshotId || current.deployment_revision_id !== deploymentRevisionId)
      throw new Error('BINDING_IDENTITY_REUSED');
  } else {
    await client.query(`UPDATE harniqo.run_targets SET enabled=false,superseded=true WHERE
      (organization_id,project_id,deployment_id,principal_id)=($1,$2,$3,$4) AND enabled AND NOT is_branch`, [...scope,principalId]);
    const occupied = await client.query('SELECT 1 FROM harniqo.run_targets WHERE workspace_id=$1 OR input_snapshot_id=$2 LIMIT 1',[workspaceId,inputSnapshotId]);
    if (occupied.rowCount) throw new Error('FRESH_WORKSPACE_AND_SNAPSHOT_REQUIRED');
    await client.query(`INSERT INTO harniqo.run_targets
      (organization_id,project_id,deployment_id,principal_id,session_id,workspace_id,execution_target_id,deployment_name,
       deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,enabled)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true)`,
      [...scope,principalId,sessionId,workspaceId,o.execution_target_id,r.name,deploymentRevisionId,r.crev,inputSnapshotId,o.budget_policy_id]);
    await client.query(`INSERT INTO harniqo.hermes_execution_bindings
      (organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id,runtime_instance_id,
       harness_release_id,platform_epoch,instance_generation,expected_configuration_sha256,enabled)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,true)`,
      [organizationId,projectId,principalId,workspaceId,o.execution_target_id,deploymentRevisionId,runtimeInstanceId,o.harness_release_id,platformEpoch,r.digest]);
  }
  return {binding, imageId:o.image_digest, runDeadlineMs:o.limits.wall_time_seconds * 1000, configurationProfile:{
    deploymentId,optionId:o.option_id,endpointRef:o.endpoint_ref,secretRef:o.secret_ref,adapterReleaseId:o.adapter_release_id,
    ...(o.mcp ? {mcp:o.mcp} : {}), ...(o.memory_policy ? {memoryPolicy:o.memory_policy} : {}),
    ...(o.tool_policy ? {toolPolicy:o.tool_policy} : {}), ...(o.skills ? {skills:o.skills} : {}),
    diskMiB:o.limits.disk_mib,maxOutputBytes:o.limits.max_output_bytes,configurationSha256:r.digest
  }};
}
