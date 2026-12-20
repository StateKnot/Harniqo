import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OpenClawAdapter } from '../../../packages/adapters/openclaw/adapter.ts';
import { readNativeEventPage } from './events.ts';

import { Transcript, token, model, session } from './openclaw.fixture.ts';

const input=()=>({nativeSessionId:session,text:'测试任务 '+randomUUID(),idempotencyKey:randomUUID()});

function fixture(t:TestContext) {
  const stateDirectory=realpathSync(mkdtempSync(join(tmpdir(),'harniqo-openclaw-')));
  const binding={organizationId:randomUUID(),projectId:randomUUID(),principalId:randomUUID(),workspaceId:randomUUID(),
    deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),executionTargetId:randomUUID(),
    runtimeInstanceId:randomUUID(),harnessReleaseId:randomUUID(),platformEpoch:randomUUID(),instanceGeneration:1};
  const gateway=new Transcript();
  const options={stateDirectory,binding,model,origin:'http://127.0.0.1:10016',token,timeoutMs:90000,socket:gateway.create};
  const instances:OpenClawAdapter[]=[];
  const open=()=>{
    const adapter=new OpenClawAdapter(options);
    instances.push(adapter);
    return adapter;
  };
  t.after(()=>{ for (const adapter of instances) adapter.close(); rmSync(stateDirectory,{recursive:true,force:true}); });
  return {open,options,gateway};
}

test('OpenClaw keeps one device and session across turns, scopes deltas and verifies the terminal transcript',async t=>{
  const {open,gateway:g,options}=fixture(t);
  const client=open();
  await client.attach(session);
  const first=input();
  const started=await client.start(first);
  assert.deepEqual(started,{nativeRunId:g.runId,replayed:false});
  assert.equal((await client.start(first)).replayed,true);
  await assert.rejects(client.start({...first,text:'changed'}));
  await assert.rejects(client.attach('agent:main:harniqo-'+randomUUID()));
  g.chat('delta',3,{sessionKey:'other',deltaText:'foreign'});
  g.chat('final',8,{runId:'another'});
  g.chat('final',9,{agentId:'other'});
  g.chat('final',10,{state:['final']});
  g.chat('delta',1,{deltaText:'答'});
  g.chat('delta',1,{deltaText:'duplicate'});
  g.chat('delta',2,{replace:true,deltaText:'答案'});
  g.chat('final',4);
  assert.equal((await client.inspect(g.runId,session)).status,'running');
  g.messages.push({role:'assistant',provider:'harniqo',model,content:[],usage:{totalTokens:17}},
    {role:'assistant',provider:'harniqo',model,content:[{type:'thinking',thinking:'private'},{type:'text',text:'答案'}],usage:{totalTokens:23}});
  g.active=false;
  client.close();
  assert.throws(()=>new OpenClawAdapter({...options,binding:{...options.binding,organizationId:randomUUID()}}),/binding_mismatch/u);
  const restarted=open();
  const observed=await restarted.inspect(g.runId,session);
  assert.ok(observed.status==='completed');
  assert.deepEqual(observed.tokens,{total:40});
  assert.equal(await restarted.readReply(observed),'答案');
  const page=await readNativeEventPage(restarted,g.runId,null,AbortSignal.timeout(1000));
  assert.equal(page.state,'closed');
  assert.deepEqual(page.events.map(e=>e.text),['答','案']);
  assert.deepEqual((await readNativeEventPage(restarted,g.runId,0,AbortSignal.timeout(1000))).events.map(e=>e.text),['案']);
  assert.equal(await restarted.hasNativeSession(session,AbortSignal.timeout(1000)),true);
  await restarted.attach(session);
  await restarted.start(input());
  g.messages.push({role:'assistant',model,provider:'harniqo',content:[]},
    {role:'assistant',model,provider:'harniqo',content:'第二轮',usage:{totalTokens:7}});
  g.active=false;
  g.chat('final',5);
  const next=await restarted.inspect(g.runId,session);
  assert.ok(next.status==='completed' && next.output==='第二轮' && !next.tokens);
  assert.equal(restarted.writerExited(g.runId,session),model);
  assert.equal(g.calls.filter(call=>call==='chat.send').length,2);
  assert.equal(g.calls.filter(call=>call==='sessions.create').length,1);
});

test('OpenClaw rejects extra privileges, unavailable scopes and protocol drift before creating a Session',async t=>{
  for (const changes of [{scopes:['operator.read','operator.write','operator.admin']},{scopes:['operator.read']},{version:'other'}]) {
    const {open,gateway}=fixture(t);
    Object.assign(gateway,changes);
    await assert.rejects(open().attach(session),/scope_mismatch/u);
    assert.deepEqual(gateway.calls,['connect']);
  }
});

test('lost or conflicting native start receipt stays uncertain after restart and never resends',async t=>{
  for (const changes of [{lose:true},{mismatch:true}]) {
    const {open,gateway:g}=fixture(t);
    Object.assign(g,changes);
    const client=open(), command=input();
    await client.attach(session);
    await assert.rejects(client.start(command));
    client.close();
    await assert.rejects(open().start(command),/unconfirmed/u);
    assert.equal(g.calls.filter(call=>call==='chat.send').length,1);
  }
});

test('idle after disconnection cannot prove completion, and abort is Run-specific',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  await client.attach(session);
  await client.start(input());
  g.close();
  g.active=false;
  assert.equal((await client.inspect(g.runId,session)).status,'unknown');
  assert.equal((await client.inspect(g.runId,session)).status,'unknown');
  await assert.rejects(client.abort(randomUUID(),session,AbortSignal.timeout(500)));
  assert.equal(await client.abort(g.runId,session,AbortSignal.timeout(500)),true);
  assert.equal((await client.inspect(g.runId,session)).status,'cancelled');
  assert.equal(g.calls.filter(call=>call==='chat.abort').length,1);
  g.sessionId=randomUUID();
  await assert.rejects(client.hasNativeSession(session,AbortSignal.timeout(500)),/history_mismatch/u);
});

test('OpenClaw does not attribute another prompt or a fallback model to this turn',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  const first=input();
  await client.attach(session);
  await client.start(first);
  g.active=false;
  g.chat('final',2);
  g.messages.push({role:'assistant',provider:'harniqo',model:'fallback',content:'foreign'});
  await assert.rejects(client.inspect(g.runId,session),/model_or_answer_mismatch/u);
  g.messages[0]={role:'user',content:'different'};
  g.messages[1]={role:'assistant',provider:'harniqo',model,content:'foreign'};
  await assert.rejects(client.inspect(g.runId,session),/turn_mismatch/u);
  assert.equal(client.writerExited(g.runId,session),undefined);
});
