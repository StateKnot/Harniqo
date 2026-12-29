import { externalOpenCode } from './external-opencode.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { OpenCodeAdapter } from '../../../packages/adapters/opencode/adapter.ts';
import { OpenCodeServer } from '../../../packages/adapters/opencode/server.ts';
import { OpenCodeFixture } from './opencode.fixture.ts';

async function collect<T>(events:AsyncIterable<T>) {
  const rows:T[]=[];
  for await (const event of events) rows.push(event);
  return rows;
}

async function fixture(t:TestContext,approval=false) {
  const server=new OpenCodeFixture();
  const stateDirectory=realpathSync(mkdtempSync(join(tmpdir(),'opencode-')));
  const binding={organizationId:randomUUID(),projectId:randomUUID(),principalId:randomUUID(),workspaceId:randomUUID(),
    executionTargetId:randomUUID(),deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),
    budgetPolicyId:randomUUID(),runtimeInstanceId:randomUUID(),harnessReleaseId:randomUUID(),platformEpoch:randomUUID(),instanceGeneration:1};
  const input={nativeSessionId:server.id,text:'给出结果',idempotencyKey:randomUUID()};
  const relative='harniqo-run-'+input.idempotencyKey+'/outputs/';
  const workspaceDirectory=join(stateDirectory,'workspace');
  const profile=approval?{outputApproval:true as const,workspaceDirectory}:{};
  if (approval) mkdirSync(join(workspaceDirectory,relative),{recursive:true});
  const adapterOptions={sensitive:(text:string)=>text.includes('provider-marker'),...await server.listen(binding),nativeSessionId:server.id,stateDirectory,...profile};
  const signal=AbortSignal.timeout(10000);
  let client:OpenCodeAdapter|undefined;
  t.after(()=>{client?.close();server.close();rmSync(stateDirectory,{recursive:true,force:true});});
  return {server,adapterOptions,signal,api:new OpenCodeServer(adapterOptions),
    open:()=>{client?.close();return client=new OpenCodeAdapter(adapterOptions);},
    input,relative};
}

test('provisioning requires enforced credentials, pinned version, bound session and unchanged permissions',async t=>{
  const {server,api,adapterOptions,open,signal}=await fixture(t);
  assert.throws(()=>new OpenCodeServer({...adapterOptions,origin:'http://example.invalid'}));
  await assert.rejects(new OpenCodeServer({...adapterOptions,password:randomUUID()}).ready(signal),/auth_rejected/u);
  server.authDisabled=true;
  await assert.rejects(api.createSession(signal),/auth_not_enforced/u);
  server.authDisabled=false;
  server.version='other';
  await assert.rejects(api.createSession(signal),/version_mismatch/u);
  server.version='1.19.5';
  assert.equal(await api.createSession(signal),server.id);
  const client=open();
  await client.attach(server.id);
  server.session!.permission=[];
  await assert.rejects(client.attach(server.id),/permission_mismatch/u);
  server.session!.directory='/data/other';
  await assert.rejects(client.attach(server.id),/session_mismatch/u);
  delete server.session;
  assert.equal(await client.hasNativeSession(server.id,signal),false);
  assert.equal(server.creates,1);
});

test('lost acknowledgement binds to the exact stored message after restart and never resubmits',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  server.lose=true;
  await assert.rejects(open().start(input),/unavailable/u);
  const client=open();
  await assert.rejects(client.start(input),/unconfirmed/u);
  const user=server.messages[0]!.info;
  const message=user.id;
  user.id='msg_'+'b'.repeat(26);
  server.messages[0]!.parts[0]!.messageID=user.id;
  assert.equal(await client.recoverStart(server.id,input.idempotencyKey,signal),undefined);
  user.id=server.messages[0]!.parts[0]!.messageID=message;
  const id=await client.recoverStart(server.id,input.idempotencyKey,signal);
  assert.ok(id);
  assert.deepEqual(await client.start(input),{nativeRunId:id,replayed:true});
  await assert.rejects(client.start({...input,text:'changed'}));
  assert.equal(server.prompts.length,1);
  assert.equal((await client.inspect(id,server.id)).status,'running');
  server.active=false;
  assert.equal((await client.inspect(id,server.id)).status,'unknown');
  server.finish('完成',21);
  const result=await client.inspect(id,server.id);
  assert.deepEqual(result,{nativeRunId:id,nativeSessionId:server.id,status:'completed',model:server.model,output:'完成',tokens:{total:21}});
  assert.deepEqual(await open().inspect(id,server.id),result);
});

