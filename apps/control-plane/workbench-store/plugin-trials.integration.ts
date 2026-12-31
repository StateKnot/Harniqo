import assert from 'node:assert/strict';
import {randomUUID,createHash,X509Certificate} from 'node:crypto';
import {Client,Pool} from 'pg';
import type {Kysely} from 'kysely';
import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {targetFixture,publishTarget,type DedicatedEnvironment} from '../workbench-worker/dedicated-fixture.integration.ts';
import {withOpenClawBranch} from '../workbench-worker/openclaw.integration.ts';
import {databaseConnectionString} from '../workbench-runtime.ts';
import {model} from '../../runner/hermes-connector/openclaw.fixture.ts';
import {PluginAdapter} from '../../../packages/adapters/plugin/adapter.ts';
import {externalPlugin} from '../../runner/hermes-connector/external-plugin.ts';
import {initializeConnectorState,openHermesConnector} from '../../runner/hermes-connector/index.ts';
import type {WorkerTarget} from '../workbench-worker/managed-targets.ts';
import {prepareTextGrader} from './verification.integration.ts';
import type {Experiment,ExperimentReport,ExperimentProgress,ExperimentManifest,ExperimentDraft,ComparisonPlan,ComparisonProgress,ComparisonRun} from '@harniqo/client/runtime';
import type {ComparisonReport,WorkspaceAvailability} from '@harniqo/client/runtime';
import type {InstalledPair} from '../workbench-access/installed-pair.integration.ts';

const testPlugin='plugin-mixed-test';
const testManifest={schema:1,id:testPlugin,version:'1.0.0',protocol:'dify-stream',path:'/ask',health:'/health'};
const prompt='Return the sum of 17 and 8 as digits.';
type Target=ReturnType<typeof targetFixture>;
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');

async function checkDispatchWait(db:Client,env:DedicatedEnvironment,project:string,run:string) {
  const {organizationId:org,principalId:principal}=env;
  const scope=async(client:Client,ids:string[])=>client.query(`SELECT set_config('app.organization_id',$1,true),
    set_config('app.project_id',$2,true),set_config('app.principal_id',$3,true)`,ids);
  const waiting=async(client:Client)=>(await client.query(
    'SELECT harniqo.worker_waiting_for_harbor($1) AS waiting',[run])).rows[0].waiting;
  const worker=new Client({connectionString:await databaseConnectionString(env.workerDatabase)});
  await worker.connect();
  try {
    await worker.query('BEGIN');
    await scope(worker,[org,project,principal]);
    assert.equal(await waiting(worker),true);
    for(const ids of [[randomUUID(),project,principal],[org,randomUUID(),principal],[org,project,randomUUID()]]) {
      await scope(worker,ids);
      assert.equal(await waiting(worker),false);
    }
    await scope(worker,[org,project,principal]);
    await assert.rejects(worker.query('SELECT * FROM harniqo.harbor_exchanges WHERE run_id=$1',[run]),{code:'42501'});
  } finally {await worker.end();}

  // Both conditions must bring the Run back into recovery. Roll back the
  // changes so the same unissued Run can resume on a fresh worker.
  await db.query('BEGIN');
  try {
    await scope(db,[org,project,principal]);
    assert.equal(await waiting(db),true);
    await db.query('SAVEPOINT before_revocation');
    await db.query(`UPDATE harniqo.project_memberships SET can_submit=false
      WHERE (organization_id,project_id,principal_id)=($1,$2,$3)`,[org,project,principal]);
    assert.equal(await waiting(db),false);
    await db.query('ROLLBACK TO before_revocation');
    assert.equal(await waiting(db),true);
    await db.query(`INSERT INTO harniqo.commands(organization_id,project_id,principal_id,id,operation,idempotency_key,
      canonical_request_sha256,state,resource_id,created_at)
      VALUES($1,$2,$3,gen_random_uuid(),'request_stop',$4,$5,'accepted',$6,now())`,[org,project,principal,randomUUID(),sha('stop'),run]);
    assert.equal(await waiting(db),false);
  } finally {await db.query('ROLLBACK');}
}

export type MixedDesktopPhase={project:string} & (
  {id:string;previewRunId:string}
  |{draft:Omit<ExperimentDraft,'experiment_id'>;output:string}
  |{id:string;wideIds:string[]}
  |{id:string;command:{sha256:string;revision:number;action:'start'}}
  |{id:string;prompt:string;branches:string[]}
);
export async function publishPluginPair(owner:Kysely<unknown>,env:DedicatedEnvironment,plugin:InstalledPair['plugin']|typeof testPlugin,stage=false) {
  const native=targetFixture(env),external=targetFixture(env);
  const project=native.projectId;
  external.b.projectId=external.projectId=project;
  external.b.budgetPolicyId=native.b.budgetPolicyId;
  await publishTarget(owner,env,native,{harness:'openclaw',approval:false});
  await publishTarget(owner,env,external,{harness:plugin,external:true,sharedProject:true,stage});
  const catalog=await env.http('/v1/workbench/deployments?include_history=true',env.bearer);
  assert.equal(catalog.status,200);
  const {deployments}=await catalog.json() as {deployments:{id:string;handoff_mode:string}[]};
  for (const root of [native,external]) {
    assert.equal(deployments.find(d=>d.id===root.deployment)?.handoff_mode,'fresh');
  }
  return {native,external,project};
}

