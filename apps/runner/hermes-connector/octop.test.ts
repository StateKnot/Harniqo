import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OctopAdapter } from '../../../packages/adapters/octop/adapter.ts';
import { expert, openOctopFixture, thread } from './octop.fixture.ts';
import { test, type TestContext } from 'node:test';
import { emptyThread } from '../../../packages/adapters/octop/service.ts';

const message=(role:string,text:string)=>({role,content:[{type:'text',text}]});
async function fixture(t:TestContext) {
  const server=await openOctopFixture();
  t.after(server.close);
  return server;
}

test('owned expert uses a single native thread across two commands and reconnects',async t=>{
  const {settings:s,connect,signal}=await fixture(t);
  assert.equal(await connect().provision(signal),thread);
  s.delayed=true;
  const first=await connect().command(thread,emptyThread,'hello',signal);
  assert.equal(s.delayed,false);
  assert.equal(first.output,'reply-1');
  assert.equal(first.cursor,await connect().checkpoint(thread,signal));
  await assert.rejects(connect().command(thread,emptyThread,'hello',signal),/history_changed/u);
  const next=await connect().command(thread,first.cursor,'继续',signal);
  assert.equal(next.output,'reply-2');
  assert.equal(s.creates,1);
  assert.equal(s.closed,2);
  assert.deepEqual(s.calls,['hello','继续'].map(text=>({type:'user_turn',thread_id:thread,text,
    default_model:'primary/test-model',skills:[],mcp_servers:[],knowledge_base_ids:[],
    conversation_mode:'ask',reasoning_mode:'disabled'})));
});

test('a long Octop thread resumes across projection and archive pages without skipping a turn',async t=>{
  const {settings:s,connect,signal}=await fixture(t);
  for (let n=0;n<100;n++) s.lines.push(message('user','q'+n),message('assistant','a'+n));
  const prior=await connect().checkpoint(thread,signal);
  const first=await connect().command(thread,prior,'继续',signal);
  assert.equal(first.output,'reply-1');
  s.paging='cursor';
  assert.equal(await connect().checkpoint(thread,signal),first.cursor);
  const next=await connect().command(thread,first.cursor,'第二条',signal);
  assert.equal(next.output,'reply-2');
  s.paging='wrong';
  await assert.rejects(connect().command(thread,next.cursor,'不要发送',signal),/invalid_response/u);
  s.paging='offset';
  s.lines[0]=message('user','changed');
  await assert.rejects(connect().command(thread,next.cursor,'不要发送',signal),/history_changed/u);
  assert.equal(s.calls.length,2);
  assert.equal(s.creates,0);
});

test('a reassigned Octop expert cannot receive a command during history readback',async t=>{
  const {settings:s,connect,signal}=await fixture(t);
  s.afterHistory=()=>{s.shared=true;};
  await assert.rejects(connect().command(thread,emptyThread,'不要发送',signal),/authorization_failed/u);
  assert.equal(s.calls.length,0);
});

test('readiness revalidates access without resending credentials on every poll',async t=>{
  const {settings,connect,signal}=await fixture(t);
  const service=connect();
  await service.healthy(signal);
  await service.healthy(signal);
  assert.equal(settings.logins,1);
  settings.revoked=true;
  await assert.rejects(service.command(thread,emptyThread,'login',signal),/authorization_failed/u);
  settings.revoked=false;
  await service.healthy(signal);
  assert.equal(settings.logins,2);
  assert.equal(settings.calls.length,0);
});

test('changed user, expert, model, tool scope, pending approval or active thread cannot receive commands',async t=>{
  const {settings:s,connect,signal}=await fixture(t);
  await assert.rejects(connect('bad').provision(signal),/octop_authorization_failed/u);
  for (const change of [{wrongUser:true},{owned:false},{shared:true},{model:'changed'},{tools:true},{active:true},{paused:true}]) {
    const old={...s};
    Object.assign(s,change);
    const reason=change.model?/model_mismatch/u:change.tools?/unsupported_tool/u:
      change.active || change.paused?/thread_not_idle/u:/authorization_failed/u;
    await assert.rejects(connect().command(thread,emptyThread,'hello',signal),reason);
    Object.assign(s,old);
  }
  assert.equal(s.calls.length,0);
  assert.equal(s.creates,0);
});