test('resume checks the completed reply and approved tool history even if the prior prompt is intact',async t=>{
  const {api,server,signal,input,open,relative}=await fixture(t,true);
  await api.createSession(signal);
  const client=open(),{nativeRunId:id}=await client.start(input);
  server.requestWrite(relative+'result.txt','已审批');
  const pending=await client.inspect(id,server.id);
  assert.ok(pending.status==='waiting_for_approval' && pending.approval);
  await client.respondApproval(id,server.id,pending.approval,'allow',Date.now()+5000,signal);
  server.finish('完成',9);
  const confirmed=await client.inspect(id,server.id);
  assert.equal(confirmed.status,'completed');
  const next=open();
  const follow={...input,idempotencyKey:randomUUID()};
  const original=structuredClone(server.messages);
  for (const change of ['missing','reply','parent','model','agent','tool','content','message']) {
    server.messages.splice(0,server.messages.length,...structuredClone(original));
    const answer=server.messages.at(-1)!;
    if (change==='missing') server.messages.pop();
    if (change==='reply') answer.parts.at(-1)!.text='替换内容';
    if (change==='parent') answer.info.parentID=randomUUID();
    if (change==='model') answer.info.modelID='another-model';
    if (change==='agent') answer.info.agent='another-agent';
    if (change==='tool') server.messages.splice(1,1);
    if (change==='content') {
      const state=server.messages[1]!.parts[0]!.state as {input:{content:string}};
      state.input.content='未批准';
    }
    if (change==='message') {
      answer.info.id=randomUUID();
      for (const part of answer.parts) part.messageID=answer.info.id;
    }
    assert.equal(await next.hasNativeSession(server.id,signal),false,change);
    await assert.rejects(next.start(follow),/opencode_history_changed/u);
    assert.deepEqual(await next.inspect(id,server.id),confirmed);
    assert.equal(server.prompts.length,1);
  }
  server.messages.splice(0,server.messages.length,...original);
  assert.equal(await next.hasNativeSession(server.id,signal),true);
  assert.equal((await next.start(follow)).replayed,false);
  assert.equal(server.prompts.length,2);
  assert.equal(server.creates,1);
  assert.deepEqual(server.decisions,['once']);
});

test('an upgraded OpenCode ledger requires the original reply without creating another session',async t=>{
  const {api,server,signal,input,open,adapterOptions}=await fixture(t);
  await api.createSession(signal);
  const prior=new OpenCodeAdapter(adapterOptions);
  try {
    const {nativeRunId}=await prior.start(input);
    server.finish('旧版回复',4);
    assert.equal((await prior.inspect(nativeRunId,server.id)).status,'completed');
  } finally { prior.close(); }
  const db=new DatabaseSync(join(adapterOptions.stateDirectory,'opencode.sqlite'));
  try { db.exec('ALTER TABLE turns DROP COLUMN reply_digest'); } finally { db.close(); }
  const current=open();
  assert.equal(await current.hasNativeSession(server.id,signal),true);
  const reply=server.messages.pop()!;
  assert.equal(await current.hasNativeSession(server.id,signal),false);
  server.messages.push(reply);
  reply.parts.at(-1)!.text='错误回复';
  await assert.rejects(current.start({...input,idempotencyKey:randomUUID()}),/opencode_history_changed/u);
  assert.equal(server.prompts.length,1);
  assert.equal(server.creates,1);
});

