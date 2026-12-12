import assert from 'node:assert/strict';
import { randomUUID, randomBytes, X509Certificate } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Kysely, sql } from 'kysely';
import { Pool } from 'pg';
import { initializeConnectorState, openHermesConnector } from '../../runner/hermes-connector/index.ts';
import type { HermesConnector } from '../../runner/hermes-connector/index.ts';
import { loadHermesWorker } from '../hermes-worker-runtime.ts';
import { readManagedTargets } from './managed-targets.ts';
import { reconcileOnePreparation } from './preparations.ts';
import type { PreparationHost } from './preparations.ts';

type Scope = { organizationId: string; projectId: string; principalId: string; deploymentId: string;
  executionTargetId: string; platformEpoch: string };
type Environment = { projectUrl: string; token: string; temp: string; certPath: string; keyPath: string;
  workerDatabase: string; provisionerUrl: URL };

export async function verifyManagedPreparationHttp(owner: Kysely<unknown>, scope: Scope, env: Environment) {
  const base = env.projectUrl + '/deployments/' + scope.deploymentId;
  async function request(url: string, body?: object, expected = 200, key = randomUUID()) {
    const r = await fetch(url, {
      headers: { authorization: 'Bearer ' + env.token, ...(body && { 'content-type': 'application/json', 'idempotency-key': key }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    const result = await r.json();
    assert.equal(r.status, expected, result.code);
    return result;
  }
  const { published } = await request(base + '/configuration');
  assert.ok(published);
  const option = published.option;
  // Give this manager a separately authorized personal slot in the existing deployment.
  await owner.transaction().execute(async tx => {
    await sql`UPDATE harniqo.project_memberships SET can_submit=true WHERE (organization_id,project_id,principal_id)=
      (${scope.organizationId},${scope.projectId},${scope.principalId})`.execute(tx);
    await sql`INSERT INTO harniqo.run_targets (organization_id,project_id,principal_id,session_id,workspace_id,
      deployment_id,deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id)
      VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},gen_random_uuid(),gen_random_uuid(),
        ${scope.deploymentId},'Hermes manager',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),${option.budget_policy_id},${scope.executionTargetId})`.execute(tx);
    await sql`INSERT INTO harniqo.deployment_preparation_hosts (login_role,organization_id,project_id,execution_target_id,platform_epoch)
      VALUES ('harniqo_provisioner',${scope.organizationId},${scope.projectId},${scope.executionTargetId},${scope.platformEpoch})`.execute(tx);
    await sql`UPDATE harniqo.workbench_project_budgets SET run_limit=100,concurrent_limit=3
      WHERE (organization_id,project_id)=(${scope.organizationId},${scope.projectId})`.execute(tx);
    await sql`UPDATE harniqo.workbench_organization_budgets SET run_limit=100,concurrent_limit=3 WHERE organization_id=${scope.organizationId}`.execute(tx);
  });
  const queued = await request(base + '/preparations', { principal_id: scope.principalId, deployment_revision_id: published.deployment_revision_id });
  assert.equal(queued.state, 'queued');
  const operation = base + '/preparations/' + queued.preparation_id;
  const registry = join(env.temp, 'managed-targets');
  const state = join(env.temp, 'managed-ledger');
  const workspace = join(env.temp, 'managed-workspace');
  await Promise.all([registry,state,workspace].map(dir => mkdir(dir,{mode:0o700})));
  initializeConnectorState(state);
  const configPath = join(env.temp, 'managed-worker.json');
  await writeFile(configPath, JSON.stringify({ targets: [], managedTargetsDirectory: registry, concurrency: 1, pollIntervalMs: 100 }), { mode:0o600 });
  const pool = new Pool({ connectionString: env.provisionerUrl.href });
  let connector: HermesConnector | undefined;
  let worker: Awaited<ReturnType<typeof loadHermesWorker>> | undefined;
  const nativeId = 'run_' + randomBytes(16).toString('hex');
  const answer = 'reply from managed instance';
  let starts = 0;
  let cleanups = 0;
  const host: PreparationHost = {
    async prepareManagedHost(_profile, claim) {
      assert.equal(claim.binding.runtimeInstanceId, queued.runtime_instance_id);
      const { workspaceId, runtimeInstanceId, deploymentRevisionId } = claim.binding;
      const binding = { organizationId: scope.organizationId, projectId: scope.projectId, principalId: scope.principalId,
        workspaceId, runtimeInstanceId, deploymentRevisionId, configurationRevisionId: claim.configuration_revision_id,
        executionTargetId: scope.executionTargetId, budgetPolicyId: option.budget_policy_id as string,
        platformEpoch: scope.platformEpoch, harnessReleaseId: option.harness_release_id as string, instanceGeneration: 1 };
      const cert = await readFile(env.certPath);
      connector = openHermesConnector({
        binding, stateDirectory: state, workspaceDirectory: workspace, maxOutputBytes: option.limits.max_output_bytes,
        tls: { cert, key: await readFile(env.keyPath), ca: cert }, controllerFingerprint256: new X509Certificate(cert).fingerprint256,
        authority: {
          ready: async () => true,
          configurationDigest: async () => published.configuration_sha256,
          authorize: async a => a.configurationSha256 === published.configuration_sha256 ? { expiresAt: Date.now()+20000 } : null,
          authorizeStop: async () => ({expiresAt: Date.now()+20000}), hasNativeSession: async () => true,
          confirmTerminal: async (_a, id) => ({nativeRunId:id, writerExited:true}),
          requestStop: async (_a, id) => ({nativeRunId:id, writerExited:true}),
        },
        hermes: {
          attach: async nativeSessionId => ({nativeSessionId}),
          start: async input => { assert.match(input.text, /managed instruction/u); starts++; return {nativeRunId:nativeId, replayed:false}; },
          inspect: async (nativeRunId,nativeSessionId) => ({nativeRunId,nativeSessionId,status:'completed',output:answer}),
          readReply: async () => answer,
        },
      });
      await new Promise<void>((resolve, reject) => {
        connector!.server.once('error',reject);
        connector!.server.listen(10079, '127.0.0.1', resolve);
      });
      return { binding, origin: 'https://127.0.0.1:10079', caFile: env.certPath, certFile: env.certPath, keyFile: env.keyPath };
    },
    async cleanupManagedHost(_profile, claim) {
      assert.equal(claim.binding.runtimeInstanceId, queued.runtime_instance_id);
      await connector!.close();
      connector = undefined;
      cleanups++;
    },
  };
  const catalogUrl = new URL('/v1/workbench/deployments', env.projectUrl).href;
  try {
    worker = await loadHermesWorker(configPath, env.workerDatabase);
    assert.deepEqual(await request(catalogUrl), { deployments: [] });
    assert.equal(await reconcileOnePreparation(pool,scope,host,'fixture',registry,AbortSignal.timeout(12000),50),true);
    const prepared = await request(operation);
    assert.equal(prepared.state,'ready',prepared.diagnostic_code);
    const { deployments: [target] } = await request(catalogUrl);
    assert.equal(target.id, scope.deploymentId);
    const { run_id } = await request(env.projectUrl + '/sessions/' + target.session_id + '/runs', {
      deployment_revision_id: target.deployment_revision_id, configuration_revision_id: target.configuration_revision_id,
      budget_policy_id: target.budget_policy_id, input_snapshot_id: target.input_snapshot_id, prompt: 'managed instruction', required_capabilities: [],
    }, 202);
    const runUrl = env.projectUrl + '/runs/' + run_id + '?include_output=true';
    const deadline = Date.now() + 7000;
    for (;;) {
      const snapshot = await request(runUrl);
      if (snapshot.run.state === 'succeeded') {
        assert.equal(snapshot.output.text, answer);
        assert.equal(snapshot.run.configuration_sha256, published.configuration_sha256);
        break;
      }
      assert.ok(Date.now()<deadline && !['failed','cancelled'].includes(snapshot.run.state), 'managed Run state: ' + snapshot.run.state);
      await delay(50);
    }
    assert.equal(starts,1);
    const accepted = await request(operation+'/cleanup', { expected_revision: prepared.revision });
    assert.equal(accepted.state,'cleanup_queued');
    assert.equal(await reconcileOnePreparation(pool,scope,host,'fixture',registry,AbortSignal.timeout(3000),50),true);
    assert.equal((await request(operation)).state,'cleaned');
    assert.equal(cleanups,1);
    assert.deepEqual(await readManagedTargets(registry), []);
    assert.deepEqual(await readdir(join(registry, 'retired')), [queued.runtime_instance_id]);
    assert.deepEqual(await request(catalogUrl), { deployments: [] });
    assert.equal((await request(runUrl)).output.text, answer);
  } finally {
    await worker?.stop();
    await connector?.close();
    await pool.end();
  }
}
