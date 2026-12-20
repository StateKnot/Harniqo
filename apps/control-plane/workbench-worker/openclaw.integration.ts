import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sql, type Kysely } from 'kysely';
import { OpenClawAdapter } from '../../../packages/adapters/openclaw/adapter.ts';
import { Transcript, token, model } from '../../runner/hermes-connector/openclaw.fixture.ts';
import { initializeConnectorState, openHermesConnector } from '../../runner/hermes-connector/index.ts';
import { registerFixture } from '../workbench-store/runtime-catalog.integration.ts';
import { loadHermesWorker } from '../hermes-worker-runtime.ts';

export async function verifyOpenClaw(owner:Kysely<unknown>,env:{
  organizationId:string;principalId:string;epoch:string;ownerUrl:URL;temp:string;certPath:string;keyPath:string;
  workerDatabase:string;bearer:string;other:string;http:(path:string,token?:string,body?:unknown,key?:string)=>Promise<Response>;
},approval=false) {
  const {organizationId,principalId,epoch,http,bearer}=env;
  const session='agent:main:harniqo-'+randomUUID();
  const projectId=randomUUID(),sid=session.slice('agent:main:harniqo-'.length),deployment=randomUUID();
  const b={organizationId,projectId,principalId,workspaceId:randomUUID(),executionTargetId:randomUUID(),
    deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),budgetPolicyId:randomUUID(),runtimeInstanceId:randomUUID(),
    harnessReleaseId:randomUUID(),platformEpoch:epoch,instanceGeneration:1,inputSnapshotId:randomUUID()};
  await owner.transaction().execute(async tx=>{
    await sql`INSERT INTO harniqo.project_memberships (organization_id,project_id,principal_id,can_read,can_submit,can_approve)
      VALUES(${organizationId},${projectId},${principalId},true,true,${approval})`.execute(tx);
    await sql`INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,
      deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,harness,output_approval)
      VALUES(${organizationId},${projectId},${principalId},${sid},${b.workspaceId},${deployment},'独立网关',${b.deploymentRevisionId},
        ${b.configurationRevisionId},${b.inputSnapshotId},${b.budgetPolicyId},${b.executionTargetId},'openclaw',${approval})`.execute(tx);
    await sql`INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,execution_target_id,
      deployment_revision_id,workspace_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,enabled)
      VALUES(${organizationId},${projectId},${principalId},${b.executionTargetId},${b.deploymentRevisionId},${b.workspaceId},
        ${b.runtimeInstanceId},${b.harnessReleaseId},${epoch},1,true)`.execute(tx);
    await sql`UPDATE harniqo.workbench_organization_budgets SET run_limit=run_limit+2, concurrent_limit=concurrent_limit+1
      WHERE organization_id=${organizationId}`.execute(tx);
    await sql`INSERT INTO harniqo.workbench_project_budgets(organization_id,project_id,budget_policy_id,run_limit,concurrent_limit)
      VALUES(${organizationId},${projectId},${b.budgetPolicyId},2,1)`.execute(tx);
  });
  await registerFixture(env.ownerUrl,{harness_release_id:b.harnessReleaseId,adapter_release_id:randomUUID(),
    image_digest:'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad'},'dedicated',
    [organizationId,projectId,sid,b.deploymentRevisionId],'openclaw');
  const dir=join(env.temp,'oc-connector-'+sid);
  await mkdir(dir,{mode:0o700});
  initializeConnectorState(dir);
  const gateway=new Transcript();
  gateway.key=session;
  if (approval) { gateway.approveOutputs=true; gateway.scopes.push('operator.approvals'); }
  const profile=approval?{outputApproval:true as const}:{};
  const native=new OpenClawAdapter({...profile,binding:b,stateDirectory:dir,origin:'http://127.0.0.1:10016',token,model,
    timeoutMs:90000,socket:gateway.create});
  const cert=await readFile(env.certPath), key=await readFile(env.keyPath);
  const grant=async()=>({expiresAt:Date.now()+30000});
  const connector=openHermesConnector({tls:{cert,key,ca:cert},stateDirectory:dir,binding:b,harness:'openclaw',hermes:native,
    controllerFingerprint256:new X509Certificate(cert).fingerprint256,authority:{
      ready:async()=>true,authorize:grant,authorizeInteraction:grant,authorizeStop:grant,requestStop:async(identity,nativeRunId,signal)=>{
        const result=await native.inspect(nativeRunId,identity.nativeSessionId,signal);
        if (result.status!=='completed' || gateway.active) return null;
        const servedModel=native.writerExited(nativeRunId,identity.nativeSessionId);
        assert.equal(servedModel,model);
        return {nativeRunId,writerExited:true,servedModel};
      },
      hasNativeSession:(identity,signal)=>native.hasNativeSession(identity.nativeSessionId,signal),
      confirmTerminal:async(_identity,nativeRunId)=>({nativeRunId,writerExited:true,servedModel:model}),
    }});
  let worker:Awaited<ReturnType<typeof loadHermesWorker>>|undefined;
  try {
    await new Promise<void>((resolve,reject)=>{
      connector.server.once('error',reject);
      connector.server.listen(10079,'127.0.0.1',resolve);
    });
    const configPath=join(env.temp,'oc-worker.json');
    await writeFile(configPath,JSON.stringify({targets:[{...profile,binding:b,harness:'openclaw',origin:'https://127.0.0.1:10079',
      caFile:env.certPath,certFile:env.certPath,keyFile:env.keyPath}],concurrency:1,pollIntervalMs:100}));
    worker=await loadHermesWorker(configPath,env.workerDatabase);
    const path='/v1/organizations/'+organizationId+'/projects/'+projectId;
    const sessions=path+'/sessions/'+sid;
    assert.equal((await http(sessions+'/capabilities',env.other)).status,403);
    const targets=await (await http('/v1/workbench/deployments',bearer)).json() as {deployments:{id:string;harness:string}[]};
    assert.equal(targets.deployments.find(t=>t.id===deployment)?.harness,'openclaw');
    const request={deployment_revision_id:b.deploymentRevisionId,configuration_revision_id:b.configurationRevisionId,
      input_snapshot_id:b.inputSnapshotId,budget_policy_id:b.budgetPolicyId,prompt:'test'};
    const send=(prompt:string,required_capabilities:string[])=>http(sessions+'/runs',bearer,{...request,prompt,required_capabilities},randomUUID());
    if (!approval) assert.equal((await send('require approval',['tool_approval'])).status,422);
    for (const n of [1,2]) {
      gateway.lose=!approval && n===1;
      const response=await send('第'+n+'轮',n===1?['new_session']:['native_resume']);
      assert.equal(response.status,202);
      const {run_id}=await response.json() as {run_id:string};
      const deadline=Date.now()+12000;
      while (!gateway.active && Date.now()<deadline) await delay(50);
      assert.ok(gateway.active,'OpenClaw command did not reach Gateway');
      if (!gateway.lose) {
        gateway.tool('start',1,1000,{args:{path:'never-send'}});
        gateway.tool('result',2,1020,{isError:false,result:'never-send'});
      }
      if (approval) {
        const pending=gateway.requireOutput();
        type Pending={id:string;run_id:string;attempt_id:string;parameters_sha256:string;binding:unknown;action_summary:string};
        let item:Pending|undefined;
        while (!item && Date.now()<deadline) {
          const inbox=await (await http('/v1/workbench/approvals',bearer)).json() as {items:{request:Pending}[]};
          item=inbox.items.find(i=>i.request.run_id===run_id)?.request;
          if (!item) await delay(80);
        }
        assert.ok(item,'native output approval did not reach inbox');
        assert.match(item.action_summary,/result\.txt/u);
        const url=path+'/approvals/'+item.id+'/responses';
        const answer={attempt_id:item.attempt_id,binding:item.binding,parameters_sha256:item.parameters_sha256,
          expected_request_revision:1,decision:n===1?'deny':'allow'};
        assert.equal((await http(url,env.other,answer,randomUUID())).status,403);
        assert.equal((await http(url,bearer,{...answer,parameters_sha256:'0'.repeat(64)},randomUUID())).status,410);
        assert.equal(gateway.decisions.length,n-1);
        const requestKey=randomUUID();
        assert.equal((await http(url,bearer,answer,requestKey)).status,202);
        assert.equal((await http(url,bearer,answer,requestKey)).status,202);
        while (gateway.decisions.length<n && Date.now()<deadline) await delay(80);
        assert.equal(gateway.decisions.length,n);
        assert.deepEqual(gateway.decisions[n-1],{id:pending.id,decision:n===1?'deny':'allow-once'});
      }
      const text='已处理第'+n+'轮';
      gateway.chat('delta',1,{deltaText:text});
      if (!approval) gateway.close();
      gateway.finish(text,n*10);
      if (approval) gateway.chat('final',2);
      const run=path+'/runs/'+run_id;
      if (!approval && n===2) {
        const receipt=gateway.wait;
        gateway.wait=undefined;
        for (;;) {
          const snapshot=await (await http(run+'?include_output=true',bearer)).json() as {run:{state:string};output?:unknown};
          if (snapshot.run.state==='reconciling') {
            assert.ok(!snapshot.output);
            break;
          }
          assert.ok(Date.now()<deadline,'missing final did not enter reconciliation: '+snapshot.run.state);
          await delay(50);
        }
        gateway.wait=receipt;
      }
      for (;;) {
        const snapshot=await (await http(run+'?include_output=true',bearer)).json() as {run:{state:string};output:{text:string}};
        if (snapshot.run.state==='succeeded') {
          assert.equal(snapshot.output.text,text);
          assert.partialDeepStrictEqual(snapshot,{run:{native_session:{native_id:session}}});
          break;
        }
        if (Date.now()>=deadline) {
          const {rows}=await sql<{reason:string|null}>`SELECT platform->'payload'->>'reason' AS reason FROM harniqo.run_events
            WHERE run_id=${run_id} AND platform IS NOT NULL ORDER BY seq DESC LIMIT 1`.execute(owner);
          assert.fail('OpenClaw turn '+n+' state '+snapshot.run.state+' '+String(rows[0]?.reason));
        }
        await delay(50);
      }
      if (approval) {
        const received=await (await http('/v1/workbench/approvals',bearer)).json() as {
          items:{request:{run_id:string};delivery:string;decision:string}[]};
        const receipt=received.items.find(i=>i.request.run_id===run_id);
        assert.equal(receipt?.delivery,'received');
        assert.equal(receipt.decision,n===1?'deny':'allow');
      }
      const events=await (await http(run+'/events?after=0&limit=32&include_native=true',bearer)).json() as {
        events:{source?:{type:string;payload:unknown}}[]};
      if (gateway.lose) {
        assert.ok(!events.events.some(e=>e.source?.type==='tool.started'));
      } else {
        assert.deepEqual(events.events.find(e=>e.source?.type==='tool.started')?.source?.payload,
          {tool_call_id:'call_read',tool_name:'read',parameters_observed:false});
        assert.deepEqual(events.events.find(e=>e.source?.type==='tool.completed')?.source?.payload,
          {tool_call_id:'call_read',outcome:'succeeded',elapsed_ms:20});
      }
      assert.ok(!JSON.stringify(events).includes('never-send'));
      assert.partialDeepStrictEqual(await (await http(run+'/usage',bearer)).json(),
        {records:[{source:'openclaw_history_usage',tokens:{total:n*10}}]});
      const page=await (await http('/v1/workbench/tasks',bearer)).json() as {items:{id:string;target:{harness:string}}[]};
      assert.equal(page.items.find(item=>item.id===run_id)?.target.harness,'openclaw');
    }
    assert.equal(gateway.calls.filter(c=>c==='sessions.create').length,1);
    assert.equal(gateway.calls.filter(c=>c==='chat.send').length,2);
  } finally {
    await worker?.stop();
    await connector.close();
    native.close();
  }
  if (!approval) await verifyOpenClaw(owner,env,true);
}