test('resume verifies every retained turn and refuses missing, replaced or foreign context before dispatch',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const client=open();
  for(const text of ['first','second','third']) {
    const {nativeRunId}=await client.start({...input,text,idempotencyKey:randomUUID()});
    server.finish(text+' reply',1);
    assert.equal((await client.inspect(nativeRunId,server.id)).status,'completed');
  }
  const restored=open();
  const history=structuredClone(server.messages);
  const reset=()=>server.messages.splice(0,server.messages.length,...structuredClone(history));
  for(const change of ['remove','replace','drop-turn','reorder','insert']) {
    reset();
    if(change==='remove') server.messages.splice(1,1);
    if(change==='replace') server.messages[1]!.parts.at(-1)!.text='changed';
    if(change==='drop-turn') server.messages.splice(0,2);
    if(change==='reorder') server.messages.splice(2,0,...server.messages.splice(0,2));
    if(change==='insert') {
      const extra=structuredClone(history[0]!);
      extra.info.id='msg_'+'a'.repeat(26);
      for(const part of extra.parts) part.messageID=extra.info.id;
      server.messages.unshift(extra);
    }
    assert.equal(await restored.hasNativeSession(server.id,signal),false,change);
    await assert.rejects(restored.start(input),/opencode_history_changed/u);
    assert.equal(server.prompts.length,3);
  }
  reset();
  server.pageSize=3;
  server.pages.length=0;
  assert.equal(await restored.hasNativeSession(server.id,signal),true);
  assert.deepEqual(server.pages,[6,3]);
  server.messages[1]!.parts.at(-1)!.text='changed';
  await assert.rejects(restored.start(input),/opencode_history_changed/u);
  assert.equal(server.prompts.length,3);
  reset();
  server.pageSize=1;
  server.repeatCursor=true;
  await assert.rejects(restored.start(input),/opencode_invalid_page/u);
  server.repeatCursor=false;
  const next=await restored.start(input);
  server.finish('fourth',1);
  server.pages.length=0;
  assert.equal((await restored.inspect(next.nativeRunId,server.id)).status,'completed');
  assert.deepEqual(server.pages,[8,7]);
  assert.equal(server.prompts.length,4);
  assert.equal(await open().hasNativeSession(server.id,signal),true);
});

test('OpenCode retains complete per-turn splits across pages and restart without pricing ambiguous steps',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const client=open();
  server.pageSize=1;
  const step={input:23,output:4,total:27,cache:{read:0,write:0},reasoning:0};
  const ids:string[]=[];
  for (const [earlier,expected] of [
    [step,{input:39,output:11,total:50}],
    [{...step,input:12,output:2,cache:{read:11,write:0},reasoning:2},{input:39,output:11,total:50}],
    [{...step,input:12,cache:{read:11,write:0}},{input:39,output:11,total:50}],
    [{...step,output:2,reasoning:2},{input:39,output:11,total:50}],
    [{...step,input:24,cache:{read:-1,write:0}},{total:50}],
    [{...step,input:12,cache:{read:10,write:1}},{total:50}],
    [{...step,input:12,cache:{read:11}},{total:50}],
    [{...step,input:12,cache:{read:'11',write:0}},{total:50}],
    [{...step,output:5,reasoning:-1},{total:50}],
    [{...step,input:12,output:2,cache:{read:10.5,write:0},reasoning:2.5},{total:50}],
    [{total:27},{total:50}],
    [{...step,output:3},{total:50}],
    [{...step,output:-1,input:28},{total:50}],
    [{...step,cache:{read:4,write:0}},{total:50}],
    [{...step,reasoning:2},{total:50}],
    [{...step,cache:null},{total:50}],
    [{...step,total:Number.MAX_SAFE_INTEGER},undefined],
  ] as const) {
    const {nativeRunId:id}=await client.start({...input,idempotencyKey:randomUUID()});
    ids.push(id);
    server.finish('',27);
    Object.assign(server.messages.at(-1)!.info,{finish:'tool-calls',tokens:earlier});
    server.finish('done',23);
    server.messages.at(-1)!.info.tokens={...step,input:16,output:7,total:23};
    const result=await client.inspect(id,server.id,signal);
    assert.equal(result.status,'completed');
    assert.deepEqual(result.tokens,expected);
  }
  assert.deepEqual((await open().inspect(ids[0]!,server.id,signal)).tokens,{input:39,output:11,total:50});
});

