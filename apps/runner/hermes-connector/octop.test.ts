import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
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

async function runtime(t:TestContext) {
  const {settings,connect,signal}=await fixture(t);
  const stateDirectory=realpathSync(mkdtempSync(join(tmpdir(),'octop-')));
  const binding={organizationId:randomUUID(),projectId:randomUUID(),principalId:randomUUID(),workspaceId:randomUUID(),
    executionTargetId:randomUUID(),deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),
    budgetPolicyId:randomUUID(),runtimeInstanceId:randomUUID(),harnessReleaseId:randomUUID(),platformEpoch:randomUUID(),instanceGeneration:1};
  const input={text:'第一条指令',nativeSessionId:'octop:'+thread,idempotencyKey:randomUUID()};
  let client:OctopAdapter|undefined;
  function open(generation=1) {
    client?.close();
    return client=new OctopAdapter({service:connect(),binding:{...binding,instanceGeneration:generation},
      thread,stateDirectory,timeoutMs:4000});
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
  assert.equal((await observe(id)).status,'completed');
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