async function verifyPluginConnection(db:Client,env:DedicatedEnvironment,target:Target) {
  const {bearer,other,http,organizationId,principalId}=env;
  const {projectId,deployment,b}=target;
  const directory='/v1/organizations/'+organizationId+'/projects/'+projectId+'/deployments';
  const path=directory+'/'+deployment;
  const put=(change:object,key=randomUUID(),token=bearer,url=path)=>http(url+'/admission',token,change,key);
  const grant=(allow:boolean)=>db.query(
    'UPDATE harniqo.project_memberships SET can_manage_deployments=$3 WHERE project_id=$1 AND principal_id=$2',
    [projectId,principalId,allow]);
  const lease=(on:boolean)=>db.query(
    "UPDATE harniqo.hermes_execution_bindings SET ready_until=now() + ($2 * interval '1 minute') WHERE runtime_instance_id=$1",
    [b.runtimeInstanceId,on?1:-1]);
  const read=async()=>{
    const res=await http(path+'/lifecycle?include_connection=true',bearer);
    assert.equal(res.status,200);
    return await res.json() as {external_release_id:string;connection:{pending:boolean;status:string}};
  };
  const resume={mode:'accepting',expected_revision:2};
  assert.equal((await http(path+'/lifecycle?include_connection=true',bearer)).status,403);
  await grant(true);
  try {
    const listed=await (await http(directory,bearer)).json() as {deployments:{deployment_id:string}[]};
    assert.partialDeepStrictEqual(listed.deployments.find(d=>d.deployment_id===deployment),
      {mode:'draining',revision:2,connection_pending:true});
    const state=await read();
    const {manageRuntime}=await import(new URL('../../../deploy/workbench/runtime-catalog.mjs',import.meta.url).href);
    const pin=[organizationId,projectId,target.sid,b.deploymentRevisionId,state.external_release_id];
    const stage=()=>manageRuntime(db,['stage-external',...pin]);
    assert.equal((await stage()).connection_pending,true);
    await assert.rejects(manageRuntime(db,['connect-external',...pin]),/INVALID_EXTERNAL_BINDING/);
    assert.partialDeepStrictEqual(state,{kind:'external',connection:{
      harness:testPlugin,pending:true,status:'offline',assigned_to_me:true,missing:[]}});
    const accept={...resume,connect_release_id:state.external_release_id};
    assert.equal((await put(accept,randomUUID(),other)).status,403);
    assert.equal((await put(accept,randomUUID(),bearer,path.replace(projectId,randomUUID()))).status,403);
    assert.equal((await put(accept)).status,409,'a connection needs a live worker');
    await lease(true);
    assert.equal((await read()).connection.status,'ready');
    await lease(false);
    assert.equal((await put(accept)).status,409,'an expired heartbeat invalidates a previous ready preview');
    await lease(true);
    const requireApproval=(on:boolean)=>db.query(
      'UPDATE harniqo.deployment_admissions SET required_features=$2 WHERE deployment_id=$1',
      [deployment,on?['tool_approval']:[]]);
    await requireApproval(true);
    assert.partialDeepStrictEqual((await read()).connection,{status:'incompatible',missing:['tool_approval']});
    assert.equal((await put(accept)).status,422);
    await requireApproval(false);
    assert.equal((await put(resume)).status,409,'resume cannot confirm a pending connection');
    assert.equal((await put({...accept,connect_release_id:randomUUID()})).status,409);
    assert.equal((await put({...accept,mode:'draining'})).status,400);
    const visible=async()=>((await (await http('/v1/workbench/deployments?include_history=true',bearer)).json()) as
      {deployments:{id:string;can_submit:boolean}[]}).deployments.find(d=>d.id===deployment)?.can_submit;
    assert.equal(await visible(),false);
    const key=randomUUID();
    for (const result of await Promise.all([put(accept,key),put(accept,key)])) {
      assert.equal(result.status,200);
      assert.deepEqual(await result.json(),{deployment_id:deployment,can_manage:true,mode:'accepting',revision:3});
    }
    assert.equal((await stage()).connection_pending,false,'registration retries never pause a confirmed deployment');
    assert.equal((await read()).connection.pending,false);
    assert.equal(await visible(),true);
    assert.equal((await put(resume,key)).status,409);
    assert.equal((await put(accept)).status,409);
    await grant(false);
    assert.equal((await put(accept,key)).status,403);
  } finally {
    await grant(false);
    await lease(false);
  }
}