test('a single turn longer than the native page still yields one complete receipt',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const client=open();
  const {nativeRunId:id}=await client.start(input);
  for(let i=0;i<100;i++) {
    server.finish('',1);
    server.messages.at(-1)!.info.finish='tool-calls';
  }
  server.finish('last answer',7);
  server.pages.length=0;
  const result=await client.inspect(id,server.id,signal);
  assert.equal(result.status,'completed');
  assert.equal(result.output,'last answer');
  assert.deepEqual(result.tokens,{total:107});
  assert.deepEqual(server.pages,[102,2]);
  const restored=open();
  assert.equal(await restored.hasNativeSession(server.id,signal),true);
  assert.deepEqual(await restored.inspect(id,server.id,signal),result);
  server.messages.splice(1,1);
  assert.equal(await restored.hasNativeSession(server.id,signal),false);
  assert.equal(server.prompts.length,1);
});

for (const error of ['MessageAbortedError','UnknownError']) {
  test('a stopped or failed turn retains its exact native reply after restart: '+error,async t=>{
    const {server,api,open,signal,input}=await fixture(t);
    await api.createSession(signal);
    const client=open();
    const {nativeRunId:id}=await client.start(input);
    server.finish('partial',2);
    const reply=server.messages.at(-1)!;
    reply.info.error={name:error};
    const outcome=await client.inspect(id,server.id);
    assert.equal(outcome.status,error==='MessageAbortedError'?'cancelled':'failed');
    const restored=open();
    const next={...input,idempotencyKey:randomUUID()};
    assert.equal(await restored.hasNativeSession(server.id,signal),true);
    server.messages.pop();
    assert.equal(await restored.hasNativeSession(server.id,signal),false);
    await assert.rejects(restored.start(next),/opencode_history_changed/);
    server.messages.push(reply);
    reply.info.error={name:'DifferentOutcome'};
    await assert.rejects(restored.start(next),/opencode_history_changed/);
    reply.info.error={name:error};
    reply.parts.at(-1)!.text='replacement';
    await assert.rejects(restored.start(next),/opencode_history_changed/);
    assert.deepEqual(await restored.inspect(id,server.id),outcome);
    assert.equal(server.prompts.length,1);
    reply.parts.at(-1)!.text='partial';
    await restored.start(next);
    assert.equal(server.prompts.length,2);
  });
}

test('a legacy cancellation remains readable but cannot authorize a new turn without a transcript digest',async t=>{
  const {server,api,adapterOptions,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const prior=new OpenCodeAdapter(adapterOptions);
  const {nativeRunId:id}=await prior.start(input);
  server.finish('partial',2);
  server.messages.at(-1)!.info.error={name:'MessageAbortedError'};
  const outcome=await prior.inspect(id,server.id);
  prior.close();
  assert.equal(outcome.status,'cancelled');
  const db=new DatabaseSync(join(adapterOptions.stateDirectory,'opencode.sqlite'));
  try { db.exec('UPDATE turns SET reply_digest=NULL'); } finally { db.close(); }
  const current=open();
  assert.deepEqual(await current.inspect(id,server.id),outcome);
  assert.equal(await current.hasNativeSession(server.id,signal),false);
  await assert.rejects(current.start({...input,idempotencyKey:randomUUID()}),/opencode_history_changed/);
  assert.equal(server.prompts.length,1);
  assert.equal(server.creates,1);
});

test('capture a confirmed native cancellation before the dedicated host shuts the server down',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const client=open();
  const {nativeRunId:id}=await client.start(input);
  server.server.on('request',req=>{
    if (req.url?.endsWith('/abort')) {
      server.finish('partial',2);
      server.messages.at(-1)!.info.error={name:'MessageAbortedError'};
    }
  });
  assert.equal(await client.abort(id,server.id,signal),true);
  client.writerExited(id,server.id);
  const restored=open();
  assert.equal((await restored.inspect(id,server.id)).status,'cancelled');
  assert.equal(await restored.hasNativeSession(server.id,signal),true);
  server.messages.pop();
  assert.equal(await restored.hasNativeSession(server.id,signal),false);
});