for (const field of ['err','unbound','omit','broken','changed','served'] as const) {
  test('no reply or automatic resend when the native transcript is unsafe: '+field,async t=>{
    const {settings:s,connect,signal}=await fixture(t);
    if (field==='served') s.served='other';
    else s[field]=true;
    await assert.rejects(connect().command(thread,emptyThread,'hello',signal),(error:Error)=>{
      assert.doesNotMatch(error.message,/secret-body|token=|private/u);
      assert.match(error.message,field==='served'?/model_mismatch/u:/unconfirmed/u);
      return true;
    });
    assert.equal(s.calls.length,1);
    assert.equal(s.closed,1);
    assert.equal(s.creates,0);
  });
}

async function runtime(t:TestContext,files=false,marker='fixture-credential') {
  const stateDirectory=realpathSync(mkdtempSync(join(tmpdir(),'octop-')));
  const server=await openOctopFixture(files?stateDirectory:undefined);
  t.after(server.close);
  const {settings,connect,signal}=server;
  const binding={organizationId:randomUUID(),projectId:randomUUID(),principalId:randomUUID(),workspaceId:randomUUID(),
    executionTargetId:randomUUID(),deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),
    budgetPolicyId:randomUUID(),runtimeInstanceId:randomUUID(),harnessReleaseId:randomUUID(),platformEpoch:randomUUID(),instanceGeneration:1};
  const input={text:'第一条指令',nativeSessionId:'octop:'+thread,idempotencyKey:randomUUID()};
  if (files) {
    const root='harniqo-run-'+input.idempotencyKey;
    input.text+=' /'+root+'/outputs/result.txt';
    mkdirSync(join(stateDirectory,root,'outputs'),{recursive:true,mode:0o700});
  }
  let client:OctopAdapter|undefined;
  function open(generation=1) {
    client?.close();
    return client=new OctopAdapter({sensitive:text=>text.includes(marker),service:connect(),binding:{...binding,instanceGeneration:generation},
      thread,stateDirectory,timeoutMs:4000,...(files?{workspaceDirectory:stateDirectory}:{})});
  }
  async function observe(id:string) {
    for (;;) {
      signal.throwIfAborted();
      const result=await client!.inspect(id,input.nativeSessionId,signal);
      if (result.status!=='running') return result;
      await delay(5);
    }
  }
  t.after(()=>{client?.close();rmSync(stateDirectory,{recursive:true,force:true});});
  return {settings,input,signal,open,observe};
}

test('the bound Attempt and verified result survive restart and gate the next writer',async t=>{
  const {settings:s,input,signal,open,observe}=await runtime(t);
  const first=open(),session=input.nativeSessionId;
  await first.attach(session);
  const {nativeRunId:id}=await first.start(input);
  const result=await observe(id);
  assert.equal(result.status,'completed');
  assert.equal(result.output,'reply-1');
  const next=open();
  assert.equal(await next.recoverStart(session,input.idempotencyKey,signal),id);
  assert.deepEqual(await next.start(input),{nativeRunId:id,replayed:true});
  await assert.rejects(next.start({...input,text:'不同指令'}),/conflict/u);
  assert.deepEqual(await observe(id),result);
  assert.equal(await next.readReply(result),'reply-1');
  assert.equal(await next.readReply({...result,output:'replacement'}),undefined);
  await assert.rejects(next.start({...input,idempotencyKey:randomUUID()}),/not_stopped/u);
  assert.equal(next.writerExited(id,session),expert.model);
  await next.attach(session);
  const second=await next.start({...input,idempotencyKey:randomUUID(),text:'继续'});
  assert.equal((await observe(second.nativeRunId)).status,'completed');
  assert.equal(s.calls.length,2);
  assert.throws(()=>open(2),/binding_mismatch/u);
});

test('restart between WS completion and REST history recovers only the matching reply',async t=>{
  const {settings:s,input,open,observe}=await runtime(t);
  s.unreadable=true;
  const {nativeRunId:id}=await open().start(input);
  await assert.rejects(observe(id),/request_failed/u);
  open();
  s.unreadable=false;
  const saved=s.lines[0]!;
  s.lines[0]=message('user','another');
  await assert.rejects(observe(id),/reply_unconfirmed/u);
  s.lines[0]=saved;
  const result=await observe(id);
  assert.equal(result.status,'completed');
  assert.deepEqual(result.tokens,{input:10,output:2,total:12});
  assert.equal(s.calls.length,1);
});