export async function verifyPluginTrials(owner:Kysely<unknown>,env:DedicatedEnvironment,runnerUrl:URL,
  client?:((phase:MixedDesktopPhase)=>Promise<void>)|InstalledPair) {
  const desktop=typeof client==='function'?client:undefined;
  const installed=typeof client==='object'?client:undefined;
  const plugin=installed?.plugin??testPlugin;
  const {organizationId:org,principalId,bearer,other,http}=env;
  const {native,external,project}=await publishPluginPair(owner,env,plugin,!client);
  const {manageRuntime}=await import(new URL('../../../deploy/workbench/runtime-catalog.mjs',import.meta.url).href);
  const db=new Client({connectionString:env.ownerUrl.href});
  await db.connect();
  const runner=new Pool({connectionString:runnerUrl.href});
  const profile={model,endpoint_ref:randomUUID(),limits:{vcpus:1,memory_mib:1024,disk_mib:8192,wall_time_seconds:60,max_output_bytes:2000},
    environment_sha256:sha('environment'),network_sha256:sha('network'),parameters_sha256:sha('parameters'),
    tool_policy:{read_inputs:false,write_output:'disabled',clarify:false},memory_policy:'disabled'};
  async function slot(root:Target,port?:number) {
    const isPlugin=port!==undefined;
    const harness=isPlugin?plugin:'openclaw';
    const release=(await db.query('SELECT release_id FROM harniqo.'+(isPlugin?'external_deployments':'legacy_runtime_links')+
      ' WHERE session_id=$1',[root.sid])).rows[0].release_id;
    await manageRuntime(db,['pin-comparison',org,project,root.sid,root.b.configurationRevisionId,release,'/profile'],
      async()=>JSON.stringify(profile));
    const {instanceGeneration:_,...binding}=root.b;
    const p={...binding,sessionId:randomUUID(),workspaceId:randomUUID(),runtimeInstanceId:randomUUID(),
      inputSnapshotId:randomUUID(),deploymentId:root.deployment,name:'isolated',harness};
    if(isPlugin) {
      const proof={rootWorkspace:binding.workspaceId,rootInstance:binding.runtimeInstanceId,
        rootOrigin:sha('interactive'),origin:sha('http://127.0.0.1:'+port),manifest:installed?.manifestSha??sha(JSON.stringify(testManifest))};
      const add=(child:object,claim:object,policy:object=profile)=>db.query(
        'SELECT harniqo.add_plugin_worker($1,$2,$3,$4,$5) AS id',[root.sid,release,policy,child,claim]);
      assert.equal((await add(p,proof)).rows[0].id,p.sessionId);
      assert.equal((await add(p,proof)).rows[0].id,p.sessionId);
      await assert.rejects(add({...p,projectId:randomUUID()},proof),/SOURCE_MISMATCH/);
      await assert.rejects(add({...p,principalId:randomUUID()},proof),/SOURCE_MISMATCH/);
      await assert.rejects(add(p,proof,{...profile,model:'changed'}),/SOURCE_MISMATCH/);
      await assert.rejects(add(p,{...proof,rootInstance:randomUUID()}),/BINDING_MISMATCH/);
      await assert.rejects(add(p,{...proof,origin:proof.rootOrigin}),/ISOLATION/);
      await assert.rejects(add(p,{...proof,manifest:sha('changed')}),/SLOT_CONFLICT/);
      const another={...p,sessionId:randomUUID(),workspaceId:randomUUID(),inputSnapshotId:randomUUID(),runtimeInstanceId:randomUUID()};
      await assert.rejects(add(another,proof),/SLOT_CONFLICT/);
      await assert.rejects(db.query('INSERT INTO harniqo.legacy_runtime_links VALUES($1,$2,$3)',
        [p.sessionId,p.deploymentRevisionId,release]),/EXTERNAL_CONNECTION_ONLY/);
    } else {
      const seed={profile:p,identities:[{issuer:'https://example.invalid',subject:'tester',principalId,canRead:true,canSubmit:true}],
        budget:{organizationRunLimit:3,projectRunLimit:3,concurrentLimit:1}};
      await manageRuntime(db,['add-comparison-worker',root.sid,release,'/profile','/seed'],
        async(path:string)=>JSON.stringify(path==='/profile'?profile:seed));
    }
    return {...root,sid:p.sessionId,b:{...root.b,workspaceId:p.workspaceId,runtimeInstanceId:p.runtimeInstanceId,
      inputSnapshotId:p.inputSnapshotId}};
  }
  try {
    if(!client) await verifyPluginConnection(db,env,external);
    const pluginSlot=await slot(external,10092);
    const nativeSlot=await slot(native);
    const path='/v1/organizations/'+org+'/projects/'+project;
    const session_ids=[native.sid,external.sid];
    const read=async<T>(url:string,body?:object)=>{
      const res=await http(path+url,bearer,body,body?randomUUID():undefined);
      assert.equal(res.status,200,await res.clone().text());
      return await res.json() as T;
    };
    const comparison={session_ids,mode:'configuration',prompt,concurrency:1,input_snapshot_id:null,require_approval:false};
    const plan=await read<ComparisonPlan>('/comparisons/preview',comparison);
    assert.deepEqual(plan.blockers,[]);
    const availability='/execution-workspaces/preview';
    const pins=plan.candidates.map(({session_id,release_id,deployment_revision_id,configuration_revision_id,configuration_sha256})=>
      ({session_id,release_id,deployment_revision_id,configuration_revision_id,configuration_sha256}));
    const query={platform_epoch:env.epoch,candidates:pins};
    const capacity=async()=> (await read<WorkspaceAvailability>(availability,query)).items;
    const preview=(body:object,token=bearer,base=path)=>http(base+availability,token,body,randomUUID());
    assert.equal((await preview(query,other)).status,403);
    assert.equal((await preview(query,bearer,path.replace(project,randomUUID()))).status,403);
    assert.equal((await preview({...query,platform_epoch:randomUUID()})).status,409);
    assert.equal((await preview({...query,candidates:[pins[0],{...pins[1],session_id:pins[0]!.session_id}]})).status,400);
    assert.equal((await preview({...query,candidates:[{...pins[0],session_id:pluginSlot.sid}]})).status,404);
    const empty=session_ids.map(session_id=>({session_id,mode:'dedicated',ready:0,files_ready:0}));
    assert.deepEqual(await capacity(),empty);
    const stale=await read<WorkspaceAvailability>(availability,{...query,candidates:[{...pins[1],release_id:randomUUID()}]});
    assert.deepEqual(stale.items,[{session_id:external.sid,mode:'unavailable'}]);
    assert.deepEqual(plan.candidates.map(c=>c.harness),['openclaw',plugin]);
    assert.deepEqual(plan.candidates[1]!.capabilities,['new_session']);
    assert.ok((await read<ComparisonPlan>('/comparisons/preview',{...comparison,mode:'harness'})).blockers.includes('conditions'));
    assert.ok((await read<ComparisonPlan>('/comparisons/preview',{...comparison,require_approval:true})).blockers.includes('approval'));
    assert.equal((await http(path+'/comparisons/preview',other,comparison,randomUUID())).status,403);
    const dataset={name:'Mixed text',license:'MIT',confidential:true,tasks:[{
      id:'sum',prompt,success_condition:'Exact result',files:[],require_approval:false,
      verifier:{kind:'exact_text',expected:'25'},
    }]};
    assert.equal((await http(path+'/datasets/preview',bearer,dataset,randomUUID())).status,403);
    const publish=(allowed:boolean)=>db.query('UPDATE harniqo.project_memberships SET can_manage_deployments=$3 WHERE project_id=$1 AND principal_id=$2',
      [project,principalId,allowed]);
    await publish(true);
    const {sha256:hash,previous_id}=await read<{sha256:string;previous_id:null}>('/datasets/preview',dataset);
    const savedPlan=await installed?.save(native,external);
    const {id:dataset_id}=savedPlan
      ? (await db.query('SELECT id FROM harniqo.dataset_versions WHERE project_id=$1 AND sha256=$2 AND version=1',
        [project,hash])).rows[0]
      : await read<{id:string}>('/datasets',{dataset,sha256:hash,previous_id});
    await publish(false);
    const draft:ExperimentDraft={experiment_id:savedPlan?.id??randomUUID(),session_ids,dataset_id,repetitions:1,concurrency:1,
      purpose:'exploratory',max_runs:2,max_spend:null,estimate:null,require_approval:false};
    const baseline=await read<ExperimentManifest>('/experiments/preview',{...draft,purpose:'baseline'});
    assert.equal(baseline.eligible,0);
    assert.ok(baseline.trials.every(t=>t.issues.includes('release')));
    const manifest=await read<ExperimentManifest>('/experiments/preview',draft);
    assert.deepEqual(manifest.blockers,[]);
    assert.equal(manifest.eligible,2);
    assert.equal(manifest.candidates[1]?.pin?.harness,plugin);
    if(desktop) {
      // Only the interactive directory's heartbeat is synthetic. Trial slots
      // must become ready through their own live connector probes below.
      const roots=[native.b.runtimeInstanceId,external.b.runtimeInstanceId];
      const ready=await db.query(`UPDATE harniqo.hermes_execution_bindings SET ready_until=now()+interval '1 minute'
        WHERE project_id=$1 AND runtime_instance_id=ANY($2)`,[project,roots]);
      assert.equal(ready.rowCount,2);
      const {experiment_id:_,...input}=draft;
      const output=join(env.temp,'mixed-experiment.json');
      await desktop({project,draft:input,output});
      draft.experiment_id=JSON.parse(await readFile(output,'utf8')).id;
    } else if(savedPlan) assert.equal(savedPlan.sha,manifest.sha256);
    else await read('/experiments',{draft,sha256:manifest.sha256});
    const experiment='/experiments/'+draft.experiment_id;
    const execution=experiment+'/execution';
    const status=()=>read<ExperimentProgress>(execution);

    // The installed drill must be able to check both one-use graders before
    // authorizing either execution. Never expose a broker/runner identity.
    const revision=manifest.tasks[0]!.version_id!;
    const inventory=async(available:number)=>{
      const result=await read<WorkspaceAvailability>(availability,{...query,dataset_id});
      assert.deepEqual(result.grading,{dataset_id,versions:[{version_id:revision,available}]});
    };
    assert.equal((await preview({...query,dataset_id},other)).status,403);
    assert.equal((await preview({...query,dataset_id},bearer,path.replace(project,randomUUID()))).status,403);
    assert.equal((await preview({...query,dataset_id:randomUUID()})).status,404);
    assert.equal((await preview({...query,dataset_id,platform_epoch:randomUUID()})).status,409);
    assert.equal((await read<WorkspaceAvailability>(availability,query)).grading,undefined);
    await inventory(0);
    const prepare=()=>prepareTextGrader(db,runner,env.epoch,org,project,revision);
    const firstGrader=await prepare();
    await inventory(1);
    const secondGrader=await prepare();
    await inventory(2);
    await db.query('UPDATE harniqo.verification_slots SET enabled=false WHERE resource_id=$1',[firstGrader.resource]);
    await inventory(1);
    await db.query('UPDATE harniqo.verification_slots SET enabled=true WHERE resource_id=$1',[firstGrader.resource]);
    await db.query('UPDATE harniqo.runner_registrations SET heartbeat_until=now() WHERE runner_id=$1',[secondGrader.runnerId]);
    await inventory(1);
    await db.query("UPDATE harniqo.runner_registrations SET heartbeat_until=now()+interval '60 seconds' WHERE runner_id=$1",[secondGrader.runnerId]);
    await inventory(2);

    const branchIds=[nativeSlot.sid,pluginSlot.sid];
    async function runPair(a:Target,b:Target,port:number,start:()=>Promise<unknown>,done:()=>Promise<boolean>,
      preview?:()=>Promise<boolean>) {
      const waitFor=async(check:()=>Promise<boolean>,label:string)=>{
        const until=Date.now()+20000;
        while(!(await check())) {
          if(Date.now()>until) assert.fail(label+' '+a.sid+' '+b.sid);
          await delay(80);
        }
      };
      await withPluginBranch(env,b,port,async (spec,finish)=>{
        await withOpenClawBranch(env,a,async (gateway,restart)=>{
          await waitFor(async()=>Number((await db.query(`SELECT count(*) FROM harniqo.hermes_execution_bindings
            WHERE runtime_instance_id=ANY($1) AND ready_until>now()`,[[a.b.runtimeInstanceId,b.b.runtimeInstanceId]])).rows[0].count)===2,'ready');
          const available=await capacity();
          assert.deepEqual(available.map(w=>[w.session_id,w.mode,w.mode==='dedicated' && w.ready]),
            session_ids.map(id=>[id,'dedicated',1]));
          assert.deepEqual(available[1],{session_id:external.sid,mode:'dedicated',ready:1,files_ready:0});
          assert.deepEqual(await capacity(),available);
          if(a===nativeSlot) {
            // Hold the first real exchange in the disposable route database
            // until its activation has been ACKed and its worker replaced.
            await db.query("ALTER TABLE harniqo.harbor_exchanges ALTER COLUMN due SET DEFAULT 'infinity'");
            try {
              await start();
              await waitFor(async()=>(await db.query(`SELECT FROM harniqo.trial_jobs j
                JOIN harniqo_queue.job q ON q.id=j.run_id
                WHERE j.experiment_id=$1 AND j.ordinal=1 AND q.state='completed'`,[draft.experiment_id])).rowCount===1,'waiting ACK');
            } finally {
              await db.query('ALTER TABLE harniqo.harbor_exchanges ALTER COLUMN due SET DEFAULT clock_timestamp()');
            }
            const first=(await status()).items[0]!;
            assert.ok(first.run_id && !first.attempt_id && !gateway.active);
            assert.deepEqual(await capacity(),[empty[0],available[1]]);
            await checkDispatchWait(db,env,project,first.run_id);
            await restart();
            const released=await db.query(`UPDATE harniqo.harbor_exchanges SET due=clock_timestamp()
              WHERE run_id=$1 AND issued_at IS NULL AND disposition IS NULL AND due='infinity'`,[first.run_id]);
            assert.equal(released.rowCount,1);
          } else await start();
          await waitFor(async()=>gateway.active,'OpenClaw');
          gateway.finish('24');
          gateway.chat('final',2);
          if(preview) await waitFor(preview,'streaming plugin reply');
          finish();
          await waitFor(done,'terminal');
        },[spec]);
      });
    }
    if(installed) {
      // Keep the two disposable grading registrations alive while the native
      // programs boot. Never extend a lease, execution deadline or session.
      const beat=()=>db.query(`SELECT harniqo.runner_heartbeat(fingerprint,platform_epoch,build_id,policy_hash,capacity)
        FROM harniqo.runner_registrations WHERE runner_id=ANY($1::uuid[])`,[[firstGrader.runnerId,secondGrader.runnerId]]);
      let heartbeatError:unknown;
      const heartbeat=setInterval(()=>void beat().catch(error=>{heartbeatError=error;}),10000);
      try {
        await installed.execute(nativeSlot,pluginSlot,prompt,async()=>{
          const readyBy=Date.now()+20000;
          while(!(await capacity()).every(w=>w.mode==='dedicated' && w.ready===1)) {
            assert.ok(Date.now()<readyBy,'missing independent workspaces');
            await delay(150);
          }
          await db.query('UPDATE harniqo.verification_slots SET enabled=false WHERE resource_id=$1',[firstGrader.resource]);
          await inventory(1);
          await installed.launch('shortage');
          assert.equal((await status()).state,'planned');
          assert.equal((await db.query('SELECT FROM harniqo.experiment_commands')).rowCount,0);
          assert.equal((await db.query('SELECT FROM harniqo.trial_jobs')).rowCount,0);
          await db.query('UPDATE harniqo.verification_slots SET enabled=true WHERE resource_id=$1',[firstGrader.resource]);
          await inventory(2);
          await installed.launch('start');
          const until=Date.now()+100000;
          let last='';
          for(;;) {
            const {items}=await status();
            const states=items.map(i=>i.state).join('/');
            if(states!==last) console.info('mixed trials '+states);
            last=states;
            if(items.filter(i=>i.verification?.id).length===2) break;
            if(heartbeatError) throw heartbeatError;
            assert.ok(Date.now()<until,'missing independent verification attempts');
            await delay(250);
          }
        });
      } finally {clearInterval(heartbeat);}
      if(heartbeatError) throw heartbeatError;
      await beat();
    } else await runPair(nativeSlot,pluginSlot,10092,async()=>{
      if(desktop) {
        const {sha256,revision}=await status();
        await desktop({project,id:draft.experiment_id,command:{sha256,revision,action:'start'}});
      } else await read(execution,{action:'start',revision:0,sha256:manifest.sha256});
    },async()=>(await status()).items.filter(i=>i.verification?.id).length===2);
    const results=(await status()).items;
    assert.deepEqual(await capacity(),empty);
    assert.deepEqual(results.map(i=>i.session_id),branchIds);
    assert.ok(results.every(i=>i.state==='succeeded' && i.run_id && i.attempt_id));
    const attempts=await db.query(`SELECT v.id,v.run_id,v.agent_attempt_id,q.prompt,v.verifier_revision_id
      FROM harniqo.verification_attempts v JOIN harniqo.runs q ON v.run_id=q.id
      WHERE v.experiment_id=$1 ORDER BY v.ordinal`,[draft.experiment_id]);
    assert.equal(attempts.rowCount,2);
    assert.ok(attempts.rows.every(row=>row.verifier_revision_id===revision));
    await inventory(0); // pending requests ahead of new work
    const claimed=[await firstGrader.claim()];
    await inventory(0); // one pending and one leased
    claimed.push(await secondGrader.claim());
    await inventory(0);
    const reports=attempts.rows.map(row=>claimed.find(item=>item.id===row.id)!);
    assert.deepEqual(reports.map(r=>r.material.output),['24','25']);
    assert.deepEqual(reports.map(r=>r.report.result.outcome),['failed','passed']);
    for(const [i,row] of attempts.rows.entries()) {
      const receipt=reports[i]!;
      assert.equal(row.prompt,prompt);
      assert.equal(row.run_id,results[i]!.run_id);
      assert.equal(row.agent_attempt_id,results[i]!.attempt_id);
      assert.equal(row.agent_attempt_id,receipt.material.agent_attempt_id);
      assert.equal(row.id,results[i]!.verification!.id);
      await assert.rejects(receipt.finish(reports[1-i]!.report),{code:'22023',message:'verification_binding_mismatch'});
      assert.deepEqual(await receipt.finish(receipt.report),receipt.report.result);
    }
    const report=await read<ExperimentReport>(experiment+'/report');
    assert.deepEqual(report.progress.items.map(i=>i.verification?.state),['failed','passed']);
    assert.deepEqual(report.items.map(i=>[i.archived,i.final,i.delivery]),
      [[true,'task_failed','not_passed'],[true,'passed','verified']]);
    assert.partialDeepStrictEqual(report.summary.final,{planned:2,valid:2,passed:1,delivered:1});
    assert.deepEqual(report.summary.candidates.map(c=>c.final.delivered),[0,1]);
    assert.equal((await http(path+experiment+'/report',other)).status,403);
    await inventory(0); // finished leases never return to stock
    if(desktop) await desktop({project,id:draft.experiment_id,prompt,branches:branchIds});
    if(installed) {
      await installed.launch('read');
      assert.equal((await db.query('SELECT FROM harniqo.experiment_commands')).rowCount,1);
      assert.equal((await db.query('SELECT FROM harniqo.runs WHERE session_id=ANY($1)',[session_ids])).rowCount,0);
      assert.equal((await db.query('SELECT FROM harniqo.runs WHERE session_id=ANY($1)',[branchIds])).rowCount,2);
      return;
    }
    // A subsequent comparison must not reuse either consumed trial workspace.
    const next=await read<ComparisonPlan>('/comparisons/preview',comparison);
    assert.deepEqual(await capacity(),empty);
    const {snapshot_sha256}=next;
    const saved=await read<{id:string}>('/comparisons',{draft:next.draft,snapshot_sha256});
    const resource='/comparisons/'+saved.id;
    await db.query("SELECT set_config('app.organization_id',$1,false),set_config('app.principal_id',$2,false)",[org,principalId]);
    for(const root of session_ids) {
      const [claim]=(await db.query('SELECT harniqo.claim_comparison_workspace($1,$2,$3,$4) AS result',
        [project,saved.id,root,env.epoch])).rows;
      assert.deepEqual(claim.result,{error:'ISOLATED_WORKSPACE_UNAVAILABLE'});
    }
    const left=await slot(native),right=await slot(external,10094);
    const current=()=>read<ComparisonProgress>(resource+'/execution');
    await runPair(left,right,10094,()=>read(resource+'/execution',{action:'start',snapshot_sha256}),
      async()=>(await current()).items.filter(i=>i.state==='succeeded').length===2,async()=>{
        // The upstream cannot finish until the authorized reader sees its first event.
        const job=(await current()).items[1];
        if(!job?.run_id||!job.attempt_id) return false;
        const url=resource+'/runs/'+job.run_id;
        const detail=await read<ComparisonRun>(url);
        if(detail.preview===null) return false;
        assert.partialDeepStrictEqual(detail,{session_id:right.sid,root_id:external.sid,attempt_id:job.attempt_id,
          preview:'2',state:'running',output_text:null,ended_at:null});
        assert.equal((await http(path+url,other)).status,403);
        if(desktop) await desktop({project,id:saved.id,previewRunId:job.run_id});
        return true;
      });
    const pair=(await current()).items;
    assert.deepEqual(pair.map(i=>i.root_id),session_ids);
    assert.deepEqual(pair.map(i=>i.session_id),[left.sid,right.sid]);
    assert.equal(new Set([...branchIds,left.sid,right.sid]).size,4);
    assert.equal((await http(path+resource+'/report',other)).status,403);
    const exported=await read<ComparisonReport>(resource+'/report');
    assert.deepEqual(exported.items.map(i=>i.harness),['openclaw',plugin]);
    assert.equal((await db.query(`SELECT report_id FROM harniqo.comparison_exports
      WHERE report_id=$1 AND comparison_id=$2 AND actor=$3
        AND report_sha256=encode(sha256(convert_to($4::jsonb::text,'UTF8')),'hex')`,
      [exported.report_id,saved.id,principalId,exported])).rowCount,1);
    for(const [index,item] of pair.entries()) {
      const url=resource+'/runs/'+item.run_id;
      assert.equal((await http(path+url,other)).status,403);
      assert.partialDeepStrictEqual(await read<ComparisonRun>(url),{input_matches:true,attempt_id:item.attempt_id,
        session_id:item.session_id,root_id:session_ids[index],output_text:['24','25'][index],preview:null});
    }
    const deltas=await db.query(`SELECT source#>>'{payload,text}' AS text FROM harniqo.run_events
      WHERE run_id=$1 AND source->>'type'='text.preview_delta' ORDER BY seq`,[pair[1]!.run_id]);
    assert.deepEqual(deltas.rows.map(row=>row.text),['2','5']);
    console.info(JSON.stringify({scope:'M3-01 plugin stream',desktopPreview:!!desktop,deltas:deltas.rowCount,final:'25'}));
    assert.equal((await db.query('SELECT FROM harniqo.runs WHERE session_id=ANY($1)',[session_ids])).rowCount,0);
    const assigned=await db.query(`SELECT session_id,experiment_id,comparison_id FROM harniqo.comparison_workspaces
      WHERE root_id=ANY($1)`,[session_ids]);
    assert.equal(assigned.rowCount,4);
    for(const row of assigned.rows) {
      assert.deepEqual([row.experiment_id,row.comparison_id],branchIds.includes(row.session_id)
        ? [draft.experiment_id,null] : [null,saved.id]);
    }
    // One deployment per candidate, even when all have the same display name.
    // These additional test releases have no execution slots or upstreams.
    const wideIds=[native.sid];
    for(let i=1;i<=30;i++) {
      const target=targetFixture(env);
      target.b.projectId=target.projectId=native.projectId;
      target.b.budgetPolicyId=native.b.budgetPolicyId;
      await publishTarget(owner,env,target,{harness:`plugin-lab-${i}`,external:true,sharedProject:true});
      const release=(await db.query('SELECT release_id FROM harniqo.external_deployments WHERE session_id=$1',[target.sid])).rows[0].release_id;
      await manageRuntime(db,['pin-comparison',org,project,target.sid,target.b.configurationRevisionId,release,'/profile'],
        async()=>JSON.stringify(profile));
      wideIds.push(target.sid);
    }
    wideIds.push(external.sid);
    const wide={...draft,experiment_id:randomUUID(),session_ids:wideIds,max_runs:32};
    const batch=await read<ExperimentManifest>('/experiments/preview',wide);
    assert.deepEqual(batch.blockers,[]);
    assert.equal(batch.eligible,32);
    assert.equal(batch.candidates[31]!.pin?.harness,plugin);
    const widePins=batch.candidates.map(({pin})=>{
      const {session_id,release_id,deployment_revision_id,configuration_revision_id,configuration_sha256}=pin!;
      return {session_id,release_id,deployment_revision_id,configuration_revision_id,configuration_sha256};
    });
    const inventoryQuery={platform_epoch:env.epoch,dataset_id,candidates:widePins};
    const slots=await read<WorkspaceAvailability>(availability,inventoryQuery);
    assert.deepEqual(slots.items.map(i=>i.session_id),wideIds);
    assert.equal((await preview(inventoryQuery,other)).status,403);
    assert.equal((await http(path+'/experiments/preview',bearer,
      {...wide,session_ids:[...wideIds,randomUUID()]},randomUUID())).status,400);
    const limited=await read<ExperimentManifest>('/experiments/preview',{...wide,max_runs:31});
    assert.ok(limited.blockers.includes('max_runs'));
    const widePath='/experiments/'+wide.experiment_id;
    await read('/experiments',{draft:wide,sha256:batch.sha256});
    const reopened=await read<Experiment>(widePath);
    assert.deepEqual(reopened.manifest.draft.session_ids,wideIds);
    const wideReport=await read<ExperimentReport>(widePath+'/report');
    assert.equal(wideReport.summary.candidates[31]?.candidate,32);
    assert.equal(wideReport.items[31]?.candidate,32);
    assert.equal(wideReport.usage.planned,32);
    assert.equal(wideReport.usage.admitted,0);
    if(desktop) await desktop({project,id:wide.experiment_id,wideIds});
    console.info(JSON.stringify({scope:'M6-02 candidate limit',planned:wideReport.usage.planned,
      admitted:wideReport.usage.admitted,desktopReadback:!!desktop}));
    console.info(JSON.stringify({scope:'M4-01 mixed plugin and OpenClaw',controlled:true,desktopProcesses:desktop?5:0,isolatedSlots:4,comparisonResults:pair.length,
      terminal:results.length,scored:reports.length,delivered:report.summary.final.delivered,interactiveRuns:0}));
  } finally {await runner.end();await db.end();}
}

