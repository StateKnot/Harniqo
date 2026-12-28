import assert from 'node:assert/strict';
import { request } from 'node:https';
import { buffer } from 'node:stream/consumers';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { initializeConnectorState, openHermesConnector } from '../../runner/hermes-connector/index.ts';
import { verifyVmDispatch } from './vm-dispatch.integration.ts';
import { verifyDispatchRecovery } from './dispatch.integration.ts';
import { loadS3ObjectStore, ObjectStoreError } from '../workbench-assets/object-store.ts';
import { createRunnerApi, runnerPolicyId } from './api.ts';
import { claimAssignment } from './dispatch.ts';
import { loadRunnerAuthority } from './authority.ts';
import { mintEnrollment, revokeRunner } from './store.ts';
type Scope = { organizationId:string; projectId:string; principalId:string; deploymentId:string; executionTargetId:string; platformEpoch:string };
type Env = {desktopStream?:(runId:string,lastSeq:number)=>Promise<void>;desktopCancellation?:(runId:string,phase:'stop'|'reopen')=>Promise<void>;settlePendingStop:()=>Promise<void>;projectUrl:string;token:string;temp:string;certPath:string;keyPath:string;ownerUrl:URL;runnerUrl:URL;operatorUrl:URL;gatewayUrl:URL;runtimeUrl:URL;
  platform:Parameters<typeof createRunnerApi>[0]['platform']};