test('reopening after a completion receipt checks the model again after history loads',async t=>{
  const {settings:s,input,open,observe}=await runtime(t);
  s.unreadable=true;
  const {nativeRunId:id}=await open().start(input);
  await assert.rejects(observe(id),/request_failed/u);
  open();
  s.unreadable=false;
  s.afterHistory=()=>{s.model='other';};
  const result=await observe(id);
  assert.equal(result.status,'failed');
  assert.equal(result.diagnostic,'model_mismatch');
  assert.equal(s.calls.length,1);
});

test('a lost socket cannot convert history into proof of model or resend an unknown turn',async t=>{
  const {settings:s,input,signal,open,observe}=await runtime(t);
  s.broken=true;
  const {nativeRunId:id}=await open().start(input);
  s.lines.push(message('user',input.text),message('assistant','unproven'));
  const next=open();
  assert.equal((await observe(id)).status,'unknown');
  assert.equal(await next.abort(id,input.nativeSessionId,signal),false);
  assert.equal((await observe(id)).status,'stopping');
  next.writerExited(id,input.nativeSessionId);
  assert.equal((await observe(id)).status,'cancelled');
  assert.equal(await next.hasNativeSession(input.nativeSessionId,signal),false);
  assert.equal(s.cancels,0);
  assert.equal(s.calls.length,1);
});

test('cancel only targets the live socket and requires independent writer exit',async t=>{
  const {settings:s,input,signal,open,observe}=await runtime(t);
  s.hold=true;
  const client=open(),session=input.nativeSessionId;
  const {nativeRunId:id}=await client.start(input);
  await assert.rejects(client.abort(id,session+'other',signal),/session_mismatch/u);
  assert.equal(await client.abort(id,session,signal),true);
  assert.equal(await client.abort(id,session,signal),false);
  assert.equal((await observe(id)).status,'stopping');
  client.writerExited(id,session);
  assert.equal((await observe(id)).status,'cancelled');
  const next=await client.start({...input,idempotencyKey:randomUUID()});
  assert.equal(await client.abort(id,session,signal),false);
  assert.equal((await client.inspect(next.nativeRunId,session)).status,'running');
  assert.equal(s.cancels,1);
});

test('an actual model change is a durable failure without response content',async t=>{
  const {settings:s,input,open,observe}=await runtime(t);
  s.served='other';
  const {nativeRunId}=await open().start(input);
  const result=await observe(nativeRunId);
  assert.deepEqual(result,{nativeRunId,nativeSessionId:input.nativeSessionId,status:'failed',diagnostic:'model_mismatch'});
  open();
  assert.deepEqual(await observe(nativeRunId),result);
});

for (const decision of ['allow','deny'] as const) test('Octop recovers a paused write and resumes once: '+decision,async t=>{
  const {settings:s,open,input,observe}=await runtime(t,true);
  const session=input.nativeSessionId;
  const {nativeRunId:id}=await open().start(input);
  const waiting=await observe(id);
  assert.equal(waiting.status,'waiting_for_approval');
  assert.ok(waiting.approval);
  assert.equal(s.calls[0]?.conversation_mode,'craft');
  assert.deepEqual(s.calls[0]?.hitl_policy,{mode:'ask',tools:[]});
  const client=open(),prompt=waiting.approval;
  assert.deepEqual(await observe(id),waiting);
  const send=()=>client.respondApproval(id,session,prompt,decision,Date.now()+5000);
  await assert.rejects(client.respondApproval(id,session,{...prompt,filename:'changed.txt'},decision,Date.now()+5000));
  await assert.rejects(client.respondApproval(id,session,prompt,decision,Date.now()-1));
  assert.equal(s.decisions.length,0);
  assert.deepEqual(await send(),{resolved:true});
  await assert.rejects(send());
  const result=await observe(id);
  assert.equal(result.status,'completed');
  assert.equal(result.output,'reply-1');
  assert.deepEqual(result.tokens,{input:30,output:6,total:36});
  const file={...prompt,sha256:prompt.contentSha256};
  assert.equal(client.approvedFile(input.idempotencyKey,file),false);
  client.writerExited(id,session);
  const restarted=open();
  assert.equal(restarted.approvedFile(input.idempotencyKey,file),decision==='allow');
  assert.equal(restarted.approvedFile(input.idempotencyKey,{...file,sha256:'0'.repeat(64)}),false);
  assert.equal(await restarted.hasNativeSession(session,AbortSignal.timeout(1000)),true);
  assert.deepEqual(s.decisions,[decision==='allow'?'approve':'reject']);
});