test('an abort acknowledgement without native cancellation history cannot authorize a follow-up',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const client=open();
  const {nativeRunId:id}=await client.start(input);
  assert.equal(await client.abort(id,server.id,signal),true);
  assert.equal((await client.inspect(id,server.id)).status,'running');
  server.active=false;
  client.writerExited(id,server.id);
  const restored=open();
  assert.equal((await restored.inspect(id,server.id)).status,'cancelled');
  assert.equal(await restored.hasNativeSession(server.id,signal),false);
  await assert.rejects(restored.start({...input,idempotencyKey:randomUUID()}),/opencode_history_changed/);
  assert.equal(server.prompts.length,1);
});

test('a previous turn cannot abort a new command, and model substitution cannot produce a visible reply',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const client=open();
  const first=await client.start(input);
  server.finish('ok',1);
  await client.inspect(first.nativeRunId,server.id);
  const next=await client.start({...input,idempotencyKey:randomUUID()});
  assert.notEqual(server.prompts[0]?.messageID,server.prompts[1]?.messageID);
  assert.equal(await client.abort(first.nativeRunId,server.id,signal),false);
  assert.equal(await client.abort(next.nativeRunId,server.id,signal),true);
  assert.equal(server.aborts,1);
  assert.equal((await client.inspect(next.nativeRunId,server.id)).status,'running');
  server.finish('private',2,'other');
  assert.deepEqual(await client.inspect(next.nativeRunId,server.id),{nativeRunId:next.nativeRunId,nativeSessionId:server.id,status:'failed',diagnostic:'model_mismatch'});
  const restarted=open();
  assert.equal(await restarted.hasNativeSession(server.id,signal),false);
  await assert.rejects(restarted.start({...input,idempotencyKey:randomUUID()}),/opencode_history_changed/);
  assert.equal(server.prompts.length,2);
});

for (const change of ['model','permission','directory','external-read','unapproved-write','unapproved-edit'] as const) {
  test('OpenCode withholds live text and terminal output after '+change,async t=>{
    const {server,api,open,signal,input}=await fixture(t);
    await api.createSession(signal);
    const client=open(),{nativeRunId:id}=await client.start(input);
    server.finish('unverified reply',9);
    const row=server.messages.at(-1)!;
    if (change==='model') server.session!.model={providerID:'harniqo',id:'changed'};
    if (change==='permission') server.session!.permission=[];
    if (change==='directory') server.session!.directory='/data/other';
    if (change==='external-read' || change==='unapproved-write' || change==='unapproved-edit') {
      const read=change==='external-read';
      row.parts.push({id:'prt_file',type:'tool',tool:read?'read':change==='unapproved-edit'?'edit':'write',callID:'call_file',
        sessionID:server.id,messageID:row.info.id,state:{status:'completed',time:{start:1,end:2},
          input:{filePath:read?'../workspace-other/data.txt':'outside-output.txt',content:'unverified'}}});
    }
    const failure={nativeRunId:id,nativeSessionId:server.id,status:'failed',
      diagnostic:change==='model'?'model_mismatch':'file_boundary'};
    assert.deepEqual(await client.inspect(id,server.id),failure);
    const restarted=open();
    assert.deepEqual(await restarted.inspect(id,server.id),failure);
    assert.deepEqual(await collect(restarted.followEvents(id,null,signal)),[]);
  });
}

test('OpenCode checks the actual completed write against the one-time grant',async t=>{
  const {api,server,signal,input,open,relative}=await fixture(t,true);
  await api.createSession(signal);
  const client=open(),{nativeRunId:id}=await client.start(input);
  const state=server.requestWrite(relative+'result.txt','approved');
  const pending=await client.inspect(id,server.id);
  assert.ok(pending.status==='waiting_for_approval' && pending.approval);
  await client.respondApproval(id,server.id,pending.approval,'allow',Date.now()+5000,signal);
  state.input.content='changed';
  server.finish('unverified reply',11);
  const restarted=open();
  assert.deepEqual(await restarted.inspect(id,server.id),{nativeRunId:id,nativeSessionId:server.id,status:'failed',diagnostic:'file_boundary'});
  assert.deepEqual(server.decisions,['once']);
  assert.ok(!(await collect(restarted.followEvents(id,null,signal))).some(e=>e.event==='message.delta'));
  assert.equal(restarted.approvedFile(input.idempotencyKey,{...pending.approval,sha256:pending.approval.contentSha256}),false);
});

