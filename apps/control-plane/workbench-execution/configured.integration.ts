import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import { renewHermesBinding } from '../hermes-worker-runtime.ts';
import { acceptRun, listRunTargets, readRunSnapshot } from '../workbench-store/index.ts';
import type { ProjectPrincipal, ReserveAndEnqueue } from '../workbench-store/index.ts';
import { publishDeploymentRevision, readDeploymentConfiguration, saveDeploymentDraft } from '../workbench-store/deployment-configuration.ts';
import { assignHermesJob } from './index.ts';
import { parseMaterialization } from '../../runner/hermes-connector/configuration.ts';

export async function verifyConfiguredExecution(ownerUrl: URL, owner: Kysely<unknown>, control: Kysely<unknown>,
  worker: Kysely<unknown>, scope: ProjectPrincipal, deploymentId: string, legacySession: string, budget: string, reserve: ReserveAndEnqueue) {
  const pool = new Pool({ connectionString:ownerUrl.href, max:1 });
  const client = await pool.connect();
  try {
    const option = { option_id:randomUUID(),execution_target_id:randomUUID(),harness_release_id:randomUUID(),
      adapter_release_id:randomUUID(),image_digest:'sha256:'+'2'.repeat(64),model:'test-only',endpoint_ref:randomUUID(),
      secret_ref:randomUUID(),budget_policy_id:budget,limits:{vcpus:1,memory_mib:256,disk_mib:1024,wall_time_seconds:60,max_output_bytes:2048} };
    const manager = {...scope, principalId:randomUUID()};
    await sql`INSERT INTO harniqo.project_memberships VALUES
      (${scope.organizationId},${scope.projectId},${manager.principalId},true,false,true)`.execute(owner);
    const op = await import(new URL('../../../deploy/workbench/configuration-option.mjs', import.meta.url).href);
    const bindingCLI = await import(new URL('../../../deploy/workbench/configuration-binding.mjs', import.meta.url).href);
    const target = [scope.organizationId,scope.projectId,deploymentId];
    await op.manageConfigurationOption(client, ['approve',...target,'private-fixture'], async () => JSON.stringify(option));
    await saveDeploymentDraft(control,manager,deploymentId,randomUUID(),{option_id:option.option_id,expected_revision:0});
    const first = (await publishDeploymentRevision(control,manager,deploymentId,randomUUID(),{expected_revision:1})).published!;
    const epoch = randomUUID();
    const spec = { ...scope,deploymentId,platformEpoch:epoch,sessionId:randomUUID(),workspaceId:randomUUID(),
      runtimeInstanceId:randomUUID(),inputSnapshotId:randomUUID(),deploymentRevisionId:first.deployment_revision_id };
    const bind = async (input: typeof spec) => {
      await client.query('BEGIN');
      try { const response = await bindingCLI.bindConfiguration(client,input); await client.query('COMMIT'); return response; }
      catch (error) { await client.query('ROLLBACK'); throw error; }
    };
    const result = await bind(spec);
    assert.deepEqual(await bind(spec), result);
    const material = {...result.configurationProfile,referenceDirectory:'/private/test-fixtures'};
    assert.equal(parseMaterialization(material).configurationSha256, first.configuration_sha256);
    assert.throws(() => parseMaterialization({...material,extra:true}));
    const req = { deployment_revision_id:first.deployment_revision_id,configuration_revision_id:first.configuration_revision_id,
      budget_policy_id:budget,input_snapshot_id:spec.inputSnapshotId,prompt:'configured test',required_capabilities:[] };
    assert.equal((await listRunTargets(control,scope,epoch)).some(t => t.id===deploymentId),false);
    const status = {ready:true,acceptsInputs:true,binding:result.binding,configurationSha256:'0'.repeat(64)};
    await renewHermesBinding(worker,result.binding,status,true);
    await assert.rejects(acceptRun(control,scope,spec.sessionId,randomUUID(),req,reserve), {code:'CONFIGURATION_UNAVAILABLE'});
    status.configurationSha256 = first.configuration_sha256;
    await renewHermesBinding(worker,result.binding,status,true);
    assert.equal((await readDeploymentConfiguration(control,{...manager,platformEpoch:epoch},deploymentId)).binding_status,'ready');
    assert.equal((await readDeploymentConfiguration(control,{...manager,platformEpoch:randomUUID()},deploymentId)).binding_status,'awaiting_binding');
    assert.deepEqual((await listRunTargets(control,scope,epoch)).map(row=>row.session_id),[spec.sessionId]);
    // The previous target is preserved privately for Run/Session history.
    const stale = await sql<{superseded:boolean}>`SELECT superseded FROM harniqo.run_targets WHERE session_id=${legacySession}`.execute(owner);
    assert.equal(stale.rows[0]?.superseded,true);
    const key = randomUUID();
    const receipt = await acceptRun(control,scope,spec.sessionId,key,req,reserve);
    const run = (await readRunSnapshot(control,scope,receipt.run_id) as {run:{configuration_sha256:string}}).run;
    assert.equal(run.configuration_sha256,first.configuration_sha256);
    const second = {...option,option_id:randomUUID(),model:'other-test-model'};
    await op.manageConfigurationOption(client, ['approve',...target,'private-fixture'],async () => JSON.stringify(second));
    await saveDeploymentDraft(control,manager,deploymentId,randomUUID(),{option_id:second.option_id,expected_revision:2});
    const revision = (await publishDeploymentRevision(control,manager,deploymentId,randomUUID(),{expected_revision:3})).published!;
    await assert.rejects(acceptRun(control,scope,spec.sessionId,randomUUID(),req,reserve), {code:'CONFIGURATION_UNAVAILABLE'});
    await bind({...spec,deploymentRevisionId:revision.deployment_revision_id,sessionId:randomUUID(),workspaceId:randomUUID(),
      inputSnapshotId:randomUUID(),runtimeInstanceId:randomUUID()});
    await op.manageConfigurationOption(client,['withdraw',...target,option.option_id],async () => '');
    assert.deepEqual(await acceptRun(control,scope,spec.sessionId,key,req,reserve),receipt);
    assert.equal(await assignHermesJob(worker,{...scope,runId:receipt.run_id,commandId:receipt.command_id}),'assigned');
  } finally { client.release(); await pool.end(); }
}