for (const mode of ['changed','outside','lost','disabled']) test('Octop fences a write on '+mode,async t=>{
  const {settings:s,open,input,observe}=await runtime(t,true);
  const client=open(),session=input.nativeSessionId;
  s.unsafe=mode==='outside';
  s.loseReceipt=mode==='lost';
  s.approval=mode!=='disabled';
  const {nativeRunId:id}=await client.start(input);
  const first=await observe(id);
  if (s.unsafe || !s.approval) {
    assert.equal(first.status,'failed');
    assert.equal(first.diagnostic,'file_boundary');
    assert.equal(s.decisions.length,0);
    return;
  }
  assert.equal(first.status,'waiting_for_approval');
  const prompt=first.approval;
  assert.ok(prompt);
  if (mode==='changed') s.args.content+='!';
  await assert.rejects(client.respondApproval(id,session,prompt,'allow',Date.now()+4000));
  const next=open();
  assert.equal((await observe(id)).status,mode==='lost'?'unknown':'failed');
  await assert.rejects(next.respondApproval(id,session,prompt,'allow',Date.now()+4000));
  next.writerExited(id,session);
  assert.equal(next.approvedFile(input.idempotencyKey,{...prompt,sha256:prompt.contentSha256}),false);
  assert.equal(s.decisions.length,mode==='lost'?1:0);
});

test('Octop can recheck a write followed by a reasoning-only history projection',async t=>{
  const {settings:s,input,open,observe}=await runtime(t,true);
  const {nativeRunId:id}=await open().start(input);
  const waiting=await observe(id);
  assert.equal(waiting.status,'waiting_for_approval');
  assert.ok(waiting.approval);
  const projection={role:'assistant',content:[{type:'thinking',thinking:'fixture'}]};
  s.lines.push(projection);
  const client=open();
  assert.deepEqual(await observe(id),waiting);
  s.lines.push(message('assistant','unexpected reply'));
  await assert.rejects(client.respondApproval(id,input.nativeSessionId,waiting.approval,'allow',Date.now()+4000),
    /octop_reply_unconfirmed/u);
  assert.deepEqual(s.decisions,[]);
  s.lines.pop();
  await client.respondApproval(id,input.nativeSessionId,waiting.approval,'allow',Date.now()+4000);
  const completed=await observe(id);
  assert.equal(completed.status,'completed');
  assert.equal(completed.output,'reply-1');
  assert.deepEqual(s.decisions,['approve']);
  client.writerExited(id,input.nativeSessionId);
  projection.content[0]!.thinking='changed';
  assert.equal(await client.hasNativeSession(input.nativeSessionId,AbortSignal.timeout(2000)),false);
});

test('Octop refuses to submit an approval if ownership changes during pending history lookup',async t=>{
  const {settings:s,input,open,observe}=await runtime(t,true);
  const {nativeRunId:id}=await open().start(input);
  const waiting=await observe(id);
  assert.equal(waiting.status,'waiting_for_approval');
  assert.ok(waiting.approval);
  const client=open();
  s.afterHistory=()=>{s.wrongUser=true;};
  await assert.rejects(client.respondApproval(id,input.nativeSessionId,waiting.approval,'allow',Date.now()+4000),/authorization_failed/u);
  assert.deepEqual(s.decisions,[]);
  assert.equal(s.calls.length,1);
});

for (const change of ['missing','different','extra'] as const) test('Octop blocks '+change+' write history before approval',async t=>{
  const {settings:s,input,open,observe}=await runtime(t,true);
  const {nativeRunId:id}=await open().start(input);
  const waiting=await observe(id);
  assert.equal(waiting.status,'waiting_for_approval');
  assert.ok(waiting.approval);
  // The pending card still matches. Only the tool history changes while the connector reopens.
  if (change==='missing') s.lines.pop();
  if (change==='different') s.lines[1]={role:'assistant',content:[
    {type:'tool_use',name:'write_file',id:'call',input:{...s.args,content:'other'}}]};
  if (change==='extra') s.lines.push(s.lines[1]!);
  const client=open();
  await assert.rejects(client.respondApproval(id,input.nativeSessionId,waiting.approval,'allow',Date.now()+4000),
    /octop_write_refused/u);
  assert.deepEqual(s.decisions,[]);
  const result=await observe(id);
  assert.equal(result.status,'failed');
  assert.equal(result.diagnostic,'file_boundary');
  assert.equal(s.calls.length,1);
});

