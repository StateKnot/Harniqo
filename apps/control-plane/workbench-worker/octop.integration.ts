import { verifyRuntimeRun } from './verify-runtime-run.ts';
import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Kysely } from 'kysely';
import { OctopAdapter } from '../../../packages/adapters/octop/adapter.ts';
import { openOctopFixture } from '../../runner/hermes-connector/octop.fixture.ts';
import { initializeConnectorState, openHermesConnector } from '../../runner/hermes-connector/index.ts';
import { respondToOutput, uploadInput, targetFixture, publishTarget, type DedicatedEnvironment } from './dedicated-fixture.integration.ts';
import { loadHermesWorker } from '../hermes-worker-runtime.ts';

export async function verifyOctop(owner:Kysely<unknown>,env:DedicatedEnvironment) {
  for (const approval of [false,true]) {
    const workspace=approval?join(env.temp,'octop-files'):undefined;
    if (workspace) await mkdir(workspace,{mode:0o700});
    const server=await openOctopFixture(workspace,randomUUID());
    try {
      const source=await exercise(owner,env,server,workspace);
      if (source) return source;
    }
    finally {server.close();}
  }
  throw Error("missing Octop transfer source");
}

async function exercise(owner:Kysely<unknown>,env:DedicatedEnvironment,server:Awaited<ReturnType<typeof openOctopFixture>>,workspace?:string) {
  const approval=!!workspace;
  const files=workspace?{workspaceDirectory:workspace}:{};
  const {organizationId,http,bearer}=env;
  const target=targetFixture(env);
  const {b,projectId,sid,deployment}=target;
  const service=server.connect();
  const thread=await service.provision(AbortSignal.timeout(3000));
  await publishTarget(owner,env,target,{harness:'octop',session:thread,approval});
  const dir=join(env.temp,'octop-connector-'+sid);
  await mkdir(dir,{mode:0o700});
  initializeConnectorState(dir);
  const native=new OctopAdapter({...files,service,binding:b,thread,stateDirectory:dir,timeoutMs:15000});
  const cert=await readFile(env.certPath),key=await readFile(env.keyPath);
  const grant=async()=>({expiresAt:Date.now()+30000});
  const connector=openHermesConnector({...files,tls:{cert,key,ca:cert},stateDirectory:dir,binding:b,harness:'octop',hermes:native,
    controllerFingerprint256:new X509Certificate(cert).fingerprint256,authority:{
      ready:signal=>native.healthy(signal),authorize:grant,authorizeStop:grant,authorizeInteraction:grant,
      requestStop:async(identity,nativeRunId,signal)=>{
        await native.abort(nativeRunId,identity.nativeSessionId,signal);
        const servedModel=native.writerExited(nativeRunId,identity.nativeSessionId);
        return {nativeRunId,writerExited:true,...(servedModel?{servedModel}:{})};
      },
      hasNativeSession:(identity,signal)=>native.hasNativeSession(identity.nativeSessionId,signal),
      confirmTerminal:async()=>null,
    }});
  let worker:Awaited<ReturnType<typeof loadHermesWorker>>|undefined;
  try {
    await new Promise<void>((resolve,reject)=>{
      connector.server.once('error',reject);
      connector.server.listen(10079,'127.0.0.1',resolve);
    });
    const configPath=join(env.temp,'octop-worker.json');
    await writeFile(configPath,JSON.stringify({targets:[{...(approval?{outputApproval:true}:{}),binding:b,harness:'octop',origin:'https://127.0.0.1:10079',
      caFile:env.certPath,certFile:env.certPath,keyFile:env.keyPath}],concurrency:1,pollIntervalMs:100}));
    worker=await loadHermesWorker(configPath,env.workerDatabase);
    const path='/v1/organizations/'+organizationId+'/projects/'+projectId;
    const sessions=path+'/sessions/'+sid;
    const deployments=await (await http('/v1/workbench/deployments',bearer)).json() as {deployments:{id:string;harness:string}[]};
    assert.equal(deployments.deployments.find(d=>d.id===deployment)?.harness,'octop');
    const caps=await (await http(sessions+'/capabilities',bearer)).json() as {missing:string[];required_capabilities:string[]};
    assert.equal(caps.required_capabilities.includes('files'),approval);
    assert.deepEqual(caps.missing,[]);
    const request={deployment_revision_id:b.deploymentRevisionId,configuration_revision_id:b.configurationRevisionId,
      input_snapshot_id:b.inputSnapshotId as string,budget_policy_id:b.budgetPolicyId};
    const send=(prompt:string,required_capabilities:string[])=>http(sessions+'/runs',bearer,{...request,prompt,required_capabilities},randomUUID());
    const input=Buffer.from('Octop 原始资料');
    const uploaded=approval?await uploadInput(env,path,input):undefined;
    if (uploaded) request.input_snapshot_id=uploaded.snapshotId;
    for (const unsupported of approval?['strong_stop']:['tool_approval','files','strong_stop']) assert.equal((await send('blocked',[unsupported])).status,422);
    let lastRun='';
    for (const n of approval?[1,2]:[1,2,3,4]) {
      server.settings.hold=n===3;
      if (n===2 && !approval) server.settings.usage='missing';
      if (n===1 && approval) server.settings.usage='sources';
      if (n===2 && approval) server.settings.usage='normal';
      if (n===4) server.settings.evidence='mixed';
      const sent=await send('指令'+n,[n===1?'new_session':'native_resume','usage',...(approval?['tool_approval','files']:[])]);
      assert.equal(sent.status,202);
      const {run_id}=await sent.json() as {run_id:string};
      lastRun=run_id;
      const run=path+'/runs/'+run_id;
      assert.equal((await http(run,env.other)).status,403);
      const deadline=Date.now()+12000;
      if (workspace && uploaded) {
        await respondToOutput(env,path,run_id,n,deadline,server.settings.decisions);
        const prompt=String(server.settings.calls[n-1]?.text);
        const root=/file_path=\/(harniqo-run-[0-9a-f-]{36})\/outputs/u.exec(prompt)?.[1];
        assert.ok(root);
        assert.deepEqual(await readFile(join(workspace,root,'inputs',uploaded.inputId)),input);
        assert.equal(server.settings.decisions[n-1],n===1?'reject':'approve');
      }
      let stopped=false;
      for (;;) {
        const snapshot=await (await http(run+'?include_output=true',bearer)).json() as {
          run:{state:string;revision:number};output?:{text:string};recovery?:{category:string}};
        const {state,revision}=snapshot.run;
        if (n===3 && state==='running' && !stopped) {
          const stop=await http(run+'/stop',bearer,{reason:'user_requested',expected_run_revision:revision},randomUUID());
          assert.equal(stop.status,202);
          stopped=true;
        }
        if (['succeeded','cancelled','failed'].includes(state)) {
          assert.equal(state,n===4?'failed':n===3?'cancelled':'succeeded');
          await verifyRuntimeRun(url=>http(url,bearer),{organizationId,projectId,sessionId:sid,
            runId:run_id,harness:'octop',state:n===4?'failed':n===3?'cancelled':'succeeded'});
          if (n<=2) {
            assert.equal(snapshot.output?.text,'reply-'+n);
            if (approval) {
              const {artifacts}=await (await http(run+'/artifacts',bearer)).json() as {artifacts:{id:string}[]};
              assert.equal(artifacts.length,n-1);
              if (n===2) {
                const file=path+'/artifacts/'+artifacts[0]!.id+'/content';
                assert.equal(await (await http(file,bearer)).text(),server.settings.args.content);
                assert.equal((await http(file,env.other)).status,403);
              }
            }
            assert.partialDeepStrictEqual(snapshot,{run:{native_session:{native_id:native.nativeSessionId}}});
            const usage=await (await http(run+'/usage',bearer)).json() as {records:unknown[]};
            assert.equal(usage.records.length,1);
            if (server.settings.usage!=='normal') assert.equal(Object.hasOwn(usage.records[0] as object,'tokens'),false);
            const inputTokens=n*10+(approval?20:0),outputTokens=approval?6:2;
            assert.partialDeepStrictEqual(usage.records[0],server.settings.usage!=='normal'
              ?{source:'unavailable',precision:'unknown',cost:{precision:'unknown'}}
              :{source:'octop_service_usage',precision:'actual',model:'test-model',cost:{precision:'unknown'},
                tokens:{input:inputTokens,output:outputTokens,total:inputTokens+outputTokens}});
          } else {
            assert.equal(snapshot.output?.text,'');
            assert.doesNotMatch(JSON.stringify(snapshot),/reply-|private/u);
            if (n===4) assert.equal(snapshot.recovery?.category,'model_mismatch');
          }
          break;
        }
        assert.ok(Date.now()<deadline,'Octop '+n+' remained '+state);
        await delay(40);
      }
    }
    assert.equal(server.settings.creates,1);
    if (uploaded) return {target,runId:lastRun,input,...uploaded};
    assert.equal(server.settings.cancels,1);
    assert.deepEqual(server.settings.calls.map(c=>c.text),['指令1','指令2','指令3','指令4']);
  } finally {
    await worker?.stop();
    await connector.close();
    native.close();
  }
}
