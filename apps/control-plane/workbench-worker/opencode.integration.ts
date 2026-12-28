import { stalledOpenClaw } from './openclaw.integration.ts';
import { verifyComparison } from '../workbench-store/comparisons.integration.ts';
import { verifyRuntimeRun } from './verify-runtime-run.ts';
import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sql, type Kysely } from 'kysely';
import { OpenCodeAdapter } from '../../../packages/adapters/opencode/adapter.ts';
import { OpenCodeServer } from '../../../packages/adapters/opencode/server.ts';
import { OpenCodeFixture } from '../../runner/hermes-connector/opencode.fixture.ts';
import { initializeConnectorState, openHermesConnector } from '../../runner/hermes-connector/index.ts';
import { type HandoffSource, respondToOutput, targetFixture, publishTarget, verifyRefusedContinuation, type DedicatedEnvironment } from './dedicated-fixture.integration.ts';
import { loadHermesWorker } from '../hermes-worker-runtime.ts';

export async function verifyOpenCode(owner:Kysely<unknown>,env:DedicatedEnvironment,source:HandoffSource) {
  for (const profile of ['managed','external','approval']) {
    // A rejected model observation makes the native context ineligible for
    // reuse. Exercise it on its own target, separate from other fault cases.
    for (const isolated of [false,true]) {
      const server=new OpenCodeFixture();
      try {
        await exercise(owner,env,server,profile==='approval'?source:undefined,profile==='external',isolated);
      } finally { server.close(); }
    }
  }
}

