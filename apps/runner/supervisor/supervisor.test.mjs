import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openState } from './state.mjs';
import { ensureIdentity } from './identity.mjs';
import { stepHermes } from './hermes.mjs';
import { loadRunnerAuthority } from '../../control-plane/runner-registration/authority.ts';

async function directory(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(),'harniqo-supervisor-')));
  t.after(()=>rm(path,{recursive:true,force:true}));
  return path;
}

test('durable CSR and key survive lost enrollment and rotation receipts; second process cannot claim the same state',async t=>{
  const dir=await directory(t);
  const path=join(dir,'ticket');
  const openssl=process.env.HARNIQO_OPENSSL || '/usr/bin/openssl';
  const cert=join(dir,'ca.pem'), key=join(dir,'ca.key');
  execFileSync(openssl,['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-days','4',
    '-subj','/CN=supervisor-dev-ca','-addext','basicConstraints=critical,CA:TRUE','-keyout',key,'-out',cert],{stdio:'ignore'});
  await chmod(key,0o600);
  const authority=await loadRunnerAuthority(openssl,cert,key);
  const token=randomBytes(32).toString('base64url');
  await writeFile(path,token,{mode:0o600});
  const runner=randomUUID();
  const issued=new Map();
  const sign=async(route,body,options)=>{
    assert.equal(body.request_id.length,36);
    assert.match(body.csr_pem,/BEGIN CERTIFICATE REQUEST/);
    assert.deepEqual(Object.keys(body).sort(),['csr_pem','request_id']);
    if (route.endsWith('/enrollments')) assert.equal(options.token,token);
    else { assert.equal(options.identity.runner_id,runner); assert.equal(options.token,undefined); }
    const prior=issued.get(body.request_id);
    if (prior) {
      assert.equal(prior.csr,body.csr_pem);
      return prior.reply;
    }
    const signed=await authority.issue(runner,body.csr_pem);
    issued.set(body.request_id,{csr:body.csr_pem,reply:{runner_id:runner,certificate_pem:signed.certificatePem,expires_at:signed.expiresAt.toISOString()}});
    throw Error('dropped_response');
  };
  let state=await openState(dir,'deployment');
  try {
    await assert.rejects(openState(dir,'deployment'),/locked|busy/i);
    await assert.rejects(ensureIdentity(state,sign,path),/dropped_response/);
    state.close();
    state=await openState(dir,'deployment');
    const initial=await ensureIdentity(state,sign,path);
    await unlink(path);
    const nearExpiry=()=>Date.parse(initial.expires_at)-3*3600000;
    await assert.rejects(ensureIdentity(state,sign,path,undefined,nearExpiry),/dropped_response/);
    state.close();
    state=await openState(dir,'deployment');
    const rotated=await ensureIdentity(state,sign,path,undefined,nearExpiry);
    assert.equal(rotated.runner_id,initial.runner_id);
    assert.notEqual(rotated.key,initial.key);
    assert.equal(issued.size,2);
  } finally { state.close(); }
  await assert.rejects(openState(dir,'other-deployment'),/scope_changed/);
});

const platform={minimum_component_versions:{execution_agent:'0.1.1'}};
const agent={component:'execution_agent',software_version:'0.1.1',supported_contract_versions:['0.1.0'],build_id:'guest-1'};
const adapter={...agent,component:'adapter',build_id:'adapter-1'};

test('a cold or changed execution agent cannot receive input before negotiation; stop stays available',async()=>{
  const id=randomUUID(), binding={runtimeInstanceId:id};
  for(const components of [undefined,{agent:{...agent,software_version:'0.1.0'},adapter},
    {agent,adapter:{...adapter,supported_contract_versions:['1.0.0']}},{agent,adapter:agent}]) {
    let inputs=0, opened=0;
    const connector=Object.assign(async()=>{opened++;},{ready:async()=>({binding,ready:true,components})});
    const options={platform,config:{},a:{runtime_instance_id:id},local:{},connector,
      input:async()=>{inputs++;throw Error('unexpected_input');},save:()=>{}};
    await assert.rejects(stepHermes(options),/version_incompatible/);
    assert.equal(inputs,0);
    assert.equal(opened,0);
    assert.equal(options.local.stop,true);
    await stepHermes({...options,stopping:true});
  }
});