test('approval binds the exact Attempt, path, tool, bytes and decision across restarts',async t=>{
  const {api,server,signal,input,open,relative}=await fixture(t,true);
  await api.createSession(signal);
  const client=open(),{nativeRunId:id}=await client.start(input);
  const state=server.requestWrite(relative+'result.txt','输出');
  const observed=await client.inspect(id,server.id);
  assert.ok(observed.status==='waiting_for_approval' && observed.approval);
  const {approval}=observed;
  assert.equal(approval.filename,'result.txt');
  assert.equal(approval.byteSize,6);
  const restarted=open();
  const approve=(deadline=Date.now()+5000)=>restarted.respondApproval(id,server.id,approval,'allow',deadline,signal);
  await assert.rejects(approve(Date.now()-1));
  state.input.content='different';
  await assert.rejects(approve(),/approval_changed/u);
  state.input.content='输出';
  const message=server.messages.at(-1)!;
  message.parts.push({type:'tool',tool:'read',sessionID:server.id,messageID:message.info.id,
    state:{status:'completed',input:{filePath:'../outside.txt'}}});
  await assert.rejects(approve(),{diagnostic:'file_boundary'});
  message.parts.pop();
  assert.deepEqual(server.decisions,[]);
  await approve();
  await assert.rejects(approve());
  assert.deepEqual(server.decisions,['once']);
  const file={...approval,sha256:approval.contentSha256};
  assert.equal(restarted.approvedFile(input.idempotencyKey,file),true);
  assert.equal(restarted.approvedFile(randomUUID(),file),false);
  assert.equal(restarted.approvedFile(input.idempotencyKey,{...file,sha256:'0'.repeat(64)}),false);
});

test('only a confirmed denial matching the final failed write releases an idle session',async t=>{
  const {api,server,signal,input,open,relative}=await fixture(t,true);
  await api.createSession(signal);
  const client=open(),{nativeRunId:id}=await client.start(input);
  const state=server.requestWrite(relative+'result.txt','输出');
  const pending=await client.inspect(id,server.id);
  assert.ok(pending.status==='waiting_for_approval' && pending.approval);
  await client.respondApproval(id,server.id,pending.approval,'deny',Date.now()+5000,signal);
  const restarted=open();
  const message=server.messages.at(-1)!;
  const part=message.parts[0]!;
  Object.assign(state,{status:'error',time:{...state.time,end:Date.now()}});
  Object.assign(message.info,{finish:'tool-calls',time:{completed:Date.now()}});
  const status=async()=> (await restarted.inspect(id,server.id)).status;
  assert.equal(await status(),'running');
  server.active=false;
  state.input.content='different';
  assert.equal(await status(),'unknown');
  state.input.content='输出';
  const call=part.callID;
  part.callID='other';
  assert.equal(await status(),'unknown');
  part.callID=call;
  assert.equal(await status(),'failed');
  assert.equal((await open().attach(server.id)).nativeSessionId,server.id);
  assert.deepEqual(server.decisions,['reject']);
});

test('a lost denial receipt cannot turn an idle tool error into a confirmed outcome',async t=>{
  const {api,server,signal,input,open,relative}=await fixture(t,true);
  await api.createSession(signal);
  const client=open(),{nativeRunId:id}=await client.start(input);
  const state=server.requestWrite(relative+'result.txt','内容');
  const pending=await client.inspect(id,server.id);
  assert.ok(pending.status==='waiting_for_approval' && pending.approval);
  server.loseApproval=true;
  await assert.rejects(client.respondApproval(id,server.id,pending.approval,'deny',Date.now()+5000,signal));
  Object.assign(state,{status:'error',time:{...state.time,end:Date.now()}});
  Object.assign(server.messages.at(-1)!.info,{finish:'tool-calls',time:{completed:Date.now()}});
  server.active=false;
  const restarted=open();
  assert.equal((await restarted.inspect(id,server.id)).status,'unknown');
  await assert.rejects(restarted.attach(server.id),/opencode_history_changed/);
  assert.deepEqual(server.decisions,['reject']);
});

