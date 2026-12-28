import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { workspaceModelCredential } from '../../runner/hermes-connector/workspace-credential.ts';
import { configurationDigest } from '../../runner/hermes-connector/configuration.ts';
import { mcpAuthority } from '../workspace-mcp.ts';
import { authorizeModel, authorizeStep, modelDispatch } from '../workspace-model.ts';
import { commitRunnerEvents, claimAssignment, readAssignmentInput, renewAssignment, completeAssignment, acknowledgeRunnerStart } from './dispatch.ts';
import type { ObjectStore } from '../workbench-assets/object-store.ts';
import { assignmentArtifacts } from './artifacts.ts';
import { retryFixture } from './dispatch.integration.ts';
import { verifyStreamCancellation } from './model-cancellation.integration.ts';
import { recordVmStop } from './vm-authority.ts';

type Setup = {
  tls:{cert:Buffer;key:Buffer};
  desktopCancellation:((runId:string,phase:'stop'|'reopen')=>Promise<void>)|undefined;
  onReady():Promise<void>;
  withdrawModel():Promise<void>;
  previousModel:string; installation:string; control:Pool; owner:Pool; runner:Pool; gateway:Pool; assets:ObjectStore;
  scope:{organizationId:string;projectId:string;executionTargetId:string;principalId:string;platformEpoch:string;deploymentId:string};
  published:{deployment_revision_id:string;configuration_sha256:string;option:{image_digest:string;endpoint_ref:string;secret_ref:string;model:string;limits:{vcpus:number;memory_mib:number}}};
  deniedSubmission(session:string,snapshot:string,status?:409|422):Promise<{code:string}>;
  consent(id:string,body:object,status:number):Promise<{status:string;ticket:string;grant_id:string}>;
  capabilities(id:string):Promise<{mcp_authorizations?:object[];disabled_by_policy?:string[];missing:string[]}>;
  submit(session:string,snapshot:string):Promise<{run_id:string}>;
  stop(run:string,revision:number):Promise<{stop_confirmed:boolean}>;
  usage(run:string):Promise<{gateway:object;environments:{attempt_id:string}[];records:{precision:string;source_id:string}[]}>;
  history(run:string):Promise<{recovery?:{category:string;can_rerun:boolean};continuation_refusal?:string;run:{state:string;revision:number};activity?:{state?:string};output?:{text:string}}>;
};