for (const kind of ['approval','question']) test('a delayed '+kind+' cannot resume a writer after its lease expires',async t=>{
  const now=Date.now();
  const clock=t.mock.method(Date,'now',()=>now);
  const runtimeInstanceId=randomUUID(),attemptId=randomUUID();
  const a={runtime_instance_id:runtimeInstanceId,lease_expires_at:new Date(now+2000).toISOString()};
  const local={identity:{attemptId,nativeSessionId:'harniqo_'+randomUUID()},nativeRunId:'run_'+'a'.repeat(32),startAcknowledged:true};
  const prompt={attemptId,promptId:randomUUID(),generation:1,parametersSha256:'d'.repeat(64)};
  const dispatch={...prompt,expiresAtMs:now+10000,decision:'approve',answer:'continue',commandId:randomUUID()};
  let delivered=0;
  const send=async()=>{delivered++;return {resolved:false};};
  const connector=Object.assign(async()=>({hermes:{
    inspect:async()=>({status:kind==='approval'?'waiting_for_approval':'running',[kind]:prompt}),
    respondApproval:send,answerQuestion:send,
  }}),{ready:async()=>({binding:{runtimeInstanceId}})});
  const ctx={config:{},a,local,connector,save:()=>{},signal:new AbortController().signal,
    [kind]:async()=>{clock.mock.mockImplementation(()=>now+2000);return dispatch;}};
  await assert.rejects(stepHermes(ctx),/assignment_lease_expired/);
  assert.equal(delivered,0);
  assert.equal(JSON.stringify(local).includes(dispatch.commandId),false);
  a.lease_expires_at=new Date(now+8000).toISOString();
  await stepHermes(ctx);
  assert.equal(delivered,1);
});