for (const path of ['other.txt','../other.txt','*.txt','nested/file','edit.txt']) {
  test('unsupported write is rejected and attributed to the Attempt: '+path,async t=>{
    const {api,server,signal,input,open,relative}=await fixture(t,true);
    await api.createSession(signal);
    const client=open(),{nativeRunId:id}=await client.start(input);
    server.requestWrite(path==='other.txt'?path:relative+path,'sensitive');
    if (path==='edit.txt') server.messages.at(-1)!.parts[0]!.tool='edit';
    const failure={nativeRunId:id,nativeSessionId:server.id,status:'failed',diagnostic:'file_boundary'};
    assert.deepEqual(await client.inspect(id,server.id),failure);
    assert.deepEqual(await open().inspect(id,server.id),failure);
    assert.deepEqual(server.decisions,['reject']);
  });
}

test('a lost allow receipt cannot publish bytes',async t=>{
  const {api,server,signal,input,open,relative}=await fixture(t,true);
  await api.createSession(signal);
  const client=open(),{nativeRunId:id}=await client.start(input);
  server.requestWrite(relative+'a.txt','sensitive');
  const observed=await client.inspect(id,server.id);
  assert.ok(observed.status==='waiting_for_approval' && observed.approval);
  const {approval}=observed;
  server.loseApproval=true;
  await assert.rejects(client.respondApproval(id,server.id,approval,'allow',Date.now()+5000,signal));
  const restarted=open();
  await assert.rejects(restarted.respondApproval(id,server.id,approval,'allow',Date.now()+5000,signal));
  assert.equal(server.decisions.filter(d=>d==='once').length,1);
  assert.equal(restarted.approvedFile(input.idempotencyKey,{...approval,sha256:approval.contentSha256}),false);
});

test('native history projects only visible text deltas and deduplicates replay across adapter restart',async t=>{
  const {api,server,signal,input,open}=await fixture(t);
  await api.createSession(signal);
  const client=open(),{nativeRunId:id}=await client.start(input);
  server.finish('你好',5);
  server.active=true;
  await client.inspect(id,server.id);
  await client.inspect(id,server.id);
  const restarted=open();
  server.messages.at(-1)!.parts.at(-1)!.text='你好，世界';
  server.active=false;
  const result=await restarted.inspect(id,server.id);
  assert.equal(result.status,'completed');
  const all=await collect(restarted.followEvents(id,null,signal));
  assert.deepEqual(all,[{run_id:id,seq:0,event:'message.delta',delta:'你好'},
    {run_id:id,seq:1,event:'message.delta',delta:'，世界'}]);
  assert.deepEqual(await collect(restarted.followEvents(id,0,signal)),all.slice(1));
});

test('a rewritten native text prefix marks a gap while retaining the confirmed final reply',async t=>{
  const {api,server,signal,input,open}=await fixture(t);
  await api.createSession(signal);
  const client=open(),{nativeRunId:id}=await client.start(input);
  server.finish('初稿',5);
  server.active=true;
  await client.inspect(id,server.id);
  server.messages.at(-1)!.parts.at(-1)!.text='终稿';
  server.active=false;
  const result=await client.inspect(id,server.id);
  assert.ok(result.status==='completed' && result.output==='终稿');
  await assert.rejects(collect(client.followEvents(id,0,signal)),/event_gap/u);
});

test('an external read denied without an approval request is reported before text can be published',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const client=open(),{nativeRunId}=await client.start(input);
  server.finish('untrusted reply',1,server.model);
  const message=server.messages.at(-1)!;
  message.parts.push({type:'tool',tool:'read',messageID:message.info.id,sessionID:server.id,
    state:{status:'error',input:{filePath:'../workspace-private/key'},error:'private details'}});
  assert.deepEqual(await client.inspect(nativeRunId,server.id),{
    nativeRunId,nativeSessionId:server.id,status:'failed',diagnostic:'file_boundary'});
});