test('Octop refuses publication if the final native history changed the approved write',async t=>{
  const {settings:s,open,input,observe}=await runtime(t,true);
  s.alterHistory=true;
  const client=open();
  const {nativeRunId:id}=await client.start(input);
  const waiting=await observe(id);
  assert.equal(waiting.status,'waiting_for_approval');
  assert.ok(waiting.approval);
  await client.respondApproval(id,input.nativeSessionId,waiting.approval,'allow',Date.now()+4000);
  const failed=await observe(id);
  assert.equal(failed.status,'failed');
  assert.equal(failed.diagnostic,'file_boundary');
  client.writerExited(id,input.nativeSessionId);
  assert.equal(client.approvedFile(input.idempotencyKey,{...waiting.approval,sha256:waiting.approval.contentSha256}),false);
});

test('Octop never issues an empty dashboard turn after stripping',async t=>{
  const {settings,connect,signal}=await fixture(t);
  await assert.rejects(connect().command(thread,emptyThread,'\u0085\u001f',signal),/invalid_response/u);
  assert.equal(settings.calls.length,0);
});

for (const [name,outer,model] of [
  ['pasted line breaks',' \r\n',expert.model],
  ['conflicting model on a trimmed snapshot','\n','another-model'],
  ['dashboard whitespace','\u0085\u001f',expert.model],
] as const) test('Octop binds dashboard snapshots with '+name,async t=>{
  const {settings,open,input,observe}=await runtime(t);
  const prompt='第一行\n  第二行';
  input.text=outer+prompt+outer;
  settings.snapshot={prompt,model};
  settings.usage='missing';
  settings.omit=model===expert.model;
  const {nativeRunId}=await open().start(input);
  const result=await observe(nativeRunId);
  if (model===expert.model) {
    assert.equal(result.status,'completed');
    assert.equal(result.output,'reply-1');
  } else {
    assert.equal(result.status,'failed');
    assert.equal(result.diagnostic,'model_mismatch');
    assert.ok(!('output' in result));
  }
  const recovered=open();
  assert.deepEqual(await observe(nativeRunId),result);
  assert.equal(settings.calls[0]!.text,prompt);
  await assert.rejects(recovered.start({...input,text:prompt}),/attempt_conflict/u);
  assert.equal(settings.calls.length,1);
});

test('Octop accepts matching assistant metadata on a native state update',async t=>{
  const {settings,open,input,observe}=await runtime(t);
  settings.omit=true;
  settings.evidence='delta';
  const {nativeRunId}=await open().start(input);
  const result=await observe(nativeRunId);
  assert.equal(result.status,'completed');
  assert.deepEqual(result.tokens,{input:10,output:2,total:12});
});

for (const evidence of ['mixed','shared','wrongUser','prior','tool','stale']) test('Octop rejects unbound turn evidence: '+evidence,async t=>{
  const {settings,open,input,observe}=await runtime(t);
  settings.evidence=evidence;
  settings.omit=['prior','tool','stale'].includes(evidence);
  const {nativeRunId}=await open().start(input);
  const result=await observe(nativeRunId);
  if (settings.omit) assert.equal(result.status,'unknown');
  else {
    assert.equal(result.status,'failed');
    assert.equal(result.diagnostic,evidence==='mixed'?'model_mismatch':'native_authorization');
  }
  assert.ok(!('output' in result));
  assert.equal(result.tokens,undefined);
  open();
  assert.deepEqual(await observe(nativeRunId),result);
  assert.equal(settings.calls.length,1);
});

for (const mode of ['missing','conflict','unmatched','alias','sources']) test('Octop keeps usage unknown on '+mode+' receipts',async t=>{
  const {settings,open,input,observe}=await runtime(t);
  settings.usage=mode;
  settings.unreadable=true;
  const {nativeRunId}=await open().start(input);
  await assert.rejects(observe(nativeRunId),/request_failed/u);
  open();
  settings.unreadable=false;
  const result=await observe(nativeRunId);
  assert.equal(result.status,'completed');
  assert.equal(result.tokens,undefined);
});

test('Octop does not cache a reflected model key as a completed reply',async t=>{
  const {open,input,observe}=await runtime(t,false,'reply-1');
  const client=open();
  await client.attach(input.nativeSessionId);
  const {nativeRunId:id}=await client.start(input);
  const result=await observe(id);
  assert.equal(result.status,'failed');
  assert.ok(!JSON.stringify(result).includes('reply-1'));
  open();
  assert.deepEqual(await observe(id),result);
});