test('recover lost native start receipt without a duplicate start and publish only a stopped writer',async t=>{
  const dir=await directory(t);
  let db=await openState(dir,'test');
  const binding={};
  for (const k of ['organizationId','projectId','principalId','workspaceId','executionTargetId','deploymentRevisionId',
    'configurationRevisionId','budgetPolicyId','runtimeInstanceId','harnessReleaseId','platformEpoch']) binding[k]=randomUUID();
  binding.instanceGeneration=1;
  const config={...binding};
  const session=randomUUID();
  const i={...binding,commandId:randomUUID(),runId:randomUUID(),attemptId:randomUUID(),inputSnapshotId:randomUUID(),
    nativeSessionId:'harniqo_'+session,configurationSha256:'b'.repeat(64),leaseGeneration:1};
  const a={id:randomUUID(),lease_expires_at:new Date(Date.now()+60000).toISOString(),
    owner:{kind:'agent_attempt',run_id:i.runId,attempt_id:i.attemptId},scope:{organization_id:i.organizationId,
    project_id:i.projectId},runtime_instance_id:i.runtimeInstanceId,workspace_id:i.workspaceId,resource_identity:randomUUID(),
    configuration_revision_id:i.configurationRevisionId,configuration_sha256:i.configurationSha256,
    deployment_revision_id:i.deploymentRevisionId,input_snapshot_id:i.inputSnapshotId,binding:{platform_epoch:i.platformEpoch,
      lease_generation:i.leaseGeneration},limits:{max_output_bytes:65536}};
  let starts=0,acks=0,proven=false;
  const native='run_'+randomBytes(16).toString('hex');
  const exec={assertLive:async()=>true,hermes:{attach:async id=>({nativeSessionId:id}),start:async()=>{starts++;throw Error('lost_native_receipt');},
    inspect:async()=>({nativeRunId:native,nativeSessionId:i.nativeSessionId,status:'completed'}),readReply:async()=>'verified reply'},confirmTerminal:async()=>proven ? {nativeRunId:native,writerExited:true} : null};
  let components={agent,adapter};
  const connector=Object.assign(async()=>exec,{ready:async()=>({binding,components,ready:true,configurationSha256:i.configurationSha256}),lookupStart:async()=>({nativeRunId:native})});
  const input=async()=>({assignment:i,prompt:'task',input_snapshot_id:i.inputSnapshotId,native_resume:false,session_id:session});
  const step=()=>stepHermes({config,platform,a,local:db.assignments()[0].local,connector,signal:new AbortController().signal,input,
    started:async()=>{acks++; return {run_id:i.runId,native_run_id:native};},save:l=>db.update(a,l)});
  try {
    db.accept(a);
    // A synchronous ledger write can outlive the timeout without giving the
    // event loop an opportunity to deliver its abort notification.
    const clock=t.mock.method(Date,'now',Date.now);
    try {
      await assert.rejects(stepHermes({config,platform,a,local:db.assignments()[0].local,connector,
        signal:new AbortController().signal,input,save:l=>{
          db.update(a,l);
          if(l.startIntent) clock.mock.mockImplementation(()=>Date.parse(a.lease_expires_at));
        }}),/assignment_lease_expired/);
      assert.equal(starts,0);
      assert.equal(db.assignments()[0].local.startIntent,undefined);
    } finally {clock.mock.restore();}
    await assert.rejects(step(),/lost_native_receipt/);
    // A restart into an older build must not prevent lookup and retirement
    // of the writer that already took the command.
    components=undefined;
    db.close();
    db=await openState(dir,'test');
    await assert.rejects(step(),/unconfirmed_writer/);
    assert.equal(db.assignments()[0].local.result,undefined);
    proven=true;
    await step();
    const {result}=db.assignments()[0].local;
    assert.equal(result.native_run_id,native);
    assert.equal(result.stop_proof.attempt_id,i.attemptId);
    assert.equal(result.output_text,'verified reply');
    assert.equal(starts,1);
    assert.equal(acks,1);
    for (const badText of ['x'.repeat(262145),'a\0b','\ud800']) {
      exec.hermes.readReply=async()=>badText;
      a.limits.max_output_bytes=524288;
      await step();
      const failed=db.assignments()[0].local.result;
      assert.equal(failed.state,'failed');
      assert.equal(failed.output_text,'native_reply_unrepresentable');
      assert.equal(failed.stop_proof.writer_exited,true);
    }
    a.limits.max_output_bytes=1;
    await step();
    assert.equal(db.assignments()[0].local.result.output_text,'!');

    db.release(a.id);
    components={agent,adapter};
    const resumed = {...i,attemptId:randomUUID(),runId:randomUUID(),commandId:randomUUID(),leaseGeneration:2};
    const next = {...a,id:randomUUID(),owner:{...a.owner,run_id:resumed.runId,attempt_id:resumed.attemptId},
      binding:{...a.binding,lease_generation:2}};
    db.accept(next);
    exec.hasNativeSession=async()=>false;
    await stepHermes({config,platform,a:next,local:db.assignments()[0].local,connector,signal:AbortSignal.timeout(3000),
      input:async()=>({...await input(),assignment:resumed,native_resume:true}),save:item=>db.update(next,item)});
    db.close();
    db=await openState(dir,'test');
    const recovered=db.assignments()[0].local;
    assert.equal(recovered.startIntent,undefined);
    assert.deepEqual(recovered.result,{state:'failed',continuation_refusal:'native_session_unavailable',
      native_session_id:i.nativeSessionId,stop_proof:{resource_identity:a.resource_identity,runtime_instance_id:i.runtimeInstanceId,
        attempt_id:resumed.attemptId,writer_exited:true}});
    assert.equal(starts,1);
  } finally {db.close();}
});