test('definitive HTTP refusal fences the old attempt but permits an explicit new one after credential repair',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const client=open();
  server.rejectPrompt=true;
  await assert.rejects(client.start(input),{diagnostic:'native_authorization'});
  assert.equal(server.prompts.length,0);
  server.rejectPrompt=false;
  const next=open();
  assert.equal(await next.recoverStart(server.id,input.idempotencyKey,signal),undefined);
  await assert.rejects(next.start(input),/unconfirmed/u);
  await next.start({...input,idempotencyKey:randomUUID()});
  assert.equal(server.prompts.length,1);
});

test('OpenCode blocks reflected credentials before saving events and terminal output',async t=>{
  const {api,server,signal,input,open}=await fixture(t);
  await api.createSession(signal);
  const client=open(),{nativeRunId:id}=await client.start(input);
  server.finish('response: provider-marker',5);
  const result=await client.inspect(id,server.id);
  assert.equal(result.status,'failed');
  assert.ok(!JSON.stringify(result).includes('provider-marker'));
  const restarted=open();
  assert.deepEqual(await restarted.inspect(id,server.id),result);
  const stream=restarted.followEvents(id,null,signal);
  await assert.rejects(stream.next(),{code:'event_gap'});
});

test('provider connection checks the bound idle turn, never accepts an abort ACK or a late natural result as cancellation',async t=>{
  const {server,api,open,signal,input,adapterOptions}=await fixture(t);
  await api.createSession(signal);
  const native=open(),authority=externalOpenCode(native);
  const assignment={...adapterOptions.binding,runId:randomUUID(),attemptId:input.idempotencyKey,
    leaseGeneration:1,commandId:randomUUID(),inputSnapshotId:randomUUID(),nativeSessionId:server.id};
  assert.equal(await authority.authorize({...assignment,nativeSessionId:'other'},signal),null);
  server.guarded=false;
  await assert.rejects(authority.authorize(assignment,signal),/opencode_model_guard_required/);
  server.guarded=true;
  assert.ok(await authority.authorize(assignment,signal));
  const {nativeRunId:id}=await native.start(input);
  assert.equal(await authority.requestStop(assignment,id,signal,false),null);
  assert.equal(server.aborts,1);
  server.finish('自然完成',2);
  assert.equal(await authority.requestStop(assignment,id,signal,false),null);
  assert.equal((await native.inspect(id,server.id,signal)).status,'completed');
  server.active=true;
  assert.equal(await authority.requestStop(assignment,id,signal,true),null);
  server.active=false;
  assert.deepEqual(await authority.requestStop(assignment,id,signal,true),{writerExited:true,nativeRunId:id,servedModel:server.model});
  const next=await native.start({...input,idempotencyKey:randomUUID()});
  assert.equal(await authority.requestStop(assignment,id,signal,false),null);
  assert.equal(await authority.requestStop(assignment,next.nativeRunId,signal,false),null);
  assert.equal(server.aborts,1);
  assert.equal(server.active,true);
});

test('provider cancellation needs native evidence, keeps the service running and preserves a resumable transcript',async t=>{
  const {server,api,open,signal,input,adapterOptions}=await fixture(t);
  await api.createSession(signal);
  const native=open(),authority=externalOpenCode(native);
  const assignment={...adapterOptions.binding,runId:randomUUID(),attemptId:input.idempotencyKey,
    leaseGeneration:1,commandId:randomUUID(),inputSnapshotId:randomUUID(),nativeSessionId:server.id};
  const {nativeRunId:id}=await native.start(input);
  server.server.on('request',req=>{
    if (req.url?.endsWith('/abort')) {
      server.finish('partial',2);
      server.messages.at(-1)!.info.error={name:'MessageAbortedError'};
    }
  });
  assert.deepEqual(await authority.requestStop(assignment,id,signal,false),{writerExited:true,nativeRunId:id});
  assert.equal((await native.inspect(id,server.id,signal)).status,'cancelled');
  assert.equal(server.aborts,1);
  assert.equal(await open().hasNativeSession(server.id,signal),true);
  assert.equal(server.creates,1);
});
