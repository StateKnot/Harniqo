import { verifyRuntimeRun } from './verify-runtime-run.ts';
import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sql, type Kysely } from 'kysely';
import { OpenClawAdapter } from '../../../packages/adapters/openclaw/adapter.ts';
import { Transcript, token, model } from '../../runner/hermes-connector/openclaw.fixture.ts';
import { initializeConnectorState, openHermesConnector } from '../../runner/hermes-connector/index.ts';
import { respondToOutput, targetFixture, publishTarget, type DedicatedEnvironment } from './dedicated-fixture.integration.ts';
import { loadHermesWorker } from '../hermes-worker-runtime.ts';

export async function verifyOpenClaw(owner:Kysely<unknown>,env:DedicatedEnvironment,approval=false) {
  const {organizationId,http,bearer}=env;
  const target=targetFixture(env);
  const {b,projectId,sid,deployment}=target;
  const session='agent:main:harniqo-'+sid;
  await publishTarget(owner,env,target,{harness:'openclaw',approval});
  const dir=join(env.temp,'oc-connector-'+sid);
  await mkdir(dir,{mode:0o700});
  initializeConnectorState(dir);
  const gateway=new Transcript();
  let retirements=0;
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
      retireUnstarted:async()=>{
        assert.equal(gateway.active,false);
        retirements++;
        return true;
      },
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
    if (!approval) {
      const rejected=await send('require approval',['tool_approval']);
      assert.equal(rejected.status,422);
      assert.partialDeepStrictEqual(await rejected.json(),{code:'CAPABILITY_UNSUPPORTED'});
    }
    for (const n of [1,2]) {
      gateway.lose=!approval && n===1;
      const response=await send(approval?'查看执行状态':'第'+n+'轮',n===1?['new_session']:['native_resume']);
      assert.equal(response.status,202);
      const {run_id}=await response.json() as {run_id:string};
      const deadline=Date.now()+12000;
      while (!gateway.active && Date.now()<deadline) await delay(50);
      assert.ok(gateway.active,'OpenClaw command did not reach Gateway');
      if (!gateway.lose) {
        const foreign={sessionId:randomUUID()};
        gateway.tool('start',1,999,{toolCallId:'never-send'},foreign);
        gateway.chat('delta',1,{...foreign,deltaText:'never-send'});
        gateway.chat('error',2,foreign);
        gateway.tool('start',1,1000,{args:{path:'never-send'}});
        gateway.tool('result',2,1020,{isError:false,result:'never-send'});
      }
      if (approval) {
        const pending=gateway.requireOutput();
        await respondToOutput(env,path,run_id,n,deadline,gateway.decisions);
        assert.deepEqual(gateway.decisions[n-1],{id:pending.id,decision:n===1?'deny':'allow-once'});
      }
      const text='已处理第'+n+'轮';
      gateway.chat('delta',1,{deltaText:text});
      if (!approval) gateway.close();
      gateway.finish(text,n*10);
      if (approval) gateway.chat('final',2);
      const run=path+'/runs/'+run_id;
      if (n===2) {
        const receipt=gateway.wait;
        // With approvals the final arrives first, while history still shows
        // the identical prompt from turn one without its original Run tag.
        const delayed=approval?gateway.messages.splice(-2):[];
        if (approval) {
          assert.deepEqual(gateway.messages[0]!.content,delayed[0]!.content);
          delete gateway.messages[0]!.__openclaw;
        } else gateway.wait=undefined;
        for (;;) {
          const snapshot=await (await http(run+'?include_output=true',bearer)).json() as {run:{state:string};output?:unknown};
          if (snapshot.run.state==='reconciling') {
            assert.ok(!snapshot.output);
            break;
          }
          assert.notEqual(snapshot.run.state,'succeeded','published an unverified answer');
          assert.ok(Date.now()<deadline,'unverified turn did not enter reconciliation: '+snapshot.run.state);
          await delay(50);
        }
        if (approval) {
          const input=gateway.inputs[0]!;
          input.sessionId=gateway.sessionId;
          delayed[0]!.__openclaw={id:input.consumedByEventId};
          gateway.messages.push(...delayed);
        } else gateway.wait=receipt;
      }
      for (;;) {
        const snapshot=await (await http(run+'?include_output=true',bearer)).json() as {run:{state:string};output:{text:string}};
        if (snapshot.run.state==='succeeded') {
          assert.equal(snapshot.output.text,text);
          await verifyRuntimeRun(url=>http(url,bearer),{organizationId,projectId,sessionId:sid,
            runId:run_id,harness:'openclaw',state:'succeeded'});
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
    // Restore the transcript to the first turn, keeping both session identifiers.
    // Even identical prompts must not silently create a third native turn.
    gateway.messages.splice(2);
    gateway.inputs=[];
    const follow=await send('继续上次任务',['native_resume']);
    assert.equal(follow.status,202);
    const refused=await follow.json() as {run_id:string};
    const deadline=Date.now()+9000;
    for (;;) {
      const result=await (await http(path+'/runs/'+refused.run_id+'?include_output=true',bearer)).json() as {run:{state:string}};
      if (result.run.state==='failed') {
        assert.partialDeepStrictEqual(result,{continuation_refusal:'native_session_unavailable',
          recovery:{category:'continuation',can_rerun:false},run:{active_attempt_id:null,native_session:null},output:{text:''}});
        break;
      }
      assert.ok(!gateway.active && Date.now()<deadline,'stale native context did not fail closed');
      await delay(50);
    }
    assert.equal(retirements,1);
    assert.equal(gateway.calls.filter(c=>c==='sessions.create').length,1);
    assert.equal(gateway.calls.filter(c=>c==='chat.send').length,2);
    console.info(JSON.stringify({scope:'M4-02 session',approval,rollbackRefused:true,retirements,turns:2,creates:1,sends:2,
      recovered:approval?'delayed_history':'lost_receipts',tokens:[10,20],foreignEvents:0}));
  } finally {
    await worker?.stop();
    await connector.close();
    native.close();
  }
  if (!approval) await verifyOpenClaw(owner,env,true);
}
