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
import { checkModel, gatewayProvider, reconcileModelCheck } from './model-checks.ts';
import { reconcileOnePreparation } from './preparations.ts';
import type { PreparationHost } from './preparations.ts';

type Scope = { organizationId: string; projectId: string; principalId: string; deploymentId: string;
  executionTargetId: string; platformEpoch: string };
type Environment = { desktopRerun?:(runId:string,revision:number,key:string)=>Promise<void>;
  projectUrl: string; token: string; temp: string; certPath: string; keyPath: string;
  workerDatabase: string; provisionerUrl: URL; gatewayUrl: URL };

export async function verifyManagedPreparationHttp(owner: Kysely<unknown>, scope: Scope, env: Environment) {
  const base = env.projectUrl + '/deployments/' + scope.deploymentId;
  async function request(url: string, body?: object, expected = 200, key:string = randomUUID()) {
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
    // The model verifier was granted this exact host before publication.
    assert.equal((await sql`SELECT 1 FROM harniqo.deployment_preparation_hosts WHERE
      (login_role,organization_id,project_id,execution_target_id,platform_epoch)=
      ('harniqo_provisioner',${scope.organizationId},${scope.projectId},${scope.executionTargetId},${scope.platformEpoch})`.execute(tx)).rows.length,1);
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
  const connectors = new Map<string,HermesConnector>();
  const sessions = new Set<string>();
  const prompts: string[] = [];
  let missing = false, retired = 0;
  let branchRuntime: string | undefined;
  let worker: Awaited<ReturnType<typeof loadHermesWorker>> | undefined;

  const answer = 'reply from managed instance';
  let starts = 0;
  let cleanups = 0;
  const host: PreparationHost = {
    async prepareManagedHost(_profile, claim) {
      const { workspaceId, runtimeInstanceId, deploymentRevisionId } = claim.binding;
      const branch = runtimeInstanceId !== queued.runtime_instance_id;
      if (branch) assert.equal(runtimeInstanceId, branchRuntime);
      const port = branch ? 10078 : 10079;
      const stateDirectory = branch ? join(env.temp,'branch-ledger') : state;
      const workspaceDirectory = branch ? join(env.temp,'branch-workspace') : workspace;
      if (branch) {
        await Promise.all([stateDirectory,workspaceDirectory].map(dir=>mkdir(dir,{mode:0o700})));
        initializeConnectorState(stateDirectory);
      }
      const binding = { organizationId: scope.organizationId, projectId: scope.projectId, principalId: scope.principalId,
        workspaceId, runtimeInstanceId, deploymentRevisionId, configurationRevisionId: claim.configuration_revision_id,
        executionTargetId: scope.executionTargetId, budgetPolicyId: option.budget_policy_id as string,
        platformEpoch: scope.platformEpoch, harnessReleaseId: option.harness_release_id as string, instanceGeneration: 1 };
      const cert = await readFile(env.certPath);
      const connector = openHermesConnector({
        binding, stateDirectory, workspaceDirectory, maxOutputBytes: option.limits.max_output_bytes,
        tls: { cert, key: await readFile(env.keyPath), ca: cert }, controllerFingerprint256: new X509Certificate(cert).fingerprint256,
        authority: {
          ready: async () => true,
          configurationDigest: async () => published.configuration_sha256,
          authorize: async a => a.configurationSha256 === published.configuration_sha256 ? { expiresAt: Date.now()+20000 } : null,
          authorizeStop: async () => ({expiresAt: Date.now()+20000}), hasNativeSession: async () => !missing,
          retireUnstarted: async () => { retired++; return retired > 1; },
          confirmTerminal: async (_a, id) => ({nativeRunId:id, writerExited:true}),
          requestStop: async (_a, id) => ({nativeRunId:id, writerExited:true}),
        },
        hermes: {
          attach: async nativeSessionId => ({nativeSessionId}),
          start: async input => {
            prompts.push(input.text);
            starts++;
            sessions.add(input.nativeSessionId);
            return { nativeRunId:'run_' + randomBytes(16).toString('hex'), replayed:false };
          },
          inspect: async (nativeRunId,nativeSessionId) => starts===3 ? {nativeRunId,nativeSessionId,status:'failed'}
            : {nativeRunId,nativeSessionId,status:'completed',output:answer},
          readReply: async () => answer,
        },
      });
      connectors.set(runtimeInstanceId,connector);
      await new Promise<void>((resolve, reject) => {
        connector.server.once('error',reject);
        connector.server.listen(port, '127.0.0.1', resolve);
      });
      return { binding, origin: 'https://127.0.0.1:'+port, caFile: env.certPath, certFile: env.certPath, keyFile: env.keyPath };
    },
    async cleanupManagedHost(_profile, claim) {
      const id = claim.binding.runtimeInstanceId;
      await connectors.get(id)!.close();
      connectors.delete(id);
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
    const url = env.projectUrl + '/sessions/' + target.session_id + '/branches';
    const body = {source_run_id:run_id, include_prompt:false, summary:'managed instruction on branch', file_ids:[]};
    const key = randomUUID();
    await request(url,{...body,workspace_id:randomUUID()},400);
    await request(url,{...body,source_run_id:randomUUID()},404);
    await request(url.replace(scope.projectId,randomUUID()),body,403);
    const permissions = (submit:boolean,manage:boolean)=>sql`UPDATE harniqo.project_memberships SET
      can_submit=${submit},can_manage_deployments=${manage} WHERE (organization_id,project_id,principal_id)=
      (${scope.organizationId},${scope.projectId},${scope.principalId})`.execute(owner);
    await permissions(false,false);
    await request(url,body,403,key);
    await permissions(true,false);
    // The test host has no actual file transport. Exercise the file-enabled
    // grant and immutable subset in an isolated, rolled-back owner fixture.
    const rollback = new Error('end branch file fixture');
    await assert.rejects(owner.transaction().execute(async tx=>{
      const {organizationId:org,projectId:project,principalId:actor}=scope;
      await sql`SELECT set_config('app.organization_id',${org},true),set_config('app.principal_id',${actor},true)`.execute(tx);
      await sql`UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=${target.session_id}`.execute(tx);
      const files = [randomUUID(),randomUUID()];
      for (const [index,id] of files.entries()) {
        await sql`INSERT INTO harniqo.workbench_uploads(organization_id,project_id,principal_id,id,request_key,request_hash,
          filename,media_type,size_bytes,sha256,state,object_key,expires_at,verified_at)
          VALUES (${org},${project},${actor},${id},${randomUUID()},repeat('a',64),${id},'text/plain',1,repeat('b',64),
            'prepared',null,now()+interval '1 hour',null)`.execute(tx);
        const objectKey = ['harniqo',org,project,actor,id].join('/');
        await sql`INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,purpose,
          upload_id,filename,size_bytes,sha256,published_at)
          VALUES (${org},${project},${actor},${objectKey},'input',${id},${id},1,repeat('b',64),now())`.execute(tx);
        await sql`UPDATE harniqo.workbench_uploads SET state='ready',verified_at=now(),object_key=${objectKey} WHERE id=${id}`.execute(tx);
        await sql`INSERT INTO harniqo.input_snapshot_files(organization_id,project_id,principal_id,snapshot_id,file_id,ordinal)
          VALUES (${org},${project},${actor},${target.input_snapshot_id},${id},${index})`.execute(tx);
      }
      const transfer = async (ids:string[]) => (await sql<{receipt:{error?:string;session_id?:string}}>`
        SELECT harniqo.create_session_branch(${project},${target.session_id},${scope.platformEpoch},${randomUUID()},
          ${JSON.stringify({...body,file_ids:ids})}::jsonb) AS receipt`.execute(tx)).rows[0]!.receipt;
      assert.equal((await transfer([randomUUID()])).error,'VALIDATION_FAILED');
      const result = await transfer(files.slice(1));
      assert.ok(result.session_id,result.error);
      const chosen = await sql<{file_id:string}>`SELECT f.file_id FROM harniqo.input_snapshot_files f
        JOIN harniqo.session_branches b ON f.snapshot_id=b.transfer_snapshot_id WHERE b.session_id=${result.session_id}`.execute(tx);
      assert.deepEqual(chosen.rows,[{file_id:files[1]}]);
      throw rollback;
    }),error=>error===rollback);
    const [child,replay] = await Promise.all([request(url,body,200,key),request(url,body,200,key)]);
    assert.deepEqual(child,replay);
    await request(url,{...body,include_prompt:true},409,key);
    assert.notEqual(child.session_id,target.session_id);
    const childUrl = env.projectUrl + '/sessions/' + child.session_id;
    const detail = await request(childUrl+'/branch');
    assert.equal(detail.source_prompt,null);
    assert.equal(detail.transfer,null);
    assert.equal(detail.summary,body.summary);
    assert.equal(detail.has_runs,false);
    assert.equal(detail.target.can_submit,false);
    assert.equal(detail.branch.source_session_id,target.session_id);
    assert.equal(detail.branch.source_run_id,run_id);
    assert.equal(detail.branch.preparation.state,'queued');
    branchRuntime = detail.branch.preparation.runtime_instance_id;
    assert.notEqual(branchRuntime,queued.runtime_instance_id);
    assert.notEqual(detail.workspace_id,(await sql<{workspace_id:string}>`SELECT workspace_id FROM harniqo.run_targets WHERE session_id=${target.session_id}`.execute(owner)).rows[0]!.workspace_id);
    assert.deepEqual(await request(base+'/branches'),{branches:[detail.branch],next_cursor:null});
    await request(childUrl.replace(scope.projectId,randomUUID())+'/branch',undefined,403);
    assert.equal(await reconcileOnePreparation(pool,scope,host,'fixture',registry,AbortSignal.timeout(12000),50),true);
    const ready = await request(childUrl+'/branch');
    assert.equal(ready.branch.preparation.state,'ready',ready.branch.preparation.diagnostic_code);
    assert.equal(ready.target.can_submit,true);
    assert.equal(starts,1,'creating a branch must never issue a command');
    const sent = await request(childUrl+'/runs',{
      deployment_revision_id:ready.target.deployment_revision_id,configuration_revision_id:ready.target.configuration_revision_id,
      budget_policy_id:ready.target.budget_policy_id,input_snapshot_id:ready.target.input_snapshot_id,
      prompt:ready.summary,required_capabilities:[],
    },202);
    const end = Date.now()+7000;
    for (;;) {
      const state = await request(env.projectUrl+'/runs/'+sent.run_id+'?include_output=true');
      if (state.run.state==='succeeded') {
        assert.equal(state.output.text,answer);
        break;
      }
      assert.ok(Date.now()<end && !['failed','cancelled'].includes(state.run.state),'branch Run state: '+state.run.state);
      await delay(50);
    }
    assert.equal(starts,2);
    assert.equal(sessions.size,2);
    assert.match(prompts[0]!,/managed instruction/u);
    assert.doesNotMatch(prompts[0]!,/on branch/u);
    assert.match(prompts[1]!,/managed instruction on branch/u);
    assert.equal((await request(childUrl+'/branch')).has_runs,true);
    const tasksUrl = new URL('/v1/workbench/tasks',env.projectUrl).href;
    const tasks = async (etag?:string) => {
      const response = await fetch(tasksUrl,{headers:{authorization:'Bearer '+env.token,...(etag && {'if-none-match':etag})},
        redirect:'error',signal:AbortSignal.timeout(5000)});
      assert.equal(response.status,200);
      const {items} = await response.json() as {items:{id:string;preparation_id?:string}[]};
      const preparation = (id:string) => {
        const row = items.find(item=>item.id===id);
        assert.ok(row);
        return row.preparation_id;
      };
      return {tag:response.headers.get('etag')!,parent:preparation(run_id),child:preparation(sent.run_id)};
    };
    const reader = await tasks();
    assert.equal(reader.parent,undefined);
    assert.equal(reader.child,undefined);
    await permissions(true,true);
    const prep = ready.branch.preparation;
    const manager = await tasks(reader.tag);
    assert.equal(manager.parent,queued.preparation_id);
    assert.equal(manager.child,prep.preparation_id);
    await request(base+'/preparations/'+prep.preparation_id+'/cleanup',{expected_revision:prep.revision});
    assert.equal(await reconcileOnePreparation(pool,scope,host,'fixture',registry,AbortSignal.timeout(3000),50),true);
    const cleaned = await tasks(manager.tag);
    assert.equal(cleaned.parent,queued.preparation_id);
    assert.equal(cleaned.child,undefined);
    assert.equal((await request(childUrl+'/branch')).target.can_submit,false);
    assert.deepEqual((await request(catalogUrl)).deployments,[target]);
    const submit = {deployment_revision_id:target.deployment_revision_id,configuration_revision_id:target.configuration_revision_id,
      budget_policy_id:target.budget_policy_id,input_snapshot_id:target.input_snapshot_id,
      prompt:'explicit retry fixture',required_capabilities:[]};
    const failed = await request(env.projectUrl+'/sessions/'+target.session_id+'/runs',submit,202);
    const waitTerminal = async (id:string) => {
      const until=Date.now()+8000;
      for (;;) {
        const snapshot=await request(env.projectUrl+'/runs/'+id+'?include_prompt=true&include_output=true');
        if (snapshot.run.ended_at) return snapshot;
        assert.ok(Date.now()<until,'recovery state '+snapshot.run.state);
        await delay(50);
      }
    };
    const prior=await waitTerminal(failed.run_id);
    assert.equal(prior.run.state,'failed');
    assert.equal(prior.recovery.category,'execution');
    assert.equal(prior.recovery.can_rerun,true);
    const retryUrl=env.projectUrl+'/runs/'+failed.run_id+'/rerun';
    const command={expected_run_revision:prior.run.revision,acknowledge_side_effects:true};
    const retryKey='rerun:'+failed.run_id+':'+prior.run.revision;
    await request(retryUrl,{...command,acknowledge_side_effects:false},400);
    await request(retryUrl,{...command,prompt:'override'},400);
    await request(retryUrl,{...command,expected_run_revision:prior.run.revision+1},409);
    await permissions(false,false);
    await request(retryUrl,command,403);
    await permissions(true,true);
    assert.equal(starts,3);
    if (env.desktopRerun) await env.desktopRerun(failed.run_id,prior.run.revision,retryKey);
    const [receipt,again] = await Promise.all([request(retryUrl,command,202,retryKey),request(retryUrl,command,202,retryKey)]);
    assert.deepEqual(receipt,again);
    await request(retryUrl,command,409);
    const successor=await waitTerminal(receipt.run_id);
    assert.equal(successor.run.state,'succeeded');
    assert.equal(successor.prompt,submit.prompt);
    assert.equal(successor.run.input_snapshot_id,prior.run.input_snapshot_id);
    assert.equal(successor.recovery.previous_run_id,failed.run_id);
    assert.notEqual(successor.execution.attempt_id,prior.execution.attempt_id);
    const saved=await waitTerminal(failed.run_id);
    assert.deepEqual(saved.run,prior.run);
    assert.equal(saved.recovery.next_run_id,receipt.run_id);
    assert.equal(saved.recovery.can_rerun,false);
    assert.deepEqual(await request(retryUrl,command,202,retryKey),receipt);
    assert.equal(starts,4);
    console.log(JSON.stringify({scope:'M3-07 rerun',desktop:!!env.desktopRerun,newStarts:starts-3,
      distinctAttempt:true,originalPreserved:true,concurrentReceipt:true,otherKey:409}));
    // A missing native continuation cannot become a replacement conversation.
    // The first retirement proof is unavailable. Only the retry can release it.
    missing = true;
    const refused = await request(env.projectUrl+'/sessions/'+target.session_id+'/runs',{
      deployment_revision_id:target.deployment_revision_id,configuration_revision_id:target.configuration_revision_id,
      budget_policy_id:target.budget_policy_id,input_snapshot_id:target.input_snapshot_id,
      prompt:'must not start a replacement session',required_capabilities:[],
    },202);
    const refusalDeadline = Date.now()+9000;
    for (;;) {
      const state = await request(env.projectUrl+'/runs/'+refused.run_id+'?include_output=true');
      if (state.run.state==='failed') {
        assert.equal(state.continuation_refusal,'native_session_unavailable');
        assert.equal(state.recovery.can_rerun,false);
        assert.equal(state.recovery.category,'continuation');
        assert.equal(state.run.active_attempt_id,null);
        assert.equal(state.run.native_session,null);
        assert.equal(state.output.text,'');
        break;
      }
      assert.ok(Date.now()<refusalDeadline && state.run.state!=='succeeded','refusal state: '+state.run.state);
      await delay(75);
    }
    assert.equal(retired,2);
    assert.equal(starts,4);
    const accepted = await request(operation+'/cleanup', { expected_revision: prepared.revision });
    assert.equal(accepted.state,'cleanup_queued');
    assert.equal(await reconcileOnePreparation(pool,scope,host,'fixture',registry,AbortSignal.timeout(3000),50),true);
    assert.equal((await request(operation)).state,'cleaned');
    assert.equal(cleanups,2);
    assert.deepEqual(await readManagedTargets(registry), []);
    assert.deepEqual((await readdir(join(registry, 'retired'))).sort(), [queued.runtime_instance_id,branchRuntime].sort());
    assert.deepEqual(await request(catalogUrl), { deployments: [] });
    assert.equal((await request(runUrl)).output.text, answer);
    await verifyManagedVm(owner,scope,pool,registry,request,base,catalogUrl,env);
  } finally {
    await worker?.stop();
    await Promise.all([...connectors.values()].map(c=>c.close()));
    await pool.end();
  }
}

// Exercise the desktop's existing management endpoints with the VM transport.
// Host disk operations are controlled here. Placement, offers, permissions,
// lease fencing, catalog visibility and cleanup are real PostgreSQL operations.
async function verifyManagedVm(owner: Kysely<unknown>, scope: Scope, pool: Pool, registry: string,
  request: (url:string,body?:object,expected?:number)=>Promise<any>, base: string, catalog: string, env: Environment) {
  const {organizationId:org, projectId:project, executionTargetId:target, platformEpoch:epoch}=scope;
  const {published}=await request(base+'/configuration');
  const runner=randomUUID(), issuer='4'.repeat(64), policy='e'.repeat(64), fp=randomBytes(32).toString('hex');
  await sql`INSERT INTO harniqo.runner_registrations(runner_id,organization_id,project_id,execution_target_id,pool_id,
    platform_epoch,max_capacity,token_hash,fingerprint,certificate_pem,certificate_expires_at,last_request,last_csr_hash,
    build_id,policy_hash,capacity,heartbeat_until)
    VALUES(${runner},${org},${project},${target},gen_random_uuid(),${epoch},1,${randomBytes(32).toString('hex')},${fp},
    'controlled',now()+interval '1 hour',gen_random_uuid(),${policy},'fixture',${policy},1,now()+interval '2 minutes')`.execute(owner);
  const pins={runner_id:runner,slots:1,model_limits:{max_requests:12,max_request_tokens:512,max_output_tokens:2048,
    max_input_tokens:8192,max_tool_steps:7},base_sha256:'a'.repeat(64),base_manifest_sha256:'b'.repeat(64),
    adapter_sha256:'c'.repeat(64),image_digest:published.option.image_digest,issuer_id:issuer,recovery_generation:1};
  const invalid={...pins,model_limits:{...pins.model_limits,max_tool_steps:0}};
  await assert.rejects(sql`SELECT harniqo.register_vm_preparer(${JSON.stringify(invalid)}::jsonb)`.execute(owner),{code:'22023'});
  await sql`SELECT harniqo.register_vm_preparer(${JSON.stringify(pins)}::jsonb)`.execute(owner);
  await assert.rejects(pool.query('SELECT harniqo.register_vm_preparer($1)',[pins]),{code:'42501'});
  // An unused VM slot can verify the draft before provisioning. The dedicated
  // host and a gateway with another Runner ID must both leave it unclaimed.
  const config=base+'/configuration';
  const {revision}=await request(config);
  const saved=await fetch(config+'/draft',{method:'PUT',headers:{authorization:'Bearer '+env.token,
    'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify({
      option_id:published.option.option_id,expected_revision:revision}),redirect:'error',signal:AbortSignal.timeout(5000)});
  assert.equal(saved.status,200);
  const body={option_id:published.option.option_id,expected_revision:revision+1};
  const providerTokenFile=join(env.temp,'gateway-probe-token');
  const gatewayDb=new Pool({connectionString:env.gatewayUrl.href,max:1});
  const resolve=gatewayProvider([{providerTokenFile,providerBase:'https://provider.test:10074/v1',
    endpointRef:published.option.endpoint_ref,secretRef:published.option.secret_ref}]);
  try {
    const ca=await readFile(env.certPath);
    const signal=AbortSignal.timeout(10000);
    for (const token of ['alias-fixture','model-fixture']) {
      await writeFile(providerTokenFile,token,{mode:0o600});
      const pending=await request(config+'/checks',body);
      assert.equal(pending.status,'pending');
      assert.equal(await reconcileModelCheck(pool,scope,resolve,signal),false);
      assert.equal(await reconcileModelCheck(gatewayDb,{runnerId:randomUUID()},resolve,signal),false);
      assert.equal(await reconcileModelCheck(gatewayDb,{runnerId:runner},resolve,signal,
        (job,provider,confirm,abort)=>checkModel(job,provider,confirm,abort,{ca,privateAddressExceptions:['127.0.0.1'],
          resolve:async()=>[{address:'127.0.0.1',family:4}]})),true);
      const result=await request(config);
      assert.equal(result.model_check.id,pending.id);
      assert.equal(result.model_check.status,token==='alias-fixture'?'model_mismatch':'passed');
      if (token==='alias-fixture') assert.equal((await request(config+'/revisions',
        {expected_revision:body.expected_revision},409)).code,'MODEL_CHECK_REQUIRED');
    }
  } finally { await gatewayDb.end(); }
  const create=()=>request(base+'/preparations',{principal_id:scope.principalId,deployment_revision_id:published.deployment_revision_id});
  const item=await create(), url=base+'/preparations/'+item.preparation_id;
  const claim=async ()=>(await pool.query('SELECT harniqo.claim_preparation($1,$2,$3,$4) AS value',[org,project,target,epoch])).rows[0].value;
  const advance=async (token:string,action:string)=>(await pool.query('SELECT harniqo.advance_preparation($1,$2,$3,NULL) AS value',
    [item.preparation_id,token,action])).rows[0].value;
  const first=await claim();
  assert.equal(first.vm.slot,1);
  assert.equal(first.vm.base_sha256,pins.base_sha256);
  assert.equal(first.vm.resource_id,item.preparation_id);
  assert.equal(await advance(first.lease_token,'bind'),false,'no dedicated worker fallback');
  await sql`UPDATE harniqo.deployment_preparations SET lease_until=now()-interval '1 second' WHERE preparation_id=${item.preparation_id}`.execute(owner);
  const next=await claim();
  assert.deepEqual(next.vm,first.vm);
  const seal='5'.repeat(64);
  const receipt={resource_id:first.vm.resource_id,workspace_id:first.binding.workspaceId,configuration_sha256:seal,
    base_sha256:pins.base_sha256,base_manifest_sha256:pins.base_manifest_sha256,adapter_sha256:pins.adapter_sha256,
    image_id:pins.image_digest,template_id:first.vm.template_id};
  const bind=async (token:string,value:object)=>(await pool.query('SELECT harniqo.bind_prepared_vm($1,$2,$3) AS value',
    [item.preparation_id,token,value])).rows[0].value;
  assert.equal(await bind(first.lease_token,receipt),false);
  for (const drift of [{resource_id:randomUUID()},{base_sha256:'0'.repeat(64)},{workspace_id:randomUUID()}])
    assert.equal(await bind(next.lease_token,{...receipt,...drift}),false);
  const installation={job_id:randomUUID(),workspace_id:receipt.workspace_id,backup_sha256:'9'.repeat(64)};
  assert.equal(await bind(next.lease_token,{...receipt,installation}),false);
  await sql`UPDATE harniqo.deployment_preparations SET installation=${JSON.stringify(installation)}::jsonb
    WHERE preparation_id=${item.preparation_id}`.execute(owner);
  assert.equal(await bind(next.lease_token,receipt),false,'old host must not attach an empty VM');
  assert.equal(await bind(next.lease_token,{...receipt,installation:{...installation,job_id:randomUUID()}}),false);
  assert.equal(await bind(next.lease_token,{...receipt,installation}),true);
  assert.equal(await bind(next.lease_token,{...receipt,installation}),true);
  const gateway=await sql`SELECT max_requests,max_request_tokens,max_output_tokens,max_input_tokens,max_tool_steps
    FROM harniqo.workspace_model_gateways WHERE resource_id=${first.vm.resource_id}`.execute(owner);
  assert.deepEqual(gateway.rows,[pins.model_limits]);
  assert.equal((await request(url)).state,'awaiting_binding');
  assert.equal(await advance(next.lease_token,'ready'),false);
  const offer=async (digest:string, runtime=item.runtime_instance_id, vm=first.vm)=>sql`SELECT harniqo.claim_runner_assignment(${fp},${epoch},'fixture',${policy},gen_random_uuid(),
    ${JSON.stringify([{runtime_instance_id:runtime,configuration_sha256:published.configuration_sha256,
      vm_slot:{resource_id:vm.resource_id,template_id:vm.template_id,configuration_sha256:digest}}])}::jsonb,
      ARRAY[${issuer}])`.execute(owner);
  await offer('6'.repeat(64));
  assert.equal(await advance(next.lease_token,'ready'),false);
  await offer(seal);
  assert.deepEqual(await request(catalog),{deployments:[]},'the lease holder must commit ready first');
  assert.equal(await advance(next.lease_token,'ready'),true);
  const prepared=await request(url);
  assert.equal(prepared.state,'ready');
  assert.equal((await request(catalog)).deployments[0].session_id,first.binding.sessionId);
  assert.deepEqual(await readManagedTargets(registry),[]);
  assert.equal((await request(url+'/cleanup',{expected_revision:prepared.revision})).state,'cleanup_queued');
  assert.deepEqual(await request(catalog),{deployments:[]});
  // While the first host cleanup is still outstanding another member cannot
  // receive its slot. A retried request gets a fresh identity after the ACK.
  const member=randomUUID();
  await sql`INSERT INTO harniqo.project_memberships VALUES (${org},${project},${member},true,true,false)`.execute(owner);
  await sql`INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,
    deployment_id,deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id)
    VALUES(${org},${project},${member},gen_random_uuid(),gen_random_uuid(),${scope.deploymentId},'VM fixture',
      gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),${published.option.budget_policy_id},${target})`.execute(owner);
  const second=await request(base+'/preparations',{principal_id:member,deployment_revision_id:published.deployment_revision_id});
  const again=base+'/preparations/'+second.preparation_id;
  let cleaned=0;
  const host: PreparationHost={
    async prepareManagedHost(){ throw Error('unexpected dedicated preparation'); },
    async cleanupManagedHost(){ throw Error('unexpected dedicated cleanup'); },
    async cleanupManagedVm(_file,job) {
      if (cleaned===0) {
        assert.deepEqual(job.vm,first.vm);
        assert.equal(await claim(),null);
      }
      assert.ok(!('lease_token' in job));
      cleaned++;
    },
  };
  const reconcile=()=>reconcileOnePreparation(pool,scope,host,'fixture',registry,AbortSignal.timeout(4000),50);
  assert.equal(await reconcile(),true);
  assert.equal(cleaned,1);
  assert.equal((await request(url)).state,'cleaned');
  const full=await request(again);
  assert.equal(full.state,'failed');
  assert.equal(full.diagnostic_code,'capacity_unavailable');
  await request(again+'/retry',{expected_revision:full.revision});
  let preparedTwice=false;
  host.prepareManagedVm=async (_file,job)=>{
    assert.ok(!('lease_token' in job));
    assert.equal(job.vm.slot,first.vm.slot);
    assert.notEqual(job.vm.resource_id,first.vm.resource_id);
    assert.notEqual(job.binding.workspaceId,first.binding.workspaceId);
    preparedTwice=true;
    return {...receipt,workspace_id:job.binding.workspaceId,resource_id:job.vm.resource_id,template_id:job.vm.template_id};
  };
  const pending=reconcile();
  try {
    const until=Date.now()+3500;
    while ((await request(again)).state!=='awaiting_binding') {
      assert.ok(Date.now()<until,'VM preparation should reach binding');
      await delay(40);
    }
    await offer(seal,second.runtime_instance_id,{resource_id:second.preparation_id,template_id:'managed-'+second.preparation_id});
  } finally { await pending; }
  assert.ok(preparedTwice);
  const nextReady=await request(again);
  assert.equal(nextReady.state,'ready');
  await request(again+'/cleanup',{expected_revision:nextReady.revision});
  assert.equal(await reconcile(),true);
  assert.equal(cleaned,2);
  assert.equal((await request(again)).state,'cleaned');
}