async function withPluginBranch(env:DedicatedEnvironment,slot:Target,port:number,
  exercise:(spec:WorkerTarget,finish:()=>void)=>Promise<void>) {
  const plugin=testPlugin;
  const dir=join(env.temp,'plugin-'+slot.sid);
  await mkdir(dir,{mode:0o700});
  initializeConnectorState(dir);
  const secret=randomUUID();
  const seen:unknown[]=[];
  const finish=Promise.withResolvers<void>();
  const upstream=createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer '+secret) return res.writeHead(403).end();
    if(req.url==='/health') return res.end('ok');
    if(req.method!=='POST' || req.url!=='/ask') return res.writeHead(404).end();
    let text='';
    for await(const chunk of req) text+=chunk;
    seen.push(JSON.parse(text));
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: {"event":"message","answer":"2"}\n\n');
    await finish.promise;
    res.end('data: {"event":"message","answer":"5"}\n\ndata: {"event":"message_end"}\n\n');
  });
  const adapter=new PluginAdapter({manifest:testManifest,origin:'http://127.0.0.1:'+port,token:secret,stateDirectory:dir,
    sensitive:value=>value.includes(secret),sessionId:slot.sid});
  const cert=await readFile(env.certPath),key=await readFile(env.keyPath);
  const connector=openHermesConnector({tls:{cert,key,ca:cert},binding:slot.b,stateDirectory:dir,
    controllerFingerprint256:new X509Certificate(cert).fingerprint256,harness:plugin,
    hermes:adapter,authority:externalPlugin(adapter)});
  try {
    for(const [server,listen] of [[upstream,port],[connector.server,port+1]] as const) {
      await new Promise<void>((resolve,reject)=>{
        server.once('error',reject);
        server.listen(listen,'127.0.0.1',resolve);
      });
    }
    await exercise({binding:slot.b,harness:plugin,origin:'https://127.0.0.1:'+(port+1),
      caFile:env.certPath,certFile:env.certPath,keyFile:env.keyPath},finish.resolve);
    assert.deepEqual(seen,[{inputs:{},query:prompt,user:slot.sid,response_mode:'streaming'}]);
  } finally {
    finish.resolve();
    await connector.close();
    await adapter.close();
    upstream.close();
  }
}