export async function verifySupervisorHttp(scope:Scope,env:Env) {
  const { binding: bindModule, supervisor } = {
    binding: new URL('../../../deploy/workbench/configuration-binding.mjs',import.meta.url),
    supervisor: new URL('../../runner/supervisor/service.mjs',import.meta.url),
  };
  const { bindConfiguration }=await import(bindModule.href);
  const { startSupervisor }=await import(supervisor.href);
  const client = async (url:string,body?:object,expected=200)=>{
    const response=await fetch(url,{headers:{authorization:'Bearer '+env.token,...(body && {'content-type':'application/json','idempotency-key':randomUUID()})},
      ...(body && {method:'POST',body:JSON.stringify(body)}),redirect:'error',signal:AbortSignal.timeout(5000)});
    const payload=await response.json();
    assert.equal(response.status,expected,`workbench ${new URL(url).pathname} ${payload.code ?? ''}`);
    return payload;
  };
  const catalog = new URL('/v1/workbench/deployments',env.projectUrl).href;
  const {published} = await client(env.projectUrl+'/deployments/'+scope.deploymentId+'/configuration');
  const [owner,runner,operator]=[env.ownerUrl,env.runnerUrl,env.operatorUrl].map(url=>new Pool({connectionString:url.href,max:4})) as [Pool,Pool,Pool];
  const shutdown = new AbortController();
  const poolId=randomUUID(), sessionId=randomUUID(), runtimeInstanceId=randomUUID(), inputSnapshotId=randomUUID();
  const tokenFile=join(env.temp,'supervisor-enrollment'), state=join(env.temp,'supervisor-state');
  const nativeState=join(env.temp,'supervisor-connector-ledger'), workspace=join(env.temp,'supervisor-workspace');
  const assets=await loadS3ObjectStore(process.env.HARNIQO_ASSETS_FILE!);
  const inputBytes=randomBytes(300123);
  const outputBytes=Buffer.from('verified artifact from the selected Hermes Attempt');
  const output={uploadId:randomUUID(),filename:'result.txt',mediaType:'text/plain',byteSize:outputBytes.length,
    sha256:createHash('sha256').update(outputBytes).digest('hex')};
  let uploadedId='', frozenId='';
  let server:ReturnType<typeof createRunnerApi>|undefined, native:ReturnType<typeof openHermesConnector>|undefined;
  let running:Promise<void>|undefined;
  const issues:string[]=[];
  let observed='';
  const progress = async (label:string,predicate:()=>Promise<boolean>,timeout=15000) => {
    const end=Date.now()+timeout;
    while(!await predicate()) {
      assert.ok(Date.now()<end,`${label}; ${observed}; supervisor issues: ${issues.slice(-4).join(', ')}`);
      await delay(100);
    }
  };
  try {
    await Promise.all([state,nativeState,workspace].map(p=>mkdir(p,{mode:0o700})));
    initializeConnectorState(nativeState);
    const provision=async(sessionId:string,runtimeInstanceId:string,inputSnapshotId:string)=>{
      const admin = await owner.connect();
      try {
        await admin.query('BEGIN');
        const result=await bindConfiguration(admin,{organizationId:scope.organizationId,projectId:scope.projectId,
          deploymentId:scope.deploymentId,principalId:scope.principalId,deploymentRevisionId:published.deployment_revision_id,
          runtimeInstanceId,sessionId,workspaceId:randomUUID(),inputSnapshotId,platformEpoch:scope.platformEpoch});
        await admin.query('SELECT harniqo.configure_runner_route($1,$2,$3,$4,$5)',[scope.organizationId,scope.projectId,sessionId,poolId,scope.platformEpoch]);
        await admin.query('COMMIT');
        return result.binding;
      } catch(error) {await admin.query('ROLLBACK');throw error;} finally {admin.release();}
    };
    const binding=await provision(sessionId,runtimeInstanceId,inputSnapshotId);
    const adminScope={...scope,poolId};
    const bootstrap=await mintEnrollment(owner,adminScope,1);
    await writeFile(tokenFile,bootstrap.token,{mode:0o600});
    const cert=await readFile(env.certPath), key=await readFile(env.keyPath);
    const leafIssuer=join(env.temp,'runner-ca.pem'), issuerKey=join(env.temp,'runner-ca-key.pem');
    const openssl = process.env.HARNIQO_TEST_OPENSSL ?? process.env.PATH?.split(delimiter).map(p=>join(p,'openssl')).find(existsSync);
    assert.ok(openssl,'OpenSSL 3 or later required to issue client certificates');
    execFileSync(openssl,['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-sha256','-days','3',
      '-subj','/CN=Harniqo fixture Runner CA','-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign',
      '-keyout',issuerKey,'-out',leafIssuer],{stdio:'ignore',timeout:5000});
    const authority=await loadRunnerAuthority(openssl,leafIssuer,issuerKey);
    // Lose the first PUT receipt after the backing store has persisted it.
    // The next delivery must verify and publish the old key, without restarting Hermes.
    let writes=0;
    const unreliable={...assets,put:async(...args:Parameters<typeof assets.put>)=>{
      await assets.put(...args);
      if (++writes===1) throw new ObjectStoreError('unavailable');
    }};
    const brokerKey=randomBytes(32);
    const vmKeys=new Map([[createHash('sha256').update(brokerKey).digest('hex'),brokerKey]]);
    server=createRunnerApi({db:runner,vmKeys,assets:unreliable,authority,tls:{cert,key},platform:env.platform,pollMs:300});
    const transfers:{offset:string|null;sent:number}[]=[];
    const receipts:string[]=[];
    server.addHook('onSend',async (req,reply,payload)=>{
      // Simulate a Runner link that drops twice after 130000 bytes, well
      // before a full connector chunk. Allow the third response to finish.
      if (req.url.endsWith('/input/'+uploadedId) && reply.statusCode===200) {
        const data=await buffer(payload as AsyncIterable<Uint8Array>);
        const sent=transfers.length<2 ? Math.min(130000,data.length) : data.length;
        transfers.push({offset:req.headers['x-harniqo-input-offset']?.toString()??null,sent});
        return data.subarray(0,sent);
      }
      if (req.url==='/runner/v1/events:batch' && reply.statusCode===200) {
        receipts.push(String(payload));
        if (receipts.length===1) {reply.code(503);return '{}';}
      }
      return payload;
    });
    await server.listen({host:'127.0.0.1',port:10069});
    const answer='Hermes reply through the enrolled Runner';
    const nativeId='run_'+randomBytes(16).toString('hex');
    const cancellableId='run_'+randomBytes(16).toString('hex');
    let starts=0,stops=0,cancelProofRequests=0;
    let question: import('@harniqo/hermes-adapter').HermesQuestion | undefined={
      promptId:randomBytes(16).toString('hex'),generation:1,question:'输入标题',choices:[],multiple:false};
    let approval: import('@harniqo/hermes-adapter').HermesApproval | undefined;
    const decisions: string[] = [];
    let confirmCancelledWriter=false,allowCompletion=false,stopRequested=false;
    const measured={model:published.option.model,tokens:{input:19,output:4,total:23}};
    const cursors:(number|null)[]=[];
    native=openHermesConnector({binding,stateDirectory:nativeState,workspaceDirectory:workspace,maxOutputBytes:published.option.limits.max_output_bytes,
      tls:{cert,key,ca:cert},controllerFingerprint256:new X509Certificate(cert).fingerprint256,
      authority:{ready:async()=>true,configurationDigest:async()=>published.configuration_sha256,
        authorize:async a=>a.runtimeInstanceId===runtimeInstanceId && a.configurationSha256===published.configuration_sha256 ? {expiresAt:Date.now()+15000} : null,
        authorizeInteraction:async()=>({expiresAt:Date.now()+15000}),
        authorizeStop:async()=>({expiresAt:Date.now()+15000}),hasNativeSession:async()=>true,
        confirmTerminal:async(_a,id)=>{assert.equal(id,nativeId);stops++;return {nativeRunId:id,writerExited:true};},
        requestStop:async(_a,id)=>{
          if(id===cancellableId) {
            cancelProofRequests++;
            if(!confirmCancelledWriter) return null;
          } else { assert.equal(id,nativeId); }
          stops++;
          return {nativeRunId:id,writerExited:true};
        }},
      hermes:{attach:async nativeSessionId=>({nativeSessionId}),start:async input=>{
        const prompt=input.text.split('\n\n')[0];
        assert.equal(prompt,starts===0?'Runner integration instruction':'Cancel this running instruction');
        const expectedSnapshot=starts===0 ? frozenId : inputSnapshotId;
        assert.ok(input.text.includes('attempt_id='+input.idempotencyKey+'; input_snapshot_id='+expectedSnapshot+'.'));
        if (!starts) {
          const staged=join(workspace,'harniqo-run-'+input.idempotencyKey,'inputs',uploadedId);
          assert.deepEqual(await readFile(staged),inputBytes);
          const attemptId=input.idempotencyKey;
          const params=[attemptId,output.filename,output.mediaType,output.byteSize,output.sha256];
          approval={promptId:randomBytes(16).toString('hex'),generation:1,attemptId,
            filename:output.filename,mediaType:output.mediaType,byteSize:output.byteSize,contentSha256:output.sha256,
            parametersSha256:createHash('sha256').update(JSON.stringify(params)).digest('hex')};
        }
        starts++;return {nativeRunId:starts===1?nativeId:cancellableId,replayed:false};},
        async *followEvents(id,after) {
          if (id===cancellableId) {
            if(env.desktopStream) {
              for(let seq=(after??-1)+1;seq<=1000;seq++)
                yield {run_id:id,seq,event:'message.delta',delta:'界'+seq+'|'};
            }
            return;
          }
          cursors.push(after);
          if (after===null) {
            yield {run_id:id,seq:0,event:'message.delta',delta:'Reading attachment'};
            yield {run_id:id,seq:1,event:'tool.started',tool:'read_file',tool_call_id:'read_attachment',preview:'unprojected'};
            yield {run_id:id,seq:2,event:'tool.completed',tool_call_id:'read_attachment',error:false,duration:0.015};
            yield {run_id:id,seq:3,event:'subagent.start',subagent_id:'sa-0-abcd1234',goal:'unprojected'};
            yield {run_id:id,seq:4,event:'subagent.complete',subagent_id:'sa-0-abcd1234',status:'error',summary:'unprojected'};
            for (let seq=5;seq<32;seq++) yield {run_id:id,seq,event:'private'};
          } else if (after===31) yield {run_id:id,seq:32,event:'message.delta',delta:' done'};
        },
        respondApproval:async(id,_session,prompt,decision)=>{
          assert.equal(id,nativeId);
          assert.deepEqual(prompt,approval);
          decisions.push(decision);
          assert.equal(decision,'allow');
          const dest=join(workspace,'harniqo-run-'+prompt.attemptId,'outputs',output.uploadId);
          await writeFile(dest+'.data',outputBytes,{mode:0o600});
          await writeFile(dest+'.json',JSON.stringify(output),{mode:0o600});
          approval=undefined;
          return {resolved:true};
        },
        answerQuestion:async(id,_session,prompt,value)=>{
          assert.equal(id,nativeId);
          assert.deepEqual(prompt,question);
          assert.equal(value,'明细');
          question=undefined;
          return {resolved:true};
        },
        inspect:async(nativeRunId,nativeSessionId)=>approval ? {nativeRunId,nativeSessionId,status:'waiting_for_approval',approval}
          : question ? {nativeRunId,nativeSessionId,status:'running',question}
          : nativeRunId===cancellableId && stopRequested
          ? {nativeRunId,nativeSessionId,status:'cancelled',tokens:{input:7}}
          : nativeRunId===cancellableId || !allowCompletion ? {nativeRunId,nativeSessionId,status:'running'}
          : {nativeRunId,nativeSessionId,status:'completed',output:answer,...measured},
        readReply:async()=>answer}});
    await new Promise<void>((resolve,reject)=>{native!.server.once('error',reject);native!.server.listen(10079,'127.0.0.1',resolve);});
    assert.deepEqual(await client(catalog),{deployments:[]},'no Runner heartbeat or runtime has been advertised');
    const config={platformOrigin:'https://127.0.0.1:10069',platformId:env.platform.platform_id,platformEpoch:scope.platformEpoch,
      organizationId:scope.organizationId,projectId:scope.projectId,executionTargetId:scope.executionTargetId,
      buildId:'runner-integration',platformCaFile:env.certPath,stateDirectory:state,tokenFile,
      targets:[{runtimeInstanceId,origin:'https://127.0.0.1:10079',caFile:env.certPath,certFile:env.certPath,keyFile:env.keyPath}]};
    running=Promise.resolve(startSupervisor(config,{signal:shutdown.signal,onIssue:(code:string,error?:Error)=>issues.push(error && /^[a-z0-9_.-]{1,100}$/iu.test(error.message) ? code+'/'+error.message : code)}))
      .catch(err=>{issues.push(err instanceof Error ? err.message : 'supervisor_error');});
    await progress('Runner enrollment → negotiation → target offer',async()=>(await client(catalog)).deployments.some((d:{session_id:string})=>d.session_id===sessionId));
    const {deployments:[target]}=await client(catalog);
    const submit={deployment_revision_id:target.deployment_revision_id,configuration_revision_id:target.configuration_revision_id,
      budget_policy_id:target.budget_policy_id,input_snapshot_id:target.input_snapshot_id,prompt:'Runner integration instruction',required_capabilities:[]};
    const submitUrl=env.projectUrl+'/sessions/'+sessionId+'/runs';
    const view=await client(catalog+'?include_history=true');
    assert.equal(view.deployments.find((d:{session_id:string})=>d.session_id===sessionId).can_upload,true);
    const metadata={filename:'sample.txt',media_type:'text/plain',size_bytes:inputBytes.length,
      sha256:createHash('sha256').update(inputBytes).digest('hex'),purpose:'input'};
    const ticket=await client(env.projectUrl+'/uploads',metadata,201);
    const data=await fetch(new URL(ticket.upload_path,env.projectUrl),{method:'PUT',redirect:'error',
      headers:{authorization:'Bearer '+env.token,'content-type':'application/octet-stream'},body:new Uint8Array(inputBytes)});
    assert.equal(data.status,204);
    const uploaded=await client(env.projectUrl+'/uploads/'+ticket.upload_id+'/complete',
      {sha256:metadata.sha256,size_bytes:metadata.size_bytes});
    uploadedId=uploaded.file.file_object_id;
    frozenId=(await client(env.projectUrl+'/input-snapshots',{upload_ids:[uploadedId]},201)).id;
    const {publishRateCard}=await import(new URL('../../../deploy/workbench/rate-card.mjs',import.meta.url).href);
    const publish=async (spec:object,action='publish',projectId=scope.projectId)=>{
      const db=await owner.connect();
      try {
        await db.query('BEGIN');
        const result=await publishRateCard(db,[action,scope.organizationId,projectId,scope.deploymentId,
          published.deployment_revision_id,'price.json'],async()=>JSON.stringify(spec));
        await db.query('COMMIT');
        return result;
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      } finally { db.release(); }
    };
    const prices={price_version:randomUUID(),previous_version:null,currency:'CNY',
      input_per_million:'1.000001',output_per_million:'3.5',environment_per_second:'0.000000001'};
    await assert.rejects(publish(prices,'publish',randomUUID()),/DEPLOYMENT_REVISION_NOT_FOUND/);
    await assert.rejects(publish({...prices,input_per_million:1}),/INVALID_RATE_CARD/);
    await assert.rejects(publish({...prices,output_per_million:null}),/INVALID_RATE_CARD/);
    const [publishedPrice,replayed]=await Promise.all([publish(prices),publish(prices)]);
    assert.deepEqual(replayed,publishedPrice);
    await assert.rejects(publish({...prices,output_per_million:'4'}),/RATE_CARD_VERSION_CONFLICT/);
    const {run_id}=await client(submitUrl,{...submit,input_snapshot_id:frozenId},202);
    const later={...prices,price_version:randomUUID(),previous_version:prices.price_version,
      output_per_million:'5',environment_per_second:'0.000000003'};
    await publish(later);
    await assert.rejects(publish(prices),/RATE_CARD_HEAD_CHANGED/);
    await assert.rejects(owner.query('DELETE FROM harniqo.run_rate_snapshots WHERE run_id=$1',[run_id]),/immutable configuration/);
    const allocationCost=(durationMs:number,card:typeof prices|typeof later,units:number)=>{
      const decimal=String(durationMs*units).padStart(12,'0').replace(/0+$/u,'');
      return {precision:'estimated',source:'operator_rate_card',price_version:card.price_version,currency:card.currency,
        environment_per_second:card.environment_per_second,amount:decimal ? '0.'+decimal : '0'};
    };
    const runUrl=env.projectUrl+'/runs/'+run_id+'?include_output=true';
    await progress('Runner output approval on assigned native Run',async()=>(await client(runUrl)).run.state==='waiting_approval');
    const [requestApproval]=(await client(runUrl)).pending_approvals;
    assert.equal(requestApproval.parameters_sha256,approval?.parametersSha256);
    assert.equal(requestApproval.tool_call_id,approval?.promptId);
    assert.equal(requestApproval.runtime_instance_id,runtimeInstanceId);
    assert.equal(decisions.length,0);
    await owner.query('UPDATE harniqo.project_memberships SET can_approve=true WHERE organization_id=$1 AND project_id=$2 AND principal_id=$3',
      [scope.organizationId,scope.projectId,scope.principalId]);
    await client(env.projectUrl+'/approvals/'+requestApproval.id+'/responses',{decision:'allow',attempt_id:requestApproval.attempt_id,
      parameters_sha256:requestApproval.parameters_sha256,expected_request_revision:requestApproval.revision,binding:requestApproval.binding},202);
    await progress('Runner asks a question',async()=>(await client(runUrl)).run.state==='waiting_input');
    const [inputRequest]=(await client(runUrl)).pending_inputs;
    assert.equal(inputRequest.questions[0].prompt,'输入标题');
    await client(env.projectUrl+'/input-requests/'+inputRequest.id+'/responses',{attempt_id:inputRequest.attempt_id,
      binding:inputRequest.binding,expected_request_revision:inputRequest.revision,
      answers:[{question_id:inputRequest.questions[0].id,value:'明细'}]},202);
    await progress('in-progress tool and text before native completion',async()=>{
      const events=(await client(env.projectUrl+'/runs/'+run_id+'/events?after=0&limit=100')).events;
      return events.some((e:{source?:{type:string}})=>e.source?.type==='tool.completed');
    });
    assert.equal((await client(runUrl)).run.state,'running');
    assert.deepEqual(decisions,['allow']);
    assert.equal(question,undefined);
    const answered=await owner.query('SELECT action FROM harniqo.input_audit WHERE request_id=$1 ORDER BY seq',[inputRequest.id]);
    assert.deepEqual(answered.rows.map(x=>x.action),['pending','answered','dispatched','received']);
    const audit=await owner.query('SELECT action FROM harniqo.output_approval_audit WHERE approval_id=$1 ORDER BY seq',[requestApproval.id]);
    assert.deepEqual(audit.rows.map(x=>x.action),['pending','allowed','dispatched','received']);
    await owner.query('UPDATE harniqo.project_memberships SET can_approve=false WHERE organization_id=$1 AND project_id=$2 AND principal_id=$3',
      [scope.organizationId,scope.projectId,scope.principalId]);
    assert.equal(stops,0);
    const activeUsage=await client(env.projectUrl+'/runs/'+run_id+'/usage');
    assert.deepEqual(activeUsage.records,[]);
    assert.equal(activeUsage.environments.length,1);
    const allocation=activeUsage.environments[0];
    const {vcpus,memory_mib,disk_mib}=published.option.limits;
    assert.partialDeepStrictEqual(allocation,{category:'environment',source:'platform_allocation',precision:'unknown',
      limits:{vcpus,memory_mib,disk_mib},cost:{precision:'unknown'}});
    assert.ok(Number.isFinite(Date.parse(allocation.allocated_at)));
    assert.equal(allocation.released_at,undefined);
    assert.equal(allocation.duration_ms,undefined);
    allowCompletion=true;
    await progress('Runner claim → native reply → confirmed writer exit',async()=>{
      const item=await client(runUrl);
      observed=item.run.state+' / native starts '+starts+' / exit proofs '+stops;
      if (item.run.state==='succeeded') {assert.equal(item.output.text,answer);assert.equal(item.run.configuration_sha256,published.configuration_sha256);return true;}
      assert.ok(!['cancelled','failed'].includes(item.run.state),item.run.state);return false;
    });
    assert.equal(starts,1);
    assert.deepEqual(transfers,[{offset:null,sent:130000},{offset:'130000',sent:130000},{offset:'260000',sent:40123}]);
    console.log(JSON.stringify({scope:'M2-07 frozen input replay',transfers,starts,verified:inputBytes.length}));
    assert.ok(stops>=1);
    const {events:feed}=await client(env.projectUrl+'/runs/'+run_id+'/events?after=0&limit=100') as {events:{
      source?:{type:string;payload:{text?:string}};platform?:{type:string;payload:{state?:string;activity_state?:string}}}[]};
    const closed=feed.findIndex(e=>e.platform?.payload.state==='succeeded');
    assert.ok(closed>0);
    assert.equal(feed.slice(0,closed).filter(e=>e.source?.type==='text.delta').map(e=>e.source!.payload.text).join(''),answer);
    assert.ok(feed.slice(0,closed).some(e=>e.source?.type==='attempt.result_observed'));
    assert.ok(feed.slice(closed).every(e=>e.source?.type!=='text.delta'));
    const claimed=await owner.query('SELECT runner_id,attempt_id,terminal_result FROM harniqo.runner_assignments WHERE run_id=$1',[run_id]);
    assert.equal(claimed.rows[0]?.runner_id,bootstrap.runnerId);
    assert.deepEqual(cursors,[null,31]);
    assert.equal(receipts.length,3);
    assert.equal(receipts[0],receipts[1]);
    assert.deepEqual(claimed.rows[0].terminal_result.event_follow,{cursor:32,source_seq:6,state:'closed'});
    assert.deepEqual(feed.filter(e=>e.source?.type==='text.preview_delta').map(e=>e.source!.payload.text),['Reading attachment',' done']);
    const logs=await client(env.projectUrl+'/runs/'+run_id+'/events?after=0&limit=32&include_native=true') as
      {events:{native_log?:{seq:number;status?:string}}[]};
    const records=logs.events.flatMap(e=>e.native_log ? [e.native_log] : []);
    assert.deepEqual(records.map(row=>row.seq),[0,1,2,3,4,32]);
    assert.equal(records[4]?.status,'error');
    assert.ok(!JSON.stringify(records).includes('unprojected'));
    assert.deepEqual(feed.filter(e=>e.source?.type==='subtask.updated').map(e=>e.source!.payload),
      [{subtask_id:'sa-0-abcd1234',status:'started'},{subtask_id:'sa-0-abcd1234',status:'failed'}]);
    assert.deepEqual(feed.filter(e=>e.source?.type==='tool.started').map(e=>e.source!.payload),
      [{tool_call_id:'read_attachment',tool_name:'read_file',parameters_observed:false}]);
    assert.deepEqual(feed.filter(e=>e.source?.type==='tool.completed').map(e=>e.source!.payload),
      [{tool_call_id:'read_attachment',elapsed_ms:15,outcome:'succeeded'}]);
    assert.ok(!JSON.stringify(feed).includes('unprojected'));
    assert.equal(claimed.rows[0].terminal_result.state,'succeeded');
    assert.deepEqual((await client(runUrl)).activity,{state:'closed',has_earlier:false,pruned:false,
      tools:[{tool_call_id:'read_attachment',elapsed_ms:15,outcome:'succeeded'}]});
    assert.equal(feed[closed]?.platform?.payload.activity_state,'closed');
    const {artifacts}=await client(env.projectUrl+'/runs/'+run_id+'/artifacts');
    const firstUsage=await client(env.projectUrl+'/runs/'+run_id+'/usage');
    assert.equal(firstUsage.environments.length,1);
    const released=firstUsage.environments[0];
    assert.deepEqual(released,{...allocation,attempt_id:claimed.rows[0].attempt_id,precision:'actual',
      released_at:released.released_at,duration_ms:released.duration_ms,cost:allocationCost(released.duration_ms,prices,1)});
    assert.equal(released.duration_ms,Date.parse(released.released_at)-Date.parse(allocation.allocated_at));
    assert.ok(released.duration_ms>0);
    assert.equal(firstUsage.records.length,1);
    assert.partialDeepStrictEqual(firstUsage.records[0],{attempt_id:claimed.rows[0].attempt_id,source_id:nativeId,
      precision:'actual',source:'hermes_admission_usage',...measured,cost:{precision:'estimated',source:'operator_rate_card',
        price_version:prices.price_version,currency:'CNY',input_per_million:prices.input_per_million,
        output_per_million:prices.output_per_million,amount:'0.000033000019'}});
    assert.equal(writes,1);
    assert.ok(issues.filter(code=>code.startsWith('platform_request_503')).length>=2);
    assert.equal(artifacts.length,1);
    assert.equal(artifacts[0].owner.run_id,run_id);
    assert.equal(artifacts[0].owner.attempt_id,claimed.rows[0].attempt_id);
    assert.equal(artifacts[0].file.sha256,output.sha256);
    const download=await fetch(env.projectUrl+'/artifacts/'+artifacts[0].id+'/content',
      {redirect:'error',headers:{authorization:'Bearer '+env.token}});
    assert.equal(download.status,200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()),outputBytes);
    await progress('Runner offers the freed slot',async()=>(await client(catalog)).deployments.some((d:{session_id:string})=>d.session_id===sessionId));
    const second = await client(submitUrl,{...submit,prompt:'Cancel this running instruction'},202);
    const secondUrl=env.projectUrl+'/runs/'+second.run_id;
    let observedRevision=0;
    await progress('second instruction reports its confirmed native start',async()=>{
      const item=await client(secondUrl);
      if(item.run.state!=='running') return false;
      observedRevision=item.run.revision;
      return true;
    });
    assert.equal(starts,2);
    if(env.desktopStream) {
      // Only the native peer is controlled. Follow the real connector pages,
      // Supervisor spool, committed receipts and workbench authorization.
      await progress('all native previews committed',async()=>{
        const snapshot=await client(secondUrl);
        observed=snapshot.run.state+' seq='+snapshot.last_seq;
        assert.equal(snapshot.run.state,'running');
        return snapshot.last_seq>=1001 && (await client(secondUrl+'/events?after='+(snapshot.last_seq-1)))
          .events[0]?.source?.payload?.text==='界1000|';
      },50_000);
      const snapshot=await client(secondUrl);
      await env.desktopStream(second.run_id,snapshot.last_seq);
      assert.equal(snapshot.run.revision,observedRevision);
    }
    stopRequested=true;
    const stopReceipt=await client(secondUrl+'/stop',{reason:'user_requested',expected_run_revision:observedRevision},202);
    assert.equal(stopReceipt.stop_confirmed,false);
    await progress('mTLS connector receives the scoped stop',async()=>cancelProofRequests>0);
    const stopping=await client(secondUrl);
    assert.ok(['stopping','reconciling'].includes(stopping.run.state),'no cancelled state before the writer exit proof');
    assert.equal(stopping.run.ended_at,undefined);
    const pending=(await client(secondUrl+'/usage')).environments[0];
    assert.equal(pending.precision,'unknown');
    assert.equal(pending.released_at,undefined);
    assert.equal(pending.duration_ms,undefined);
    confirmCancelledWriter=true;
    await progress('confirmed exit changes the second Run to cancelled',async()=>(await client(secondUrl)).run.state==='cancelled');
    const cancelledUsage=await client(secondUrl+'/usage');
    assert.equal(cancelledUsage.environments.length,1);
    const stopped=cancelledUsage.environments[0];
    assert.deepEqual(stopped,{...pending,precision:'actual',attempt_id:cancelledUsage.records[0].attempt_id,
      released_at:stopped.released_at,duration_ms:stopped.duration_ms,cost:allocationCost(stopped.duration_ms,later,3)});
    assert.equal(stopped.duration_ms,Date.parse(stopped.released_at)-Date.parse(pending.allocated_at));
    assert.notEqual(stopped.usage_id,released.usage_id);
    assert.equal(cancelledUsage.records.length,1);
    assert.equal(cancelledUsage.records[0].source_id,cancellableId);
    assert.equal(cancelledUsage.records[0].precision,'actual');
    assert.equal(cancelledUsage.records[0].model,undefined);
    assert.deepEqual(cancelledUsage.records[0].tokens,{input:7});
    assert.deepEqual(cancelledUsage.records[0].cost,{precision:'unknown'});
    await publish({price_version:randomUUID(),previous_version:later.price_version,
      currency:null,input_per_million:null,output_per_million:null,environment_per_second:null},'withdraw');
    assert.deepEqual(await client(env.projectUrl+'/runs/'+run_id+'/usage'),firstUsage);
    assert.deepEqual(await client(secondUrl+'/usage'),cancelledUsage);
    assert.ok(cancelProofRequests>=2);
    assert.equal(starts,2);
    const certRow=await owner.query('SELECT fingerprint FROM harniqo.runner_registrations WHERE runner_id=$1',[bootstrap.runnerId]);
    assert.equal(await revokeRunner(operator,bootstrap.runnerId,adminScope),true);
    await assert.rejects(claimAssignment(runner,certRow.rows[0].fingerprint,scope.platformEpoch,config.buildId,runnerPolicyId(env.platform),
      randomUUID(),[{runtime_instance_id:runtimeInstanceId,configuration_sha256:published.configuration_sha256}]),{code:'28000'});
    assert.deepEqual(await client(catalog),{deployments:[]});
    assert.equal((await client(runUrl)).output.text,answer);
    const denied=await fetch(submitUrl,{method:'POST',headers:{authorization:'Bearer '+env.token,'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify(submit)});
    assert.ok([403,409,503].includes(denied.status),`revoked target admitted with status ${denied.status}`);
    assert.equal(starts,2);
    const events=await owner.query("SELECT platform->'payload'->>'state' AS state FROM harniqo.run_events WHERE run_id=$1 ORDER BY seq",[run_id]);
    assert.ok(events.rows.some(e=>e.state==='running'),'the acknowledged native start must publish running');
    const gradingKey=join(env.temp,'grading.key');
    const gradingCsr=execFileSync(openssl,['req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
      '-nodes','-subj','/CN=Runner','-keyout',gradingKey],{timeout:5000,stdio:['ignore','pipe','ignore']});
    const gradingLeaf=await authority.issue(randomUUID(),gradingCsr.toString());
    const credentials={cert:gradingLeaf.certificatePem,key:await readFile(gradingKey),ca:cert};
    const grading={key:brokerKey,fp:gradingLeaf.fingerprint,policy:runnerPolicyId(env.platform),
      post:(path:string,body:object,status:number)=>new Promise<unknown>((resolve,reject)=>{
        const requestHttp=request('https://127.0.0.1:10069/runner/v1/verifications'+path,{
          ...credentials,agent:false,method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(5000),
        },response=>{
          const chunks:Buffer[]=[];
          response.on('data',chunk=>chunks.push(chunk)).on('error',reject).on('end',()=>{
            try {
              assert.equal(response.statusCode,status,path);
              assert.equal(response.headers['cache-control'],'no-store');
              resolve(status===204 ? null : JSON.parse(Buffer.concat(chunks).toString()));
            } catch (error) { reject(error); }
          });
        });
        requestHttp.on('error',reject).end(JSON.stringify(body));
      })};
    await verifyDispatchRecovery({owner,runner,grading,endpoint:published.option.endpoint_ref,scope,poolId,runtimeInstanceId,configurationSha256:published.configuration_sha256,sessionId,
      fresh:async()=>{
        const sid=randomUUID(),runtime=randomUUID(),snapshot=randomUUID();
        await provision(sid,runtime,snapshot);
        return {runtime,submit:()=>client(env.projectUrl+'/sessions/'+sid+'/runs',{...submit,input_snapshot_id:snapshot},202)};
      },
      submit:()=>client(submitUrl,submit,202),history:id=>client(env.projectUrl+'/runs/'+id+'?include_output=true')});
    const control = new Pool({connectionString:env.runtimeUrl.href,max:1});
    const gateway = new Pool({connectionString:env.gatewayUrl.href,max:4});
    try {
      // Capture the actual Run binding before publishing a different tool set.
      const visibleSettings=(option:Record<string,unknown>)=>Object.fromEntries(
        ['model','skills','memory_policy','mcp','tool_policy'].filter(k=>k in option).map(k=>[k,option[k]]));
      const original=async()=>{
        const {run,output}=await client(runUrl);
        const {rows}=await owner.query(`SELECT v.snapshot FROM harniqo.runs r
          JOIN harniqo.deployment_configuration_revisions v USING
            (organization_id,project_id,deployment_revision_id,configuration_revision_id,configuration_sha256)
          WHERE r.id=$1`,[run_id]);
        assert.equal(rows.length,1);
        assert.deepEqual(run.configuration_summary,visibleSettings(published.option));
        return {id:run.configuration_revision_id,digest:run.configuration_sha256,option:rows[0].snapshot,text:output.text};
      };
      const prior=await original();
      // Exercise the new read function under the actual control role, including
      // a reused connection where only the Run, organization or reader changes.
      const reader=await control.connect();
      try {
        await reader.query('BEGIN');
        const read=async (organization:string,principal:string,selected:string)=>{
          await reader.query(`SELECT set_config('app.organization_id',$1,true),
            set_config('app.principal_id',$2,true),set_config('app.read_run_id',$3,true)`,
            [organization,principal,selected]);
          return (await reader.query('SELECT harniqo.run_configuration_summary($1) AS settings',[run_id])).rows[0].settings;
        };
        assert.deepEqual(await read(scope.organizationId,scope.principalId,run_id),visibleSettings(published.option));
        assert.equal(await read(scope.organizationId,scope.principalId,randomUUID()),null);
        assert.equal(await read(scope.organizationId,randomUUID(),run_id),null);
        assert.equal(await read(randomUUID(),scope.principalId,run_id),null);
      } finally {await reader.query('ROLLBACK');reader.release();}
      assert.deepEqual(prior,{id:published.configuration_revision_id,digest:published.configuration_sha256,option:published.option,text:answer});
      // Publish a VM-only tool set after the dedicated Runs. Keep both revisions readable.
      const {registerInstallation}=await import(new URL('../../../deploy/workbench/mcp.mjs',import.meta.url).href);
      const {manageConfigurationOption}=await import(new URL('../../../deploy/workbench/configuration-option.mjs',import.meta.url).href);
      const {mcpDigest}=await import('../../model-egress/mcp.ts');
      const spec={name:'reports',version:'1.0',secret_ref:randomUUID(),secret_version:1,endpoint_ref:randomUUID(),
        oauth_scopes:['reports.read'],tools:[{name:'lookup',sha256:'f'.repeat(64)}],route_sha256:'d'.repeat(64),skills:[],protocol:'2025-11-25'};
      const {organizationId:org,projectId:proj,deploymentId:dep}=scope;
      const origin='https://localhost:10074';
      const tls={ca:(await readFile(env.certPath,'utf8')),private_addresses:['127.0.0.1','::1']};
      const personal={organization_id:org,project_id:proj,endpoint_ref:spec.endpoint_ref,secret_ref:spec.secret_ref,
        secret_version:1,url:origin+'/tool',...tls,oauth:{...tls,scopes:spec.oauth_scopes,client_id:'member',
          authorization_endpoint:origin+'/authorize',token_endpoint:origin+'/token',revocation_endpoint:origin+'/revoke'}};
      await writeFile(join(env.temp,spec.secret_ref+'.1.json'),JSON.stringify(personal),{mode:0o600});
      await writeFile(join(env.temp,'openbao.json'),JSON.stringify({...tls,origin,token:'private-fixture'}),{mode:0o600});
      spec.route_sha256=mcpDigest(personal);
      const manifest_sha256=mcpDigest(spec);
      const {installation_id}=await registerInstallation(owner,org,proj,{...spec,manifest_sha256});
      const pin={installation_id,manifest_sha256,name:spec.name,version:spec.version,tools:['lookup']};
      const option_id=randomUUID();
      const nextModel='controlled-vm-model';
      assert.notEqual(nextModel,published.option.model);
      const configure=(ref:object)=>manageConfigurationOption(owner,['approve',org,proj,dep,'option'],
        async()=>JSON.stringify({...published.option,option_id,model:nextModel,mcp:[ref]}));
      for (const invalid of [{tools:['admin']},{installation_id:randomUUID()},{manifest_sha256:'1'.repeat(64)}])
        await assert.rejects(configure({...pin,...invalid}),/MCP_BINDING_UNAVAILABLE/);
      await configure(pin);
      const endpoint=env.projectUrl+'/deployments/'+dep+'/configuration';
      const {revision}=await client(endpoint);
      const draft=await fetch(endpoint+'/draft',{method:'PUT',headers:{authorization:'Bearer '+env.token,
        'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify({expected_revision:revision,option_id})});
      assert.equal(draft.status,200);
      assert.deepEqual((await draft.json()).draft.mcp,[pin]);
      const check=await client(endpoint+'/checks',{expected_revision:revision+1,option_id});
      const host=(await owner.query('SELECT runner_id FROM harniqo.vm_preparation_hosts WHERE organization_id=$1 AND project_id=$2 AND execution_target_id=$3',
        [org,proj,scope.executionTargetId])).rows[0];
      const claim=(await gateway.query('SELECT harniqo.claim_model_check(NULL,NULL,NULL,NULL,$1) AS job',[host.runner_id])).rows[0].job;
      assert.equal(claim.id,check.id);
      assert.equal((await gateway.query("SELECT harniqo.confirm_model_check($1,$2,'passed') AS ok",[check.id,claim.lease])).rows[0].ok,true);
      const jobs=endpoint+'/rollouts';
      const start=await client(jobs,{action:'start',option_id,expected_revision:revision+1});
      const next={action:'advance',job_id:start.job.id,expected_state:'draining'};
      assert.equal((await client(jobs,next,409)).code,'DEPLOYMENT_DRAINING');
      await env.settlePendingStop();
      const snapshot=await client(env.projectUrl+'/deployments/'+dep+'/lifecycle');
      assert.equal(snapshot.active_runs+snapshot.unreleased_attempts,0,JSON.stringify(snapshot));
      const staged=await client(jobs,next);
      assert.equal(staged.job.state,'preparing');
      assert.ok(staged.job.members>0);
      const finish={...next,expected_state:'preparing'};
      await client(jobs,finish,409);
      const vm=(await client(endpoint)).published;
      assert.equal(vm.deployment_revision_id,staged.job.target_revision_id);
      assert.deepEqual(vm.option.mcp,[pin]);
      assert.equal(vm.option.model,nextModel);
      assert.notEqual(vm.configuration_sha256,published.configuration_sha256);
      assert.deepEqual(await original(),prior);
      const submitVm=(session:string,snapshot:string,expected:number)=>client(env.projectUrl+'/sessions/'+session+'/runs',
        {...submit,input_snapshot_id:snapshot,deployment_revision_id:vm.deployment_revision_id,
          configuration_revision_id:vm.configuration_revision_id},expected);
      await verifyVmDispatch({tls:{cert,key},desktopCancellation:env.desktopCancellation,onReady:async()=>{
        const state=(await client(jobs)).job;
        assert.equal(state.ready_members,state.members,JSON.stringify(state));
        // Heartbeats alone must not complete a rollout after a required
        // dependency is withdrawn. Roll back each fault before the next case.
        const withdrawn=[];
        for (const fault of ['installation','release']) {
          const tx=await owner.connect();
          try {
            await tx.query('BEGIN');
            await tx.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true)",
              [org,scope.principalId]);
            const removed=fault==='installation'
              ? await tx.query('UPDATE harniqo.mcp_installations SET revoked_at=now(),revoked_by=current_user WHERE installation_id=$1',[installation_id])
              : await tx.query(`UPDATE harniqo.runtime_releases SET retired_at=now() WHERE retired_at IS NULL
                  AND manifest->>'profile'='workspace_vm' AND manifest->>'harness_release_id'=$1
                  AND manifest->>'adapter_release_id'=$2 AND manifest->>'image_digest'=$3`,
                [vm.option.harness_release_id,vm.option.adapter_release_id,vm.option.image_digest]);
            assert.equal(removed.rowCount,1);
            const params=[proj,dep,scope.platformEpoch];
            const {rows:[stats]}=await tx.query(`SELECT harniqo.rollout_status($1,$2,$3)->'job' AS job,
              harniqo.deployment_lifecycle($1,$2,$3) AS lifecycle`,params);
            assert.equal(stats.job.dependency_blocked,true);
            const {rows:[attempt]}=await tx.query('SELECT harniqo.change_rollout($1,$2,$4,$5,$3) AS result',
              [...params,randomUUID(),finish]);
            // Zero members must not hide a missing dependency or strand the admin.
            await tx.query('UPDATE harniqo.run_targets SET enabled=false WHERE project_id=$1 AND deployment_id=$2',[proj,dep]);
            const {rows:[empty]}=await tx.query("SELECT harniqo.rollout_status($1,$2,$3)->'job' AS job",params);
            assert.partialDeepStrictEqual(empty.job,{members:0,ready_members:0,dependency_blocked:true});
            await tx.query('SAVEPOINT before_finish');
            await assert.rejects(tx.query('SELECT harniqo.change_rollout($1,$2,$4,$5,$3)',
              [...params,randomUUID(),finish]),{code:'HQ062',message:'ROLLOUT_CONFLICT'});
            await tx.query('ROLLBACK TO before_finish');
            const {rows:[recovery]}=await tx.query('SELECT harniqo.change_rollout($1,$2,$4,$5,$3) AS result',
              [...params,randomUUID(),{...finish,action:'recover',source_revision_id:state.source_revision_id,
                target_revision_id:state.target_revision_id}]);
            assert.equal(recovery.result.job?.recovery_of,state.id,JSON.stringify(recovery.result));
            assert.equal(recovery.result.job.rollback_revision_id,state.source_revision_id);
            withdrawn.push({fault,targets:stats.lifecycle.ready_targets,members:stats.job.ready_members,
              result:attempt.result.error??attempt.result.job.state,emptyBlocked:true,recovery:recovery.result.job.state});
          } finally {await tx.query('ROLLBACK');tx.release();}
        }
        console.log(JSON.stringify({scope:'M4-06 before completion',withdrawn}));
        assert.deepEqual(withdrawn,['installation','release'].map(fault=>({fault,targets:0,members:0,result:'REVISION_CONFLICT',emptyBlocked:true,recovery:'draining'})));
        assert.equal((await client(jobs,finish)).job.state,'completed');
        const admission=env.projectUrl+'/deployments/'+dep+'/admission';
        const current=await client(admission);
        const resumed=await fetch(admission,{method:'PUT',headers:{authorization:'Bearer '+env.token,
          'content-type':'application/json','idempotency-key':randomUUID()},body:JSON.stringify({mode:'accepting',expected_revision:current.revision})});
        assert.equal(resumed.status,200);
      },control,owner,runner,gateway,assets,scope,published:vm,previousModel:published.option.model,installation:pin.installation_id,
        withdrawModel:async()=>{
          const url=env.projectUrl+'/model-secrets/'+vm.option.secret_ref;
          const current=await client(url);
          assert.equal(current.revoked,false);
          assert.ok(current.options>0);
          const result=await client(url,{expected_revision:current.revision});
          assert.equal(result.revoked,true);
          assert.equal(result.options,0);
        },
        stop:(id,revision)=>client(env.projectUrl+'/runs/'+id+'/stop',{reason:'user_requested',expected_run_revision:revision},202),
        usage:id=>client(env.projectUrl+'/runs/'+id+'/usage'),
        consent:(id,body,status)=>client(env.projectUrl+'/sessions/'+id+'/mcp-authorizations',body,status),
        capabilities:id=>client(env.projectUrl+'/sessions/'+id+'/capabilities'),
        deniedSubmission:(session,snapshot,status=422)=>submitVm(session,snapshot,status),
        submit:(session,snapshot)=>submitVm(session,snapshot,202),
        history:async id=>{
          const result=await client(env.projectUrl+'/runs/'+id+'?include_output=true');
          assert.deepEqual(result.run.configuration_summary,visibleSettings(vm.option));
          return result;
        }});
      assert.deepEqual(await original(),prior);
      console.log(JSON.stringify({scope:'M4-05 prior configuration',snapshotUnchanged:true,publicSummaryChecked:true,deniedSummaryReads:3,replyUnchanged:true,changedMcp:true,previousModelDenied:true}));
    } finally { await Promise.all([gateway.end(),control.end()]); }
  } finally {
    shutdown.abort(); await running;
    await Promise.all([server?.close(),native?.close()]);
    assets.close();
    await Promise.all([owner.end(),runner.end(),operator.end()]);
  }
}