async function exercise(owner:Kysely<unknown>,env:DedicatedEnvironment,server:OpenCodeFixture,handoff:HandoffSource|undefined,external:boolean,isolated:boolean) {
  const approval=!!handoff;
  const source=isolated?undefined:handoff;
  const {organizationId,http,bearer}=env;
  const target=targetFixture(env);
  if (source) {
    target.projectId=target.b.projectId=source.target.projectId;
    target.b.budgetPolicyId=source.target.b.budgetPolicyId;
  }
  const {b,projectId,sid,deployment}=target;
  const profile=approval?{outputApproval:true as const}:{};
  const options={...await server.listen(b,10086),...profile};
  const workspace=join(env.temp,'opencode-workspace-'+sid);
  await mkdir(workspace,{mode:0o700});
  const files=approval?{workspaceDirectory:workspace}:{};
  const {model}=options;
  const session=await new OpenCodeServer(options).createSession(AbortSignal.timeout(5000));
  await publishTarget(owner,env,target,{harness:'opencode',session,approval,sharedProject:!!source,external});
  const dir=join(env.temp,'opencode-connector-'+sid);
  await mkdir(dir,{mode:0o700});
  initializeConnectorState(dir);
  const native=new OpenCodeAdapter({...options,...files,stateDirectory:dir,nativeSessionId:session});
  const cert=await readFile(env.certPath), key=await readFile(env.keyPath);
  let rejectNext=false,retirements=0,missingReply=false;
  const grant=async()=>({expiresAt:Date.now()+30000});
  const connector=openHermesConnector({...files,tls:{cert,key,ca:cert},stateDirectory:dir,binding:b,harness:'opencode',hermes:native,
    controllerFingerprint256:new X509Certificate(cert).fingerprint256,authority:{
      ready:signal=>native.ready(signal),
      authorize:async(_identity,signal)=>{
        if (rejectNext) server.rejectAuth=true;
        await native.healthy(signal);
        return grant();
      },
      retireUnstarted:async()=>{
        assert.ok((rejectNext || missingReply) && !server.active);
        rejectNext=false;
        server.rejectAuth=false;
        retirements++;
        return true;
      },
      authorizeInteraction:grant,authorizeStop:grant,requestStop:async(identity,nativeRunId,signal)=>{
        const result=await native.inspect(nativeRunId,identity.nativeSessionId,signal);
        if (result.status==='failed') {
          server.active=false;
          native.writerExited(nativeRunId,identity.nativeSessionId);
          return {nativeRunId,writerExited:true};
        }
        if (result.status!=='completed' || server.active) return null;
        const servedModel=native.writerExited(nativeRunId,identity.nativeSessionId);
        assert.equal(servedModel,model);
        // Model a readiness probe observing the stopped container just
        // before the prior writer's terminal receipt becomes durable.
        if (stalled) await sql`UPDATE harniqo.hermes_execution_bindings
          SET ready_until=NULL WHERE runtime_instance_id=${b.runtimeInstanceId}`.execute(owner);
        return {nativeRunId,writerExited:true,servedModel};
      },
      hasNativeSession:(identity,signal)=>native.hasNativeSession(identity.nativeSessionId,signal),
      confirmTerminal:async(_identity,nativeRunId)=>({nativeRunId,writerExited:true,servedModel:model}),
    }});
  const stalled=!isolated && !approval && !external?await stalledOpenClaw(owner,env):undefined;
  let worker:Awaited<ReturnType<typeof loadHermesWorker>>|undefined;
  try {
    await new Promise<void>((resolve,reject)=>{
      connector.server.once('error',reject);
      connector.server.listen(10079,'127.0.0.1',resolve);
    });
    const configPath=join(env.temp,'opencode-worker.json');
    await writeFile(configPath,JSON.stringify({targets:[{...profile,binding:b,harness:'opencode',origin:'https://127.0.0.1:10079',
      caFile:env.certPath,certFile:env.certPath,keyFile:env.keyPath},...(stalled?[stalled.spec]:[])],concurrency:stalled?2:1,pollIntervalMs:100}));
    worker=await loadHermesWorker(configPath,env.workerDatabase);
    const path='/v1/organizations/'+organizationId+'/projects/'+projectId;
    const sessions=path+'/sessions/'+sid;
    assert.equal((await http(sessions+'/capabilities',env.other)).status,403);
    const targets=await (await http('/v1/workbench/deployments',bearer)).json() as {deployments:{id:string;harness:string}[]};
    assert.equal(targets.deployments.find(t=>t.id===deployment)?.harness,'opencode');
    await stalled?.restoreTrust();
    const adminPath=path+'/deployments/'+deployment;
    const lifecycle=async()=>{
      const response=await http(adminPath+'/lifecycle',bearer);
      assert.equal(response.status,200);
      return await response.json() as {active_runs:number;unreleased_attempts:number;ready_targets:number;external_release_id:string|null};
    };
    const policy=async(mode:string,revision:number)=>{
      const response=await fetch('https://127.0.0.1:10073'+adminPath+'/admission',{method:'PUT',
        headers:{authorization:'Bearer '+bearer,'idempotency-key':randomUUID(),'content-type':'application/json'},
        body:JSON.stringify({mode,expected_revision:revision})});
      assert.equal(response.status,200);
    };
    if(!approval) {
      assert.equal((await http(adminPath+'/lifecycle',bearer)).status,403);
      await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=true
        WHERE organization_id=${organizationId} AND project_id=${projectId} AND principal_id=${env.principalId}`.execute(owner);
      assert.equal((await http(adminPath+'/lifecycle',env.other)).status,403);
      const status=await lifecycle();
      assert.partialDeepStrictEqual(status,{kind:external?'external':'managed',mode:'accepting',
        active_runs:0,unreleased_attempts:0,enabled_targets:1,ready_targets:1});
      const capabilities=await (await http(sessions+'/capabilities',bearer)).json() as {release:{integration_mode:string;id:string}};
      assert.equal(capabilities.release.integration_mode,external?'external_native':'managed_native');
      assert.equal(status.external_release_id,external?capabilities.release.id:null);
      if(external){
        assert.equal((await http(adminPath+'/configuration',bearer)).status,422);
        assert.equal((await http(adminPath+'/preparations',bearer,{},randomUUID())).status,422);
        assert.equal((await http(adminPath+'/configuration/revisions',bearer,{expected_revision:1},randomUUID())).status,422);
        await assert.rejects(sql`UPDATE harniqo.run_targets SET deployment_revision_id=${randomUUID()}
          WHERE session_id=${sid}`.execute(owner),{code:'HQ051'});
        await assert.rejects(sql`INSERT INTO harniqo.legacy_runtime_links VALUES(${sid},${b.deploymentRevisionId},${capabilities.release.id})`.execute(owner),
          {code:'HQ051'});
      }
    }
    const request={deployment_revision_id:b.deploymentRevisionId,configuration_revision_id:b.configurationRevisionId,
      input_snapshot_id:b.inputSnapshotId as string,budget_policy_id:b.budgetPolicyId,prompt:'test'};
    const inputId=source?.inputId;
    async function mode() {
      const response=await http('/v1/workbench/deployments?include_history=true',bearer);
      const list=await response.json() as {deployments:{id:string;handoff_mode:string}[]};
      return list.deployments.find(t=>t.id===deployment)?.handoff_mode;
    }
    if (source) {
      assert.equal(await mode(),'fresh');
      const key=randomUUID(),url=sessions+'/branches';
      const body={source_run_id:source.runId,include_prompt:true,summary:'继续审阅',file_ids:[inputId],reserve_fresh:true};
      assert.equal((await http(url,env.other,body,key)).status,403);
      assert.equal((await http(url,bearer,{...body,reserve_fresh:undefined},key)).status,422);
      assert.equal((await http(url,bearer,{...body,file_ids:[randomUUID()]},key)).status,400);
      const [first,second]=await Promise.all([http(url,bearer,body,key),http(url,bearer,body,key)]);
      for (const receipt of [first,second]) {
        assert.equal(receipt.status,200);
        assert.deepEqual(await receipt.json(),{session_id:sid,reserved_fresh:true});
      }
      assert.equal((await http(url,bearer,{...body,summary:'改动'},key)).status,409);
      assert.equal((await http(url,bearer,body,randomUUID())).status,422);
      assert.equal((await http(sessions+'/branch',env.other)).status,403);
      const handoff=await (await http(sessions+'/branch',bearer)).json() as {transfer:{id:string}};
      assert.partialDeepStrictEqual(handoff,{branch:{source_harness:'octop',target_harness:'opencode',reserved_fresh:true,
        source_run_id:source.runId,source_session_id:source.target.sid,preparation:null},
        has_runs:false,summary:body.summary,source_prompt:'指令2',transfer:{files:[{file_object_id:inputId}]}});
      assert.equal(await mode(),'reserved');
      const directory=await http(path+'/deployments/'+deployment+'/branches',bearer);
      assert.partialDeepStrictEqual(await directory.json(),{branches:[{session_id:sid,source_run_id:source.runId,reserved_fresh:true}]});
      assert.notEqual(handoff.transfer.id,source.snapshotId);
      request.input_snapshot_id=handoff.transfer.id;
      assert.equal((await http(sessions+'/runs',bearer,{...request,required_capabilities:[]},randomUUID())).status,409);
      assert.equal(server.prompts.length,0);
    }
    const send=(prompt:string,required_capabilities:string[])=>http(sessions+'/runs',bearer,{...request,prompt,required_capabilities},randomUUID());
    if (!approval) for (const feature of ['tool_approval','files']) assert.equal((await send('blocked',[feature])).status,422);
    if (isolated) {
      const fault=approval?'model_authorization':'model_mismatch';
      await verifyFailure(fault,'new_session');
      missingReply=true;
      await verifyRefusedContinuation(env,path,await send('拒绝复用未经核对的模型结果',['native_resume']),()=>server.active);
      assert.equal(retirements,1);
      assert.equal(server.prompts.length,1);
      assert.equal(server.creates,1);
      console.info(JSON.stringify({scope:'M4-07 unsafe continuation refused',external,approval,fault,prompts:server.prompts.length,retirements}));
      return;
    }
    const healthy:string[]=[];
    await stalled?.start();
    for (const n of [1,2]) {
      const promptText=source && n===1?'继续审阅\n\n指令2':'相同指令';
      const payload={...request,prompt:promptText,required_capabilities:[n===1?'new_session':'native_resume',
        ...(approval?['files','tool_approval']:[])],...(source && n===1?{handoff_source_run_id:source.runId}:{})};
      const key=randomUUID();
      const response=await http(sessions+'/runs',bearer,payload,key);
      assert.equal(response.status,202);
      if (source && n===1) {
        assert.equal(await mode(),'unavailable');
        assert.equal((await http(sessions+'/runs',bearer,payload,key)).status,202);
        assert.equal((await http(sessions+'/runs',bearer,payload,randomUUID())).status,409);
      }
      const {run_id}=await response.json() as {run_id:string};
      const run=path+'/runs/'+run_id;
      const deadline=Date.now()+12000;
      const dispatchDeadline=stalled?Date.now()+5000:deadline;
      while (!server.active && Date.now()<dispatchDeadline) await delay(50);
      assert.ok(server.active,stalled?'OpenCode was blocked behind OpenClaw inspection':'OpenCode command did not reach Server');
      healthy.push(run_id);
      if(external && n===1){
        await policy('draining',1);
        assert.partialDeepStrictEqual(await lifecycle(),{mode:'draining',active_runs:1,unreleased_attempts:1});
        assert.equal(server.active,true);
      }
      const content='文件内容 '+n;
      if (approval) {
        const prompt=(server.prompts[n-1]?.parts as {text:string}[])[0]!.text;
        assert.ok(prompt.startsWith(promptText));
        const match=/filePath=(harniqo-run-[0-9a-f-]{36}\/outputs\/)<filename>/u.exec(prompt);
        assert.ok(match);
        const root=join(workspace,match[1]!,'..');
        const manifest=JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));
        assert.equal(manifest.snapshotId,request.input_snapshot_id);
        assert.equal(manifest.files[0].uploadId,inputId);
        assert.deepEqual(await readFile(join(root,'inputs',inputId!)),source!.input);
        const file=match[1]+'result.txt';
        server.requestWrite(file,content);
        await respondToOutput(env,path,run_id,n,deadline,server.decisions);
        assert.equal(server.decisions[n-1],n===1?'reject':'once');
        if (n===2) await writeFile(join(workspace,file),content,{mode:0o600,flag:'wx'});
      } else assert.deepEqual(server.prompts[n-1]?.parts,[{type:'text',text:'相同指令'}]);
      assert.deepEqual(server.prompts[n-1]?.model,{providerID:'harniqo',modelID:model});
      const text='已处理第'+n+'轮';
      server.finish(text,n*10);
      for (;;) {
        const snapshot=await (await http(run+'?include_output=true',bearer)).json() as {run:{state:string};output:{text:string}};
        if (snapshot.run.state==='succeeded') {
          if (stalled) assert.equal((await lifecycle()).ready_targets,1,'ready for immediate follow-up');
          assert.equal(snapshot.output.text,text);
          await verifyRuntimeRun(url=>http(url,bearer),{organizationId,projectId,sessionId:sid,
            runId:run_id,harness:'opencode',state:'succeeded'});
          assert.partialDeepStrictEqual(snapshot,{run:{native_session:{native_id:session}}});
          break;
        }
        if (Date.now()>=deadline) {
          const {rows}=await sql<{reason:string|null}>`SELECT platform->'payload'->>'reason' AS reason FROM harniqo.run_events
            WHERE run_id=${run_id} AND platform IS NOT NULL ORDER BY seq DESC LIMIT 1`.execute(owner);
          assert.fail('OpenCode turn '+n+' state '+snapshot.run.state+' '+String(rows[0]?.reason));
        }
        await delay(50);
      }
      assert.partialDeepStrictEqual(await (await http(run+'/usage',bearer)).json(),
        {records:[{source:'opencode_message_usage',tokens:{total:n*10}}]});
      if (approval) {
        const page=await (await http(run+'/events?after=0&limit=32&include_native=true',bearer)).json() as {
          events:{source?:{type:string;payload:unknown}}[]};
        assert.equal(page.events.filter(e=>e.source?.type==='tool.started').length,1);
        assert.partialDeepStrictEqual(page.events.find(e=>e.source?.type==='tool.completed')?.source?.payload,
          {outcome:n===1?'failed':'succeeded'});
        assert.ok(!JSON.stringify(page).includes('never-send'));
        assert.ok(!JSON.stringify(page).includes(content));
        const {artifacts}=await (await http(run+'/artifacts',bearer)).json() as {artifacts:{id:string}[]};
        assert.equal(artifacts.length,n-1);
        if (n===2) {
          const file=path+'/artifacts/'+artifacts[0]!.id+'/content';
          assert.equal(await (await http(file,bearer)).text(),content);
          assert.equal((await http(file,env.other)).status,403);
        }
      }
      if(external && n===1){
        assert.partialDeepStrictEqual(await lifecycle(),{mode:'draining',active_runs:0,unreleased_attempts:0});
        assert.equal((await send('blocked',['new_session'])).status,409);
        assert.equal(server.prompts.length,1);
        await policy('accepting',2);
      }
      const page=await (await http('/v1/workbench/tasks',bearer)).json() as {items:{id:string;target:{harness:string}}[]};
      assert.equal(page.items.find(item=>item.id===run_id)?.target.harness,'opencode');
    }
    assert.equal(server.creates,1);
    assert.equal(server.prompts.length,2);
    assert.notEqual(server.prompts[0]?.messageID,server.prompts[1]?.messageID);
    await stalled?.recover(healthy);
    // Keep both user prompts. On the external target leave the latest turn
    // intact and remove only the first reply, one native page further back.
    const index=external?1:server.messages.length-1;
    if(external) server.pageSize=2;
    const removed=server.messages.splice(index,1)[0]!;
    assert.equal(removed.info.role,'assistant');
    missingReply=true;
    await verifyRefusedContinuation(env,path,await send('继续上次任务',['native_resume']),()=>server.active);
    assert.equal(retirements,1);
    assert.equal(server.prompts.length,2);
    assert.equal(server.creates,1);
    server.messages.splice(index,0,removed);
    missingReply=false;
    console.info(JSON.stringify({scope:'M4-03 missing reply',external,approval,earlier:external,prompts:server.prompts.length,retirements}));
    const failures=approval?['file_boundary']:['native_authorization',external?'external_read':'session_model'];
    for (const fault of failures) await verifyFailure(fault,'native_resume');

    async function verifyFailure(fault:string,capability:'native_resume'|'new_session') {
      const reason=fault==='external_read'?'file_boundary':fault==='session_model'?'model_mismatch':fault;
      rejectNext=reason==='native_authorization';
      const previous:number=server.prompts.length;
      const sent=await send('核对错误提示',[capability]);
      assert.equal(sent.status,202);
      const {run_id}=await sent.json() as {run_id:string};
      const run=path+'/runs/'+run_id;
      const deadline=Date.now()+12000;
      if (reason!=='native_authorization') {
        while (!server.active && Date.now()<deadline) await delay(40);
        assert.ok(server.active,'no prompt for '+reason);
        if (fault==='file_boundary') server.requestWrite('../private.txt','private-bytes');
        else {
          if (fault==='session_model') {
            // Force the readiness pass to observe the mismatch before the
            // reply arrives. New admissions close, the original Run must settle.
            server.session!.model={providerID:'harniqo',id:'changed'};
            for (;;) {
              const page=await http('/v1/workbench/deployments',bearer);
              assert.equal(page.status,200);
              const {deployments}=await page.json() as {deployments:{id:string}[]};
              if (!deployments.some(row=>row.id===deployment)) break;
              assert.ok(Date.now()<deadline,'wrong session model remained available');
              await delay(80);
            }
          }
          server.finish('private-bytes',12,fault==='model_mismatch'?'other-model':model);
          if (fault==='external_read') {
            const message=server.messages.at(-1)!;
            message.parts.push({type:'tool',id:'prt_read',tool:'read',callID:'call_read',sessionID:session,
              messageID:message.info.id,state:{status:'completed',time:{start:1,end:2},input:{filePath:'../private.txt'}}});
          }
          if (reason==='model_authorization') server.messages.at(-1)!.info.error={
            name:'APIError',data:{statusCode:403,message:'private-key-error'}};
        }
      }
      for (;;) {
        const response=await http(run+'?include_output=true',bearer);
        assert.equal(response.status,200);
        const snapshot=await response.json() as {run:{state:string};recovery?:{category:string}};
        if (snapshot.run.state==='failed') {
          assert.equal(snapshot.recovery?.category,reason);
          assert.doesNotMatch(JSON.stringify(snapshot),/private-bytes|private-key-error|private\.txt/u);
          break;
        }
        assert.ok(Date.now()<deadline,'OpenCode '+reason+' remained '+snapshot.run.state);
        await delay(60);
      }
      const history=await (await http(run+'/events?after=0&limit=32&include_native=true',bearer)).json() as {
        events:{platform?:{payload:{reason?:string}}}[]};
      assert.equal(history.events.at(-1)?.platform?.payload.reason,reason);
      assert.doesNotMatch(JSON.stringify(history),/private-bytes|private-key-error|private\.txt/u);
      assert.equal(server.prompts.length,previous+(reason==='native_authorization'?0:1));
      if (reason==='native_authorization') assert.equal(retirements,2);
      if (fault==='file_boundary') assert.equal(server.decisions.at(-1),'reject');
      assert.deepEqual(await (await http(run+'/artifacts',bearer)).json(),{artifacts:[]});
      console.info(JSON.stringify({scope:'M4-03 failure',external,approval,fault,reason,artifacts:0}));
    }
  } finally {
    await worker?.stop();
    await stalled?.close();
    await connector.close();
    native.close();
  }
  if(source) await verifyComparison(owner,env,source,target);
}