// Exercise the actual database roles and workbench routes. Only the broker signature
// and native start/result are fixture inputs. Physical KVM tests run on Linux.
export async function verifyVmDispatch({tls,desktopCancellation,onReady,withdrawModel,consent,deniedSubmission,capabilities,control,owner,runner,gateway,assets,scope,published,previousModel,installation,submit,history,stop,usage:readUsage}:Setup) {
  const {bindConfiguration}=await import(new URL('../../../deploy/workbench/configuration-binding.mjs',import.meta.url).href);
  const {manageVmRoute}=await import(new URL('../../../deploy/workbench/vm-route.mjs',import.meta.url).href);
  const {organizationId,projectId,executionTargetId,platformEpoch:epoch,principalId,deploymentId}=scope;
  const runtimeInstanceId=randomUUID(), pool=randomUUID(), session=randomUUID(), snapshot=randomUUID(), workspace=randomUUID();
  const build='vm-integration', fp=randomBytes(32).toString('hex'), policy=randomBytes(32).toString('hex');
  const key=randomBytes(32), issuer=createHash('sha256').update(key).digest('hex'), keys=new Map([[issuer,key]]);
  const slot={resource_id:randomUUID(),template_id:'workspace-vm',configuration_sha256:'c'.repeat(64)};
  const proof={runtime_instance_id:runtimeInstanceId,configuration_sha256:published.configuration_sha256,vm_slot:slot};
  const memberProofs=[proof];
  const {rows:[reg]}=await owner.query(`INSERT INTO harniqo.runner_registrations(organization_id,project_id,execution_target_id,pool_id,platform_epoch,
    max_capacity,token_hash,fingerprint,certificate_pem,certificate_expires_at,last_request,last_csr_hash,build_id,policy_hash,capacity,heartbeat_until)
    VALUES($1,$2,$3,$4,$5,1,$6,$7,'fixture',clock_timestamp()+interval '1 hour',gen_random_uuid(),$6,$8,$9,1,clock_timestamp()+interval '30 seconds')
    RETURNING runner_id`,[organizationId,projectId,executionTargetId,pool,epoch,randomBytes(32).toString('hex'),fp,build,policy]);
  const limits={max_requests:2,max_request_tokens:4,max_output_tokens:4,max_input_tokens:1024,max_tool_steps:2};
  const admin = await owner.connect();
  try {
    await admin.query('BEGIN');
    const bound=await bindConfiguration(admin,{organizationId,projectId,deploymentId,principalId,deploymentRevisionId:published.deployment_revision_id,
      runtimeInstanceId,sessionId:session,workspaceId:workspace,inputSnapshotId:snapshot,platformEpoch:epoch});
    const {vcpus,memory_mib}=published.option.limits;
    assert.equal(configurationDigest(bound.configurationProfile,bound.binding,bound.imageId,published.option.model,
      vcpus,memory_mib,bound.runDeadlineMs/1000),published.configuration_sha256);
    await manageVmRoute(admin,'runner-vm-route',{organization_id:organizationId,project_id:projectId,session_id:session,
      pool_id:pool,platform_epoch:epoch,runner_id:reg.runner_id,...slot,image_digest:published.option.image_digest,
      issuer_id:issuer,recovery_generation:1,model_limits:limits});
    // This Runner fixture uses operator-managed slots for every member.
    // Manual routes may never reuse identities allocated to the provisioner.
    const others=await admin.query(`SELECT principal_id FROM harniqo.deployment_preparations
      WHERE deployment_revision_id=$1 AND principal_id<>$2 AND state='queued'`,[published.deployment_revision_id,principalId]);
    for (const target of others.rows) {
      const otherSession=randomUUID(),instance=randomUUID(),otherSlot={...slot,resource_id:randomUUID()};
      memberProofs.push({...proof,runtime_instance_id:instance,vm_slot:otherSlot});
      await bindConfiguration(admin,{organizationId,projectId,deploymentId,principalId:target.principal_id,
        deploymentRevisionId:published.deployment_revision_id,runtimeInstanceId:instance,
        sessionId:otherSession,workspaceId:randomUUID(),inputSnapshotId:randomUUID(),platformEpoch:epoch});
      await manageVmRoute(admin,'runner-vm-route',{organization_id:organizationId,project_id:projectId,session_id:otherSession,
        pool_id:pool,platform_epoch:epoch,runner_id:reg.runner_id,...otherSlot,
        image_digest:published.option.image_digest,issuer_id:issuer,recovery_generation:1,model_limits:limits});
    }
    await admin.query('COMMIT');
  } catch(error) { await admin.query('ROLLBACK'); throw error; } finally { admin.release(); }
  const lookup=mcpAuthority(gateway,slot.resource_id);
  const current=modelDispatch(gateway,slot.resource_id).current;
  await assert.rejects(gateway.query('SELECT harniqo.current_workspace_model($1::uuid)',[slot.resource_id]),{code:'42883'});
  await assert.rejects(gateway.query('SELECT harniqo.workspace_model_authority($1)',[slot.resource_id]),{code:'42501'});
  await assert.rejects(gateway.query('SELECT harniqo.metered_workspace_model($1::uuid)',[slot.resource_id]),{code:'42883'});
  assert.equal(await current(),null);
  await assert.rejects(gateway.query('SELECT * FROM harniqo.runner_assignments'),{code:'42501'});
  const args=[runner,fp,epoch,build,policy] as const;
  const offer=()=>claimAssignment(...args,randomUUID(),[proof],keys);
  assert.equal(await offer(),null);
  assert.equal(await claimAssignment(...args,randomUUID(),memberProofs,keys),null);
  await onReady();
  const manifest=(await owner.query('SELECT manifest_sha256 FROM harniqo.mcp_installations WHERE installation_id=$1',[installation])).rows[0];
  const pin={deployment_revision_id:published.deployment_revision_id,installation_id:installation,manifest_sha256:manifest.manifest_sha256};
  const verifier='v'.repeat(43), challenge=createHash('sha256').update(verifier).digest('base64url');
  const prepare={...pin,action:'prepare',challenge};
  const finish=(ticket:string)=>({...pin,action:'complete',ticket,code:'consent-ok',port:10078,verifier});
  await assert.rejects(gateway.query('SELECT * FROM harniqo.mcp_member_grants'),{code:'42501'});
  await assert.rejects(control.query('SELECT * FROM harniqo.mcp_consent_tickets'),{code:'42501'});
  for(const [actor,project] of [[randomUUID(),projectId],[principalId,randomUUID()]]){
    const c=await control.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true)",[organizationId,actor]);
      assert.equal((await c.query("SELECT harniqo.mcp_consent($1,$2,$3,$4,$5,'prepare',NULL,$6) AS result",
        [project,session,pin.deployment_revision_id,installation,pin.manifest_sha256,challenge])).rows[0].result,null);
    } finally {await c.query('ROLLBACK');c.release();}
  }
  await consent(session,{...prepare,deployment_revision_id:randomUUID()},409);
  await consent(session,{...prepare,authorization_endpoint:'https://example.invalid/'},400);
  const pending=await capabilities(session);
  assert.deepEqual(pending.mcp_authorizations,[{installation_id:installation,scopes:['reports.read'],grant_id:null}]);
  assert.ok(pending.missing.includes('mcp_tools'));
  assert.equal((await deniedSubmission(session,snapshot)).code,'CAPABILITY_UNSUPPORTED');
  assert.equal((await owner.query('SELECT id FROM harniqo.runs WHERE session_id=$1',[session])).rowCount,0);
  const stale=await consent(session,prepare,200);
  const prepared=await consent(session,prepare,200);
  assert.equal(prepared.status,'prepared');
  const grant=prepared.ticket;
  await consent(session,finish(stale.ticket),409);
  await consent(session,{...finish(grant),verifier:'z'.repeat(43)},409);
  const authorized=await consent(session,finish(grant),200);
  assert.deepEqual(authorized,{status:'authorized',grant_id:grant});
  await consent(session,finish(grant),409);
  const ready=await capabilities(session);
  assert.deepEqual(ready.mcp_authorizations,[{installation_id:installation,scopes:['reports.read'],grant_id:grant}]);
  assert.ok(!ready.missing.includes('mcp_tools'));
  await consent(session,prepare,409);
  const revoke={...pin,action:'revoke',grant_id:grant};
  await consent(session,{...revoke,grant_id:randomUUID()},409);
  {
    const {run_id}=await submit(session,snapshot);
    const read=await retryFixture(owner,run_id,epoch);
    const oldKey=randomUUID();
    const first=await claimAssignment(...args,oldKey,[proof],keys);
    assert.ok(first?.broker_lease);
    const absent=(a:NonNullable<typeof first>)=>{
      const {issued_at,expires_at,signature,...claims}=a.broker_lease!.claims;
      const stopped={...claims,confirmed_at:Math.floor(Date.now()/1000),method:'libvirt_absent_without_dispatch'};
      const signed={...stopped,signature:createHmac('sha256',key).update('harniqo-resource-broker-v1\0stopped\0')
        .update(JSON.stringify(stopped,Object.keys(stopped).sort())).digest('hex')};
      return {signed,send:()=>recordVmStop(...args,a.id,a.binding,signed,true,keys)};
    };
    const {signed,send:replay}=absent(first);
    // A model/step reservation contradicts a claim of no work. Check under
    // rollback so the same proof can also exercise the clean path.
    for(const counter of ['authorized_requests','authorized_tool_steps']) {
      const tx=await owner.connect();
      try {
        await tx.query('BEGIN');
        await tx.query('UPDATE harniqo.run_model_budgets SET '+counter+'=1 WHERE run_id=$1',[run_id]);
        await tx.query('SELECT harniqo.record_vm_stop($1,$2,$3,$4,true)',[first.id,first.binding,issuer,signed]);
        assert.equal((await tx.query('SELECT state FROM harniqo.runs WHERE id=$1',[run_id])).rows[0].state,'failed');
      } finally {await tx.query('ROLLBACK');tx.release();}
    }
    const receipt=await replay();
    const queued=await read();
    assert.equal(queued.retry.first_attempt_id,receipt.attempt_id);
    assert.equal(queued.retry.reason,'not_dispatched');
    assert.equal(queued.state,'queued');
    await assert.rejects(claimAssignment(...args,oldKey,[],keys),{code:'HQ410'});
    const next=await offer();
    assert.ok(next?.broker_lease);
    assert.equal(next.broker_lease.claims.attempt_id,queued.retry.attempt_id);
    assert.notEqual(queued.retry.attempt_id,receipt.attempt_id);
    assert.ok(next.binding.lease_generation>first.binding.lease_generation);
    assert.deepEqual(await replay(),receipt);
    assert.equal((await read()).state,'provisioning');
    assert.equal(await offer(),null);
    await absent(next).send();
    assert.equal((await read()).state,'failed');
    assert.deepEqual((await read()).retry,queued.retry);
    const usage=await readUsage(run_id);
    assert.deepEqual(usage.environments.map(e=>e.attempt_id).sort(),[receipt.attempt_id,queued.retry.attempt_id].sort());
    assert.equal(await offer(),null);
  }
  let lastGeneration=0;
  for (const abandon of [false,true]) {
    const {run_id}=await submit(session,snapshot);
    const empty={...limits,authorized_requests:0,confirmed_responses:0,reserved_output_tokens:0,reserved_input_tokens:0,authorized_tool_steps:0};
    assert.deepEqual((await readUsage(run_id)).gateway,empty);
    assert.equal(await claimAssignment(...args,randomUUID(),[proof]),null);
    const requestId=randomUUID();
    const a=await claimAssignment(...args,requestId,[proof],keys);
    assert.ok(a?.broker_lease);
    assert.deepEqual(await claimAssignment(...args,requestId,[],keys),a);
    assert.equal(a.broker_lease.purpose,'assignment');
    const launch=a.broker_lease.claims;
    assert.ok(Number(launch.generation)>lastGeneration);
    assert.equal(launch.workspace_id,workspace);
    const target=[a.id,a.binding] as const;
    const renewed=await renewAssignment(...args,...target,keys);
    assert.equal(renewed.broker_lease?.purpose,'renewal');
    const {issued_at,expires_at,signature,...claims}=renewed.broker_lease!.claims;
    lastGeneration=Number(claims.generation);
    assert.ok(lastGeneration>Number(launch.generation));
    const {assignment}=await readAssignmentInput(...args,...target);
    const foreignFile=await owner.query("SELECT id FROM harniqo.workbench_uploads WHERE state='ready' LIMIT 1");
    await assert.rejects(readAssignmentInput(...args,...target,foreignFile.rows[0]?.id??randomUUID()),{code:'42501'});
    await assert.rejects(readAssignmentInput(...args,a.id,{...a.binding,lease_generation:a.binding.lease_generation+1}),{code:'HQ409'});
    const modelKey=randomBytes(32);
    const credential=workspaceModelCredential(modelKey,assignment);
    assert.equal((await lookup(assignment.attemptId,installation,'lookup'))?.manifest.name,'reports');
    assert.equal(await lookup(randomUUID(),installation,'lookup'),null);
    assert.equal(await lookup(assignment.attemptId,randomUUID(),'lookup'),null);
    assert.equal(await lookup(assignment.attemptId,installation,'admin'),null);
    const guest='10.11.12.2', path='/v1/chat/completions';
    const authorize=authorizeModel({guest,path,endpointRef:published.option.endpoint_ref,secretRef:published.option.secret_ref},modelKey,modelDispatch(gateway,slot.resource_id));
    const controller=new AbortController();
    const request={peerAddress:guest,credential,method:'POST' as const,path,headers:{'content-type':'application/json'},
      body:Buffer.from(JSON.stringify({model:published.option.model}))};
    assert.equal(await authorize({...request,peerAddress:'10.11.12.6'},controller.signal),null);
    assert.equal(await authorize({...request,credential:'0'.repeat(64)},controller.signal),null);
    const invoke=(options:object)=>authorize({...request,body:Buffer.from(JSON.stringify({model:published.option.model,...options}))},controller.signal);
    for (const invalid of [{model:previousModel},{n:2},{best_of:2},{max_completion_tokens:1,max_tokens:2},{max_tokens:0}]) {
      assert.equal(await invoke(invalid),null);
    }
    const permit=await invoke(abandon ? {} : {max_tokens:1});
    assert.ok(permit);
    assert.equal(permit.completionTokens,abandon?4:1);
    assert.equal(await permit.confirmCurrent(controller.signal),true);
    assert.equal(await permit.confirmCurrent(controller.signal),false,'cannot dispatch twice with one permit');
    await permit.responseReceived!(429);
    await permit.responseReceived!(200);
    const statuses=await owner.query('SELECT upstream_status FROM harniqo.workspace_model_requests WHERE run_id=$1',[run_id]);
    assert.deepEqual(statuses.rows,[{upstream_status:429}]);
    const more=await Promise.all([invoke({max_completion_tokens:20}),invoke({max_completion_tokens:20})]);
    const confirmations=await Promise.all(more.map(next=>next!.confirmCurrent(controller.signal)));
    assert.equal(confirmations.filter(Boolean).length,abandon?0:1);
    if (!abandon) assert.equal(more[0]?.completionTokens,3);
    const inputSize=(options:object)=>Buffer.byteLength(JSON.stringify({model:published.option.model,...options}));
    const budget={...limits,authorized_requests:abandon?1:2,confirmed_responses:1,reserved_output_tokens:4,authorized_tool_steps:0,
      reserved_input_tokens:abandon?inputSize({}):inputSize({max_tokens:1})+inputSize({max_completion_tokens:20}),
      last_denial:abandon?'output_limit':'request_limit'};
    assert.deepEqual((await readUsage(run_id)).gateway,budget);
    assert.equal(await modelDispatch(gateway,slot.resource_id).reserve(randomUUID(),randomUUID(),1,1),false);
    const terminal={native_session_id:assignment.nativeSessionId,native_run_id:'run_'+randomBytes(16).toString('hex'),
      state:'succeeded' as const,output_text:'workspace reply',stop_proof:{resource_identity:slot.resource_id,
        runtime_instance_id:runtimeInstanceId,attempt_id:assignment.attemptId,writer_exited:true as const}};
    const publisher=assignmentArtifacts(...args,...target);
    const buffer=Buffer.from([0,128,254,255]);
    const output={uploadId:randomUUID(),filename:'vm.bin',byteSize:buffer.length,mediaType:'application/octet-stream',
      sha256:createHash('sha256').update(buffer).digest('hex')};
    await assert.rejects(publisher.declare([output]),{code:'HQ409'});
    if (!abandon) {
      await acknowledgeRunnerStart(...args,...target,terminal);
      const preview={contract_version:'0.1.0',scope:{organization_id:organizationId,project_id:projectId},run_id,
        attempt_id:assignment.attemptId,runtime_instance_id:runtimeInstanceId,binding:a.binding,stream_id:a.id,
        source_seq:1,observed_at:new Date().toISOString(),type:'text.preview_delta',payload:{block_id:assignment.attemptId,text:'start'}};
      const batch={batch_id:randomUUID(),events:[preview]};
      const commit=(body:unknown)=>commitRunnerEvents(runner,fp,epoch,policy,body);
      await assert.rejects(commit({...batch,events:[preview,{...preview,source_seq:3}]}),{code:'HQ409'});
      await assert.rejects(commit({...batch,events:[{...preview,run_id:randomUUID()}]}),{code:'42501'});
      const receipt=await commit(batch);
      assert.deepEqual(receipt,{batch_id:batch.batch_id,rejected_event_ids:[],acks:[{
        attempt_id:assignment.attemptId,stream_id:a.id,binding:a.binding,level:'committed',committed_through:1}]});
      assert.deepEqual(await commit(batch),receipt);
      await assert.rejects(commit({...batch,events:[{...preview,observed_at:'updated'}]}),{code:'HQ409'});
      await assert.rejects(publisher.declare([{...output,byteSize:268435457}]),{code:'22023'});
      assert.deepEqual(await publisher.declare([output]),{missing:[output.uploadId]});
      await assert.rejects(publisher.declare([{...output,filename:'changed.bin'}]),{code:'HQ409'});
      const send=(fileId:string)=>publisher.upload(assets,fileId,(async function*(){yield buffer;})(),buffer.length,controller.signal);
      await assert.rejects(send(randomUUID()),{code:'42501'});
      await send(output.uploadId);
      await send(output.uploadId);
      assert.deepEqual(await publisher.declare([output]),{missing:[]});
    }
    await assert.rejects(completeAssignment(...args,...target,terminal),{code:'HQ409'});
    const stopped={...claims,confirmed_at:Math.floor(Date.now()/1000),method:abandon?'libvirt_absent_without_dispatch':'libvirt_destroy_then_absent'};
    const signed={...stopped,signature:createHmac('sha256',key).update('harniqo-resource-broker-v1\0stopped\0')
      .update(JSON.stringify(stopped,Object.keys(stopped).sort())).digest('hex')};
    await assert.rejects(recordVmStop(...args,...target,{...signed,signature:'1'.repeat(64)},abandon,keys),{code:'42501'});
    assert.deepEqual(await recordVmStop(...args,...target,signed,abandon,keys),{run_id,attempt_id:assignment.attemptId});
    assert.equal(await permit.confirmCurrent(controller.signal),false);
    await assert.rejects(publisher.declare([output]),{code:'HQ409'});
    controller.abort();
    assert.equal(await current(),null);
    assert.equal(await lookup(assignment.attemptId,installation,'lookup'),null);
    if (!abandon) {
      await assert.rejects(completeAssignment(...args,...target,{...terminal,
        model_usage:{tokens:{input:1,output:2,total:4}}}),{code:'22023'});
      const observed={...terminal,model_usage:{model:'fixture/unknown-counts'}};
      const result=await completeAssignment(...args,...target,observed);
      assert.deepEqual(await completeAssignment(...args,...target,observed),result);
      const usage=await owner.query('SELECT precision,served_model,input_tokens FROM harniqo.attempt_model_usage WHERE run_id=$1',[run_id]);
      assert.deepEqual(usage.rows,[{precision:'unknown',served_model:'fixture/unknown-counts',input_tokens:null}]);
    }
    assert.deepEqual((await readUsage(run_id)).gateway,budget);
    const item=await history(run_id);
    assert.equal(item.run.state,abandon?'failed':'succeeded');
    if (!abandon) assert.equal(item.output?.text,terminal.output_text);
    else {
      assert.equal(item.recovery?.category,'budget');
      // Vary only the final provider receipt in a rolled-back fixture.
      const tx=await owner.connect();
      try {
        await tx.query('BEGIN');
        await tx.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true)",
          [scope.organizationId,scope.principalId]);
        await tx.query('UPDATE harniqo.run_model_budgets SET last_denial=NULL WHERE run_id=$1',[run_id]);
        for (const [status,category] of [[429,'model_rate_limit'],[403,'model_authorization'],[503,'model'],[200,'execution']] as const) {
          await tx.query('UPDATE harniqo.workspace_model_requests SET upstream_status=$2 WHERE run_id=$1',[run_id,status]);
          const info=await tx.query('SELECT harniqo.run_recovery($1) AS info',[run_id]);
          assert.equal(info.rows[0].info.category,category);
        }
      } finally {
        await tx.query('ROLLBACK');
        tx.release();
      }
    }
    assert.equal(await offer(),null);
  }

  // The exact retirement record is replayable only after the Broker proves
  // that the VM has exited. No model call or native Run ID is invented.
  {
    const {run_id}=await submit(session,snapshot);
    const a=await offer();
    assert.ok(a?.broker_lease);
    const target=[a.id,a.binding] as const;
    const {assignment,native_resume}=await readAssignmentInput(...args,...target);
    assert.ok(native_resume);
    const row=await owner.query('SELECT resource_identity FROM harniqo.runner_assignments WHERE id=$1',[a.id]);
    const result={state:'failed' as const,continuation_refusal:'native_session_unavailable' as const,
      native_session_id:assignment.nativeSessionId,stop_proof:{resource_identity:String(row.rows[0].resource_identity),
        runtime_instance_id:runtimeInstanceId,attempt_id:assignment.attemptId,writer_exited:true as const}};
    const report=()=>completeAssignment(...args,...target,result);
    await assert.rejects(report(),{code:'HQ409'});
    const {issued_at,expires_at,signature,...claims}=a.broker_lease.claims;
    const stopped={...claims,confirmed_at:Math.floor(Date.now()/1000),method:'libvirt_destroy_then_absent'};
    const signed={...stopped,signature:createHmac('sha256',key).update('harniqo-resource-broker-v1\0stopped\0')
      .update(JSON.stringify(stopped,Object.keys(stopped).sort())).digest('hex')};
    await recordVmStop(...args,...target,signed,false,keys);
    await assert.rejects(completeAssignment(...args,...target,{...result,stop_proof:{...result.stop_proof,attempt_id:randomUUID()}}),{code:'HQ409'});
    const ack={run_id,state:'failed'};
    assert.deepEqual(await Promise.all([report(),report()]),[ack,ack]);
    assert.equal((await history(run_id)).continuation_refusal,'native_session_unavailable');
    assert.equal((await readUsage(run_id)).records.length,0);
  }

  // Both withdrawals irreversibly affect submission. Give each its own
  // disposable database so a configuration failure cannot mask MCP denial.
  const withdrawSecret=process.env.HARNIQO_TEST_MODEL_WITHDRAWAL==='1';
  // A stop issued between native dispatch and the platform ACK must retain
  // the original Attempt. Exercise late, replayed and missing start receipts.
  for (const mode of ['late','known','unknown','crash'] as const) {
    const {run_id}=await submit(session,snapshot);
    const a=await offer();
    assert.ok(a?.broker_lease);
    const target=[a.id,a.binding] as const;
    const {assignment}=await readAssignmentInput(...args,...target);
    const native={native_session_id:assignment.nativeSessionId,native_run_id:'run_'+randomBytes(16).toString('hex')};
    if (mode==='known') {
      await acknowledgeRunnerStart(...args,...target,native);
      await commitRunnerEvents(runner,fp,epoch,policy,{batch_id:randomUUID(),events:[{
        contract_version:'0.1.0',scope:{organization_id:organizationId,project_id:projectId},run_id,
        attempt_id:assignment.attemptId,runtime_instance_id:runtimeInstanceId,binding:a.binding,stream_id:a.id,
        source_seq:1,observed_at:new Date().toISOString(),type:'text.preview_delta',payload:{block_id:assignment.attemptId,text:'partial'}}]});
    }
    if (mode==='crash' && !withdrawSecret) {
      assert.ok(await lookup(assignment.attemptId,installation,'lookup'));
      const reserve=modelDispatch(gateway,slot.resource_id).mcpStep;
      const step=randomUUID();
      assert.equal(await reserve(assignment.attemptId,step,installation,'admin','call'),false);
      assert.equal(await reserve(assignment.attemptId,step,installation,'lookup','call'),true);
      assert.equal(await reserve(assignment.attemptId,step,installation,'lookup','call'),false);
      assert.deepEqual((await owner.query('SELECT mcp_installation_id,mcp_tool,mcp_action FROM harniqo.workspace_tool_steps WHERE step_id=$1',
        [step])).rows,[{mcp_installation_id:installation,mcp_tool:'lookup',mcp_action:'call'}]);
      assert.deepEqual((await lookup(assignment.attemptId,installation,'lookup'))?.member,
        {grantId:grant,revisionId:published.deployment_revision_id,principalId});
      assert.deepEqual(await consent(session,revoke,200),{status:'revoked',grant_id:grant});
      assert.equal((await consent(session,revoke,200)).status,'revoked');
      assert.ok((await capabilities(session)).missing.includes('mcp_tools'));
      assert.equal(await lookup(assignment.attemptId,installation,'lookup'),null);
      await consent(session,finish(grant),409);
      const next=await consent(session,prepare,200);
      assert.equal((await consent(session,finish(next.ticket),200)).status,'authorized');
      const membership=[organizationId,projectId,principalId];
      const submitRight=(enabled:boolean)=>owner.query(
        'UPDATE harniqo.project_memberships SET can_submit=$4 WHERE (organization_id,project_id,principal_id)=($1,$2,$3)',[...membership,enabled]);
      await submitRight(false);
      const readOnly=await capabilities(session);
      assert.equal(readOnly.mcp_authorizations,undefined);
      assert.ok(readOnly.missing.includes('mcp_tools'));
      await consent(session,prepare,409);
      await submitRight(true);
      const queued=async(id:string)=>(await owner.query('SELECT FROM harniqo.mcp_consent_tickets WHERE ticket=$1 AND cleanup_after IS NOT NULL',[id])).rowCount;
      assert.equal(await queued(next.ticket),1);
      assert.deepEqual((await capabilities(session)).mcp_authorizations,pending.mcp_authorizations);
      const again=await consent(session,prepare,200);
      assert.equal((await consent(session,finish(again.ticket),200)).status,'authorized');
      assert.equal(await lookup(assignment.attemptId,installation,'lookup'),null);
      await owner.query('UPDATE harniqo.mcp_installations SET revoked_at=now(),revoked_by=current_user WHERE installation_id=$1',[installation]);
      assert.equal(await lookup(assignment.attemptId,installation,'lookup'),null);
      assert.equal(await queued(again.ticket),1);
      const disabled=await capabilities(session);
      assert.ok(disabled.missing.includes('mcp_tools'));
      assert.ok(disabled.disabled_by_policy?.includes('mcp_tools'));
      assert.equal(disabled.mcp_authorizations,undefined);
      await consent(session,prepare,409);
      assert.equal(await reserve(assignment.attemptId,randomUUID(),installation,'lookup','call'),false);
    }
    const dispatch=modelDispatch(gateway,slot.resource_id);
    if (mode==='known' || mode==='late') {
      const key=randomBytes(32), credential=workspaceModelCredential(key,assignment);
      const route={guest:'10.11.12.2',path:'/v1/chat/completions',endpointRef:published.option.endpoint_ref,secretRef:published.option.secret_ref};
      const base={credential,peerAddress:route.guest,method:'POST' as const,headers:{'content-type':'application/json'}};
      const signal=new AbortController().signal;
      const grant=authorizeStep(route,key,dispatch);
      const step=(step_id=randomUUID(),changes={})=>grant({...base,path:'/harniqo/v1/tool-steps',
        body:Buffer.from(JSON.stringify({step_id})),...changes},signal);
      const first=randomUUID();
      assert.equal(await step(first,{credential:'0'.repeat(64)}),false);
      assert.equal(await step(first,{peerAddress:'10.11.12.6'}),false);
      assert.equal(await step(first),true);
      assert.equal(await step(first),false);
      let reserved=0;
      if (mode==='known') {
        assert.equal((await Promise.all([step(),step(),step()])).filter(Boolean).length,1);
      } else {
        const body=Buffer.from(JSON.stringify({model:published.option.model,messages:[{role:'user',content:'测'.repeat(190)}],max_tokens:1}));
        reserved=body.length;
        assert.ok(reserved<limits.max_input_tokens && reserved*2>limits.max_input_tokens);
        const call=authorizeModel(route,key,dispatch);
        const request={...base,path:route.path,body};
        const permits=await Promise.all([call(request,signal),call(request,signal)]);
        assert.equal((await Promise.all(permits.map(p=>p!.confirmCurrent(signal)))).filter(Boolean).length,1);
      }
      assert.equal(await step(),false);
      assert.equal(await dispatch.reserve(assignment.attemptId,randomUUID(),1,1),false);
      assert.deepEqual((await readUsage(run_id)).gateway,{...limits,authorized_requests:reserved?1:0,confirmed_responses:0,
        reserved_output_tokens:reserved?1:0,reserved_input_tokens:reserved,authorized_tool_steps:reserved?1:2,
        last_denial:reserved?'input_limit':'step_limit'});
    }
    const before=await history(run_id);
    let pendingBudget:object|undefined;
    if (mode==='crash' && withdrawSecret) {
      assert.ok(await lookup(assignment.attemptId,installation,'lookup'));
      const {input,elapsed}=await verifyStreamCancellation(tls,dispatch,assignment,published.option,withdrawModel);
      pendingBudget={...limits,authorized_requests:1,confirmed_responses:0,
        reserved_output_tokens:1,reserved_input_tokens:input,authorized_tool_steps:1};
      assert.deepEqual((await readUsage(run_id)).gateway,pendingBudget);
      assert.equal(await dispatch.reserve(assignment.attemptId,randomUUID(),1,1),false);
      console.log(JSON.stringify({scope:'M1-05 model withdrawal',closedMs:elapsed,providerRequests:1,
        postWithdrawalModel:403,postWithdrawalStep:403,confirmedResponses:0}));
    } else if (mode!=='crash') {
      const cancel=async()=>{assert.equal((await stop(run_id,before.run.revision)).stop_confirmed,false);};
      if (mode==='unknown') {
        // Native dispatch occurred, but the platform never received a start ACK.
        const {input,elapsed}=await verifyStreamCancellation(tls,dispatch,assignment,published.option,
          desktopCancellation ? ()=>desktopCancellation(run_id,'stop') : cancel);
        pendingBudget={...limits,authorized_requests:1,confirmed_responses:0,
          reserved_output_tokens:1,reserved_input_tokens:input,authorized_tool_steps:1};
        assert.deepEqual((await readUsage(run_id)).gateway,pendingBudget);
        console.log(JSON.stringify({scope:'M2-05 model cancellation',closedMs:elapsed,providerRequests:1,
          postStopModel:403,postStopStep:403,confirmedResponses:0}));
      } else await cancel();
      await assert.rejects(renewAssignment(...args,...target,keys),{code:'HQ409'});
      assert.equal(await dispatch.step(assignment.attemptId,randomUUID()),false);
    }
    const {issued_at,expires_at,signature,...claims}=a.broker_lease.claims;
    const stopped={...claims,confirmed_at:Math.floor(Date.now()/1000),
      method:mode==='crash'?'libvirt_absent_after_confirmed_start':'libvirt_destroy_then_absent'};
    const signed={...stopped,signature:createHmac('sha256',key).update('harniqo-resource-broker-v1\0stopped\0')
      .update(JSON.stringify(stopped,Object.keys(stopped).sort())).digest('hex')};
    const report=(detail:typeof native|{unconfirmed:true})=>recordVmStop(...args,...target,signed,true,keys,detail);
    await assert.rejects(report({...native,native_session_id:'harniqo_'+randomUUID()}),{code:'HQ409'});
    if (mode==='known') await assert.rejects(report({unconfirmed:true}),{code:'HQ409'});
    const held=await history(run_id);
    if (mode==='crash') assert.equal(held.run.state,before.run.state);
    else assert.ok(['stopping','reconciling'].includes(held.run.state));
    const detail=mode==='unknown'?{unconfirmed:true as const}:native;
    const ack={run_id,attempt_id:assignment.attemptId};
    assert.deepEqual(await Promise.all([report(detail),report(detail)]),[ack,ack]);
    await assert.rejects(report({...native,native_run_id:'run_'+randomBytes(16).toString('hex')}),{code:'HQ409'});
    await assert.rejects(recordVmStop(...args,...target,signed,false,keys),{code:'HQ409'});
    const after=await history(run_id);
    assert.equal(after.run.state,mode==='crash'?'failed':'cancelled');
    assert.equal((await owner.query('SELECT count(*)::int AS total FROM harniqo.hermes_attempts WHERE run_id=$1',[run_id])).rows[0].total,1);
    assert.equal(after.activity?.state,mode==='known'?'truncated':'unavailable');
    const {records,gateway:finalBudget}=await readUsage(run_id);
    if (pendingBudget) {
      assert.deepEqual(finalBudget,pendingBudget);
      if (mode==='unknown') await desktopCancellation?.(run_id,'reopen');
    }
    assert.equal(records.length,mode==='unknown'?0:1);
    if (mode!=='unknown') {
      assert.equal(records[0]?.source_id,native.native_run_id);
      assert.equal(records[0]?.precision,'unknown');
    }
    assert.equal(await offer(),null);
  }
  const countRuns=async()=>(await owner.query('SELECT id FROM harniqo.runs WHERE session_id=$1',[session])).rowCount;
  const previous=await countRuns();
  if (withdrawSecret) {
    assert.equal((await deniedSubmission(session,snapshot,409)).code,'CONFIGURATION_UNAVAILABLE');
    assert.equal(await countRuns(),previous);
    console.log(JSON.stringify({scope:'M1-05 model resubmission',newRuns:0,submission:409}));
    // Release the independent member grant only after proving model denial.
    assert.deepEqual(await consent(session,revoke,200),{status:'revoked',grant_id:grant});
  } else {
    assert.equal((await deniedSubmission(session,snapshot)).code,'CAPABILITY_UNSUPPORTED');
    assert.equal(await countRuns(),previous);
    console.log(JSON.stringify({scope:'M4-05 MCP withdrawal',newRuns:0,readOnlyConsent:409,consent:409,submission:422,oldGrantRestored:false}));
  }
}