test('one outstanding page survives restart, a foreign or overreaching ACK cannot advance it',async t=>{
  const {followProgress,flushProgress,followSummary}=await import('./events.mjs');
  const dir=await directory(t);
  const a={id:randomUUID(),owner:{run_id:randomUUID(),attempt_id:randomUUID()},
    scope:{organization_id:randomUUID(),project_id:randomUUID()},runtime_instance_id:randomUUID(),
    binding:{platform_epoch:randomUUID(),lease_generation:3},limits:{max_output_bytes:32}};
  let db=await openState(dir,'progress');
  let batch;
  const signal=AbortSignal.timeout(5000);
  const save=local=>db.update(a,local);
  try {
    db.accept(a,{nativeRunId:'run_'+randomBytes(16).toString('hex')});
    const page={events:[{seq:0},{seq:1,text:'partial'}],state:'more'};
    await assert.rejects(followProgress({a,local:db.assignments()[0].local,save,
      send:async value=>{batch=value;throw Error('response_lost');}},
      {readNativeEvents:async()=>page},signal),/response_lost/);
    db.close();
    db=await openState(dir,'progress');
    const {local}=db.assignments()[0];
    assert.deepEqual(local.pendingEvents.batch,batch);
    assert.equal(local.follow,undefined);
    assert.equal(followSummary(local).event_follow.state,'truncated');
    const ack={attempt_id:a.owner.attempt_id,stream_id:a.id,level:'committed',committed_through:1,binding:a.binding};
    const replay=fields=>flushProgress({a,local,save,send:async body=>{
      assert.deepEqual(body,batch);
      return {batch_id:body.batch_id,acks:[{...ack,...fields}],rejected_event_ids:[]};
    }});
    for (const bad of [{committed_through:2},{stream_id:randomUUID()},{binding:{...a.binding,lease_generation:4}}]) {
      await assert.rejects(replay(bad),/progress_ack_unconfirmed/);
      assert.ok(db.assignments()[0].local.pendingEvents);
    }
    await replay({});
    assert.equal(db.assignments()[0].local.pendingEvents,undefined);
    assert.equal(local.follow.cursor,1);
    await followProgress({a,local,save},{readNativeEvents:async(_id,after)=>{
      assert.equal(after,1);
      return {events:[{seq:2,text:'exceeds budget'}],state:'closed'};
    }},signal);
    assert.deepEqual(followSummary(local),{event_follow:{cursor:1,source_seq:1,state:'limited'}});
  } finally {db.close();}
});

for (const write of ['claim','progress']) test('SQLite full during '+write+' fences work and preserves durable state',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const dir=await directory(t);
  const claim={request_id:randomUUID()};
  const a={id:randomUUID()};
  const pending={pendingEvents:{batch:{batch_id:randomUUID()}}};
  let state=await openState(dir,'full');
  try {
    state.accept(a,pending);
    state.save('claim',claim);
  } finally {state.close();}
  // Limit only this connection. Exhaust real SQLite pages without filling the host volume.
  const exec=DatabaseSync.prototype.exec;
  const hook=t.mock.method(DatabaseSync.prototype,'exec',function(sql) {
    exec.call(this,sql);
    if(sql==='COMMIT') exec.call(this,'PRAGMA max_page_count=1');
  });
  try {state=await openState(dir,'full');} finally {hook.mock.restore();}
  try {
    const data='x'.repeat(65536);
    const persist=write==='claim' ? ()=>state.accept({id:randomUUID(),data})
      : ()=>state.update(a,{pendingEvents:{batch:{data}}});
    assert.throws(persist,/supervisor_storage_full/);
    assert.ok(state.storageFailure.aborted);
    assert.throws(()=>state.update(a,{}),/supervisor_storage_full/);
    assert.throws(()=>state.release(a.id),/supervisor_storage_full/);
    assert.throws(()=>state.save('claim',null),/supervisor_storage_full/);
  } finally {state.close();}
  state=await openState(dir,'full',true);
  try {
    assert.deepEqual(state.value('claim'),claim);
    assert.deepEqual(state.assignments(),[{assignment:a,local:pending}]);
    state.update(a,{done:true});
  } finally {state.close();}
});
