import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import { renewHermesBinding } from '../hermes-worker-runtime.ts';
import { deploymentRollout } from '../workbench-store/deployment-directory.ts';
import { acceptRun, listRunTargets, requestRunStop, readRunSnapshot } from '../workbench-store/index.ts';
import type { ProjectPrincipal, ReserveAndEnqueue } from '../workbench-store/index.ts';
import { reconcileModelCheck } from '../workbench-worker/model-checks.ts';
import { requestModelCheck, publishDeploymentRevision, readDeploymentConfiguration, saveDeploymentDraft } from '../workbench-store/deployment-configuration.ts';
import { registerFixture } from '../workbench-store/runtime-catalog.integration.ts';
import { assignHermesJob, executeHermesAssignment } from './index.ts';
import { verifyManagedWorkspaces } from './managed-workspaces.integration.ts';
import { parseMaterialization } from '../../runner/hermes-connector/configuration.ts';

export async function verifyConfiguredExecution(ownerUrl: URL, provisionerUrl: URL, owner: Kysely<unknown>, control: Kysely<unknown>,
  worker: Kysely<unknown>, scope: ProjectPrincipal, deploymentId: string, legacySession: string, budget: string, reserve: ReserveAndEnqueue) {
  const pool = new Pool({ connectionString:ownerUrl.href, max:1 });
  const client = await pool.connect();
  const provisioner = new Pool({connectionString:provisionerUrl.href,max:1});
  try {
    const option = { option_id:randomUUID(),execution_target_id:randomUUID(),harness_release_id:randomUUID(),
      adapter_release_id:randomUUID(),image_digest:'sha256:'+'2'.repeat(64),model:'test-only',endpoint_ref:randomUUID(),
      secret_ref:randomUUID(),budget_policy_id:budget,limits:{vcpus:1,memory_mib:1024,disk_mib:8192,wall_time_seconds:60,max_output_bytes:2048} };
    await registerFixture(ownerUrl, option, 'dedicated');
    const epoch = randomUUID();
    const manager = {...scope, principalId:randomUUID(), platformEpoch:epoch};
    await sql`INSERT INTO harniqo.deployment_preparation_hosts(login_role,organization_id,project_id,execution_target_id,platform_epoch)
      VALUES ('harniqo_provisioner',${scope.organizationId},${scope.projectId},${option.execution_target_id},${epoch})`.execute(owner);
    const verifyModel = async (draft:typeof option, revision:number) => {
      await requestModelCheck(control,manager,deploymentId,randomUUID(),{option_id:draft.option_id,expected_revision:revision});
      assert.equal(await reconcileModelCheck(provisioner, {...manager,executionTargetId:draft.execution_target_id},
        async () => assert.fail('no real provider in this fixture'), AbortSignal.timeout(3000), async (claim, _resolve, confirm) => {
          assert.equal(claim.model, draft.model);
          assert.equal(await confirm(), true);
          return 'passed';
        }), true);
    };
    await sql`INSERT INTO harniqo.project_memberships VALUES
      (${scope.organizationId},${scope.projectId},${manager.principalId},true,false,true)`.execute(owner);
    const op = await import(new URL('../../../deploy/workbench/configuration-option.mjs', import.meta.url).href);
    const bindingCLI = await import(new URL('../../../deploy/workbench/configuration-binding.mjs', import.meta.url).href);
    const target = [scope.organizationId,scope.projectId,deploymentId];
    await op.manageConfigurationOption(client, ['approve',...target,'private-fixture'], async () => JSON.stringify(option));
    await saveDeploymentDraft(control,manager,deploymentId,randomUUID(),{option_id:option.option_id,expected_revision:0});
    await verifyModel(option,1);
    const first = (await publishDeploymentRevision(control,manager,deploymentId,randomUUID(),{expected_revision:1})).published!;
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
    const empty = await sql<{queued:boolean}>`SELECT harniqo.release_execution_workspace() AS queued`.execute(control);
    assert.equal(empty.rows[0]?.queued,false);
    await verifyManagedWorkspaces(client,spec.sessionId,epoch,first.configuration_sha256);
    const key = randomUUID();
    const receipt = await acceptRun(control,scope,spec.sessionId,key,req,reserve);
    const run = (await readRunSnapshot(control,scope,receipt.run_id) as {run:{configuration_sha256:string}}).run;
    assert.equal(run.configuration_sha256,first.configuration_sha256);
    const second = {...option,option_id:randomUUID(),model:'other-test-model'};
    await op.manageConfigurationOption(client, ['approve',...target,'private-fixture'],async () => JSON.stringify(second));
    await saveDeploymentDraft(control,manager,deploymentId,randomUUID(),{option_id:second.option_id,expected_revision:2});
    await verifyModel(second,3);
    // Replacing an active configuration now requires draining all outstanding writers.
    await assert.rejects(publishDeploymentRevision(control,manager,deploymentId,randomUUID(),{expected_revision:3}),{code:'HQ062'});
    const change = (body:object) => deploymentRollout(control,manager,deploymentId,epoch,{key:randomUUID(),body});
    const started = await change({action:'start',expected_revision:3,option_id:second.option_id}) as {job:{id:string}};
    const advance = () => change({action:'advance',job_id:started.job.id,expected_state:'draining'});
    await assert.rejects(advance(),{code:'DEPLOYMENT_DRAINING'});
    await assert.rejects(acceptRun(control,scope,spec.sessionId,randomUUID(),req,reserve),{code:'DEPLOYMENT_DRAINING'});
    const accepted = {...scope,runId:receipt.run_id,commandId:receipt.command_id};
    assert.equal(await assignHermesJob(worker,accepted),'assigned');
    await requestRunStop(control,scope,receipt.run_id,randomUUID(),{reason:'user_requested',expected_run_revision:2});
    assert.equal(await executeHermesAssignment(worker,accepted,async () => assert.fail('cancelled before start')),'terminal');
    await advance();
    const revision = (await readDeploymentConfiguration(control,manager,deploymentId)).published!;
    assert.notEqual(revision.deployment_revision_id,first.deployment_revision_id);
    assert.equal(revision.option.option_id,second.option_id);
    await bind({...spec,deploymentRevisionId:revision.deployment_revision_id,sessionId:randomUUID(),workspaceId:randomUUID(),
      inputSnapshotId:randomUUID(),runtimeInstanceId:randomUUID()});
    await op.manageConfigurationOption(client,['withdraw',...target,option.option_id],async () => '');
    assert.deepEqual(await acceptRun(control,scope,spec.sessionId,key,req,reserve),receipt);
    assert.equal(await assignHermesJob(worker,accepted),'terminal');
  } finally { client.release(); await Promise.all([pool.end(),provisioner.end()]); }
}
