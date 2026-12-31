import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { OpenClawAdapter } from '../../../packages/adapters/openclaw/adapter.ts';
import { readNativeEventPage } from './events.ts';

import { Transcript, token, model, session } from './openclaw.fixture.ts';

const input=()=>({nativeSessionId:session,text:'测试任务 '+randomUUID(),idempotencyKey:randomUUID()});

function fixture(t:TestContext,approval=false) {
  const stateDirectory=realpathSync(mkdtempSync(join(tmpdir(),'harniqo-openclaw-')));
  const binding={organizationId:randomUUID(),projectId:randomUUID(),principalId:randomUUID(),workspaceId:randomUUID(),
    deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),executionTargetId:randomUUID(),
    runtimeInstanceId:randomUUID(),harnessReleaseId:randomUUID(),platformEpoch:randomUUID(),instanceGeneration:1};
  const gateway=new Transcript();
  if (approval) { gateway.approveOutputs=true; gateway.scopes.push('operator.approvals'); }
  const options={sensitive:(text:string)=>text.includes('provider-marker'),stateDirectory,binding,model,...(approval?{outputApproval:true as const}:{}),origin:'http://127.0.0.1:10016',token,timeoutMs:90000,socket:gateway.create};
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
  g.pageSize=1;
  g.offsets.length=0;
  const observed=await restarted.inspect(g.runId,session);
  assert.deepEqual(g.offsets,[0,1,2]);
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
  g.offsets.length=0;
  const next=await restarted.inspect(g.runId,session);
  assert.deepEqual(g.offsets,[0,1,2]);
  assert.ok(next.status==='completed' && next.output==='第二轮' && !next.tokens);
  assert.equal(restarted.writerExited(g.runId,session),model);
  assert.equal(g.calls.filter(call=>call==='chat.send').length,2);
  assert.equal(g.calls.filter(call=>call==='sessions.create').length,1);
});

test('OpenClaw keeps input and output only for complete additive usage on every assistant step',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  await client.attach(session);
  const step={input:23,output:4,totalTokens:27,cacheRead:0,cacheWrite:0};
  for (const [earlier,expected] of [
    [step,{input:39,output:11,total:50}],
    [{...step,input:12,cacheRead:11},{input:39,output:11,total:50}],
    [{...step,input:24,cacheRead:-1},{total:50}],
    [{...step,input:12,cacheRead:10,cacheWrite:1},{total:50}],
    [{...step,input:12,cacheRead:'11'},{total:50}],
    [{...step,input:12,cacheRead:11,cacheWrite:undefined},{total:50}],
    [{totalTokens:27},{total:50}],
    [{...step,input:22},{total:50}],
    [{...step,input:23.5,output:3.5},{total:50}],
    [{...step,cacheRead:3},{total:50}],
    [{...step,cacheWrite:1},{total:50}],
    [{...step,output:0,input:27},{total:50}],
    [{...step,totalTokens:0},undefined],
  ] as const) {
    await client.start(input());
    g.messages.push({role:'assistant',provider:'harniqo',model,content:[],stopReason:'toolUse',usage:earlier});
    g.finish('done');
    g.messages.at(-1)!.usage={...step,input:16,output:7,totalTokens:23};
    g.chat('final',1);
    const result=await client.inspect(g.runId,session);
    assert.equal(result.status,'completed');
    assert.deepEqual(result.tokens,expected);
  }
});

test('resume requires the last recorded turn even when Gateway reuses the same physical session',async t=>{
  const {open,gateway:g}=fixture(t);
  const first=open(), command=input();
  await first.attach(session);
  for (const answer of ['第一轮','第二轮']) {
    await first.start({...input(),text:command.text});
    g.finish(answer);
    g.chat('final',1);
    assert.equal((await first.inspect(g.runId,session)).status,'completed');
  }
  first.close();
  const client=open();
  const current=g.messages.slice();
  const signal=AbortSignal.timeout(3000);
  assert.equal(await client.hasNativeSession(session,signal),true);
  for (const history of [
    [], current.slice(0,2), current.slice(0,3), current.slice(2),
    [current[0]!,...current.slice(2)],
    [current[0]!,{...current[1],content:'第一轮被替换'},...current.slice(2)],
    [{...current[0],__openclaw:{runId:randomUUID()}},...current.slice(1)],
    [...current.slice(0,3),{...current[3],content:'已被替换'}],
    [...current,{role:'user',content:'另一条指令'}],
  ]) {
    g.messages=history;
    assert.equal(await client.hasNativeSession(session,signal),false);
    await assert.rejects(client.attach(session),/gateway_continuation_missing/u);
  }
  g.messages=current;
  g.pageSize=1;
  g.offsets.length=0;
  assert.equal(await client.hasNativeSession(session,signal),true);
  assert.deepEqual(g.offsets,[0,1,2,3]);
  g.repeatOffset=true;
  await assert.rejects(client.start(input()),/gateway_history_mismatch/u);
  g.repeatOffset=false;
  await client.attach(session);
  // An older snapshot can reappear between admission and chat.send.
  g.messages=current.slice(0,2);
  const follow=input();
  await assert.rejects(client.start(follow),/gateway_continuation_missing/u);
  assert.equal(g.calls.filter(m=>m==='chat.send').length,2);
  g.messages=current;
  await client.start(follow);
  assert.equal(g.calls.filter(m=>m==='chat.send').length,3);
  assert.equal(g.calls.filter(m=>m==='sessions.create').length,1);
});

test('resume validates intermediate model identity and terminal state even when the final text is unchanged',async t=>{
  const {open,gateway:g}=fixture(t);
  const first=open();
  await first.attach(session);
  await first.start(input());
  const step={role:'assistant',provider:'harniqo',model,content:[],stopReason:'toolUse',usage:{totalTokens:2}};
  g.messages.push(step);
  g.finish('已完成');
  g.chat('final',1);
  assert.equal((await first.inspect(g.runId,session)).status,'completed');
  first.close();
  const restored=open(), signal=AbortSignal.timeout(3000);
  g.pageSize=1;
  const answer=g.messages.at(-1)!;
  const next=input();
  for (const change of [{model:'unexpected'},{provider:'foreign'}]) {
    Object.assign(step,change);
    assert.equal(await restored.hasNativeSession(session,signal),false);
    await assert.rejects(restored.start(next),/gateway_continuation_missing/);
    Object.assign(step,{model,provider:'harniqo'});
  }
  for (const reason of ['aborted','error','toolUse']) {
    answer.stopReason=reason;
    await assert.rejects(restored.start(next),/gateway_continuation_missing/);
  }
  assert.equal(g.calls.filter(name=>name==='chat.send').length,1);
  answer.stopReason='stop';
  assert.equal(await restored.hasNativeSession(session,signal),true);
  await restored.start(next);
  assert.equal(g.calls.filter(name=>name==='chat.send').length,2);
});

test('OpenClaw rejects a reused device ledger before connecting as another principal or workspace',async t=>{
  const {open,gateway:g,options}=fixture(t);
  const first=open();
  await first.attach(session);
  const device=first.deviceId;
  first.close();
  for (const field of ['organizationId','projectId','principalId','workspaceId','runtimeInstanceId','platformEpoch'] as const) {
    const binding={...options.binding,[field]:randomUUID()};
    assert.throws(()=>new OpenClawAdapter({...options,binding}),/gateway_binding_mismatch/u);
  }
  assert.deepEqual(g.calls,['connect','sessions.create','chat.history']);
  const original=open();
  assert.equal(original.deviceId,device);
  await original.attach(session);
  assert.equal(g.calls.filter(c=>c==='sessions.create').length,1);
});

test('OpenClaw ignores events from a different physical session even with the same key and Run',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  await client.attach(session);
  await client.start(input());
  const foreign={sessionId:randomUUID()};
  g.tool('start',1,100,{toolCallId:'other'},foreign);
  g.chat('delta',1,{...foreign,deltaText:'other'});
  g.chat('error',2,foreign);
  g.chat('delta',1,{sessionId:g.sessionId,deltaText:'本轮'});
  g.finish('本轮',11);
  g.chat('final',2,{sessionId:g.sessionId});
  assert.equal((await client.inspect(g.runId,session)).status,'completed');
  client.close();
  const page=await readNativeEventPage(open(),g.runId,null,AbortSignal.timeout(1000));
  assert.deepEqual(page.events.map(e=>e.text),['本轮']);
});

test('OpenClaw never commits a previous untagged reply or usage when the live final outruns history',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open(),command=input();
  await client.attach(session);
  await client.start(command);
  g.finish('旧回复',17);
  g.chat('final',1);
  assert.equal((await client.inspect(g.runId,session)).status,'completed');
  await client.attach(session);
  await client.start({...input(),text:command.text});
  g.finish('新回复',23);
  g.chat('final',1);
  const current=g.messages.splice(-2);
  delete g.messages[0]!.__openclaw;
  assert.equal((await client.inspect(g.runId,session)).status,'unknown');
  client.close();
  const next=open();
  g.messages[0]!.__openclaw={id:randomUUID()};
  assert.equal((await next.inspect(g.runId,session)).status,'unknown');
  current[0]!.__openclaw={id:g.inputs[0]!.consumedByEventId};
  g.messages.push(...current);
  const result=await next.inspect(g.runId,session);
  assert.ok(result.status==='completed');
  assert.equal(result.output,'新回复');
  assert.deepEqual(result.tokens,{total:23});
  assert.equal(g.calls.filter(c=>c==='chat.send').length,2);
});

test('OpenClaw does not publish a live final against a contradictory input receipt',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  await client.attach(session);
  await client.start(input());
  g.finish('已核对');
  g.chat('final',1);
  const receipt=g.inputs[0]!;
  for (const invalid of [[{...receipt,runId:'other'}],[receipt,receipt],[{...receipt,sessionId:randomUUID()}],
    [{...receipt,cancelled:true}],[{...receipt,state:'pending'}]]) {
    g.inputs=invalid;
    assert.equal((await client.inspect(g.runId,session)).status,'unknown');
  }
  // The user turn key remains sufficient when the optional receipt is absent.
  g.inputs=[];
  assert.equal((await client.inspect(g.runId,session)).status,'completed');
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
  for (const changes of [{lose:true},{mismatch:true},{startReceipt:{sessionId:randomUUID()}},
    {startReceipt:{sessionKey:'agent:main:harniqo-'+randomUUID()}}]) {
    const {open,gateway:g}=fixture(t);
    Object.assign(g,changes);
    const client=open(), command=input();
    await client.attach(session);
    await assert.rejects(client.start(command));
    client.close();
    const restarted=open();
    await assert.rejects(restarted.start(command),/unconfirmed/u);
    if (!g.lose) assert.equal(await restarted.recoverStart(session,command.idempotencyKey,AbortSignal.timeout(1000)),undefined);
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

test('tool boundaries and chat deltas share durable replay order without arguments, results or foreign events',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  await client.attach(session);
  await client.start(input());
  g.tool('start',1,100,{}, {sessionKey:'other'});
  g.tool('start',2,110,{}, {runId:'other'});
  g.tool('start',3,120,{}, {agentId:'other'});
  g.tool('result',4,130,{isError:false});
  g.tool('start',5,200,{args:{path:'private'}});
  g.chat('delta',1,{deltaText:'开始'});
  g.tool('start',6,210);
  g.tool('result',4,220,{isError:false});
  g.tool('result',7,230,{name:'write',isError:false});
  g.tool('result',8,250,{isError:true,result:'private'});
  g.tool('result',9,260,{isError:false});
  g.chat('final',2);
  g.tool('start',10,280,{toolCallId:'late'});
  client.close();
  const next=open();
  const page=await readNativeEventPage(next,g.runId,null,AbortSignal.timeout(1000));
  assert.equal(page.state,'closed');
  assert.deepEqual(page.events.map(e=>e.record?.event),['tool.started','message.delta','tool.completed']);
  assert.deepEqual(page.events[2]?.tool,{id:'call_read',outcome:'failed',elapsedMs:50});
  assert.ok(!JSON.stringify(page).includes('private'));
  assert.deepEqual((await readNativeEventPage(next,g.runId,0,AbortSignal.timeout(1000))).events,page.events.slice(1));
});

test('approval is bound to exact attempt, content, one-shot decision and original scoped device',async t=>{
  const {open,gateway:g,options}=fixture(t,true);
  const client=open(), request=input();
  await client.attach(session);
  await client.start(request);
  g.requireOutput('provider-marker.txt');
  const item=g.requireOutput();
  const foreign=g.requireOutput('other.txt');
  foreign.request.sessionKey='agent:main:harniqo-'+randomUUID();
  const expired=g.requireOutput('expired.txt');
  expired.expiresAtMs=Date.now()-1;
  const excessive=g.requireOutput('always.txt');
  excessive.request.allowedDecisions.push('allow-always');
  const observed=await client.inspect(g.runId,session);
  assert.ok(observed.status==='waiting_for_approval' && observed.approval);
  const a=observed.approval;
  assert.equal(a.attemptId,request.idempotencyKey);
  assert.equal(a.filename,'result.txt');
  const decide=(approval:typeof a,deadline=Date.now()+5000)=>client.respondApproval(g.runId,session,approval,'allow',deadline);
  await assert.rejects(decide({...a,filename:'another.txt'}));
  await assert.rejects(decide(a,Date.now()-1));
  item.request.toolCallId='changed';
  await assert.rejects(decide(a),/approval_changed/u);
  item.request.toolCallId='call_write';
  assert.equal(g.decisions.length,0);
  const file={filename:a.filename,mediaType:a.mediaType,byteSize:a.byteSize,sha256:a.contentSha256};
  assert.equal(client.approvedFile(a.attemptId,file),false);
  assert.deepEqual(await decide(a),{resolved:true});
  assert.deepEqual(g.decisions,[{id:item.id,decision:'allow-once'}]);
  assert.ok(client.approvedFile(a.attemptId,file));
  assert.ok(!client.approvedFile(a.attemptId,{...file,sha256:'0'.repeat(64)}));
  assert.ok(!client.approvedFile(randomUUID(),file));
  assert.equal((await client.inspect(g.runId,session)).status,'running');
  client.close();
  const {outputApproval:_,...unprotected}=options;
  assert.throws(()=>new OpenClawAdapter(unprotected),/binding_mismatch/u);
  const restarted=open();
  assert.ok(restarted.approvedFile(a.attemptId,file));
  await assert.rejects(restarted.respondApproval(g.runId,session,a,'allow',Date.now()+5000));
  assert.equal(g.decisions.length,1);
});

test('lost approval receipt never resends or permits download after restart',async t=>{
  const {open,gateway:g}=fixture(t,true);
  const client=open();
  await client.attach(session);
  await client.start(input());
  g.requireOutput();
  const observed=await client.inspect(g.runId,session);
  assert.ok(observed.status==='waiting_for_approval' && observed.approval);
  const a=observed.approval;
  g.loseDecision=true;
  await assert.rejects(client.respondApproval(g.runId,session,a,'allow',Date.now()+2000));
  client.close();
  const next=open();
  await assert.rejects(next.respondApproval(g.runId,session,a,'allow',Date.now()+2000));
  assert.ok(!next.approvedFile(a.attemptId,{filename:a.filename,mediaType:a.mediaType,byteSize:a.byteSize,sha256:a.contentSha256}));
  assert.equal(g.decisions.length,1);
});

test('approval profile rejects an untrusted tool owner before session creation',async t=>{
  const {open,gateway:g}=fixture(t,true);
  g.pluginId='other';
  await assert.rejects(open().attach(session),/plugin_unavailable/u);
  assert.deepEqual(g.calls,['connect','tools.catalog']);
});

test('lost start acknowledgement requires the original device, session, intent and exact input receipt',async t=>{
  for (const conflict of [false,true]) {
    const {open,gateway:g}=fixture(t);
    g.lose=!conflict;
    g.mismatch=conflict;
    const command=input(),client=open();
    await client.attach(session);
    await assert.rejects(client.start(command));
    client.close();
    const next=open(),lookup=(id=command.idempotencyKey)=>next.recoverStart(session,id,AbortSignal.timeout(1000));
    assert.equal(await lookup(randomUUID()),undefined);
    const proof=g.inputs[0]!;
    for (const invalid of [[],[{...proof,runId:'another'}],[proof,proof],[{...proof,sessionId:randomUUID()}],[{...proof,state:'pending',cancelled:true}]]) {
      g.inputs=invalid;
      assert.equal(await lookup(),undefined);
    }
    g.inputs=[proof];
    assert.equal(await lookup(),conflict?undefined:g.runId);
    if (!conflict) assert.equal((await next.inspect(g.runId,session)).status,'running');
    await assert.rejects(next.start({...command,text:'not the original'}));
    assert.equal(g.calls.filter(m=>m==='chat.send').length,1);
  }
});

test('a lost immediate start needs both native turn tags when the pending-input list is empty',async t=>{
  const {open,gateway:g}=fixture(t);
  const command={...input(),text:'/stop'};
  const client=open();
  await client.attach(session);
  g.lose=true;
  await assert.rejects(client.start(command));
  client.close();
  const next=open();
  const recover=()=>next.recoverStart(session,command.idempotencyKey,AbortSignal.timeout(1000));
  const proof=g.inputs[0]!;
  g.inputs=[];
  g.finish('已收到',27);
  const [user,answer]=g.messages;
  assert.deepEqual(user!.content,[{type:'text',text:'Harniqo task\n/stop'}]);
  assert.equal(await recover(),undefined);
  answer!.__openclaw={runId:g.runId};
  const tag=user!.__openclaw;
  delete user!.__openclaw;
  assert.equal(await recover(),undefined);
  user!.__openclaw=tag;
  const original=user!.content;
  user!.content=command.text; // The exact envelope must also match.
  assert.equal(await recover(),undefined);
  user!.content=original;
  g.active=true;
  assert.equal(await recover(),undefined);
  g.active=false;
  for (const invalid of [{...proof,cancelled:true},{...proof,sessionId:randomUUID()},{...proof,runId:'other'}]) {
    g.inputs=[invalid];
    assert.equal(await recover(),undefined);
    await assert.rejects(next.inspect(g.runId,session),/unknown_gateway_turn/u);
  }
  g.inputs=[];
  answer!.model='wrong';
  assert.equal(await recover(),undefined);
  answer!.model=model;
  assert.equal(await recover(),g.runId);
  const result=await next.inspect(g.runId,session);
  assert.ok(result.status==='completed');
  assert.equal(result.output,'已收到');
  assert.deepEqual(result.tokens,{total:27});
  assert.equal(g.calls.filter(c=>c==='chat.send').length,1);
});

test('stored pre-upgrade prompts still reconcile without a second send',async t=>{
  const {open,gateway:g,options}=fixture(t);
  const client=open(),command=input();
  await client.attach(session);
  await client.start(command);
  g.messages[0]!.content=command.text;
  client.close();
  const old=new DatabaseSync(join(options.stateDirectory,'openclaw.sqlite'));
  try { old.exec('ALTER TABLE turns DROP COLUMN wire_sha'); } finally { old.close(); }
  g.finish('历史回复');
  const next=open();
  assert.equal((await next.inspect(g.runId,session)).status,'completed');
  assert.equal((await next.start(command)).replayed,true);
  assert.equal(g.calls.filter(c=>c==='chat.send').length,1);
});

test('disconnected final reconciles exactly once after restart, retaining partial events and native usage',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  await client.attach(session);
  await client.start(input());
  g.chat('delta',1,{deltaText:'一'});
  g.close();
  g.finish('一二',37);
  client.close();
  const next=open();
  const observed=await next.inspect(g.runId,session);
  assert.ok(observed.status==='completed');
  assert.equal(await next.readReply(observed),'一二');
  assert.deepEqual(observed.tokens,{total:37});
  const page=await readNativeEventPage(next,g.runId,null,AbortSignal.timeout(1000));
  assert.equal(page.state,'truncated');
  assert.deepEqual(page.events.map(e=>e.text),['一']);
  next.close();
  g.messages=[];
  assert.deepEqual(await open().inspect(g.runId,session),observed);
  assert.equal(g.calls.filter(m=>m==='chat.send').length,1);
  assert.equal(g.calls.filter(m=>m==='agent.wait').length,1);
});

test('recovery rejects identical stale inputs, competing native evidence and nonterminal receipts',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  const command=input();
  await client.attach(session);
  await client.start(command);
  g.finish('旧回复');
  g.chat('final',1);
  assert.equal((await client.inspect(g.runId,session)).status,'completed');
  await client.start({...input(),text:command.text});
  g.close();
  g.finish('新回复');
  const turn=g.messages.splice(-2);
  const read=async()=> (await client.inspect(g.runId,session)).status;
  const wait=g.wait!;
  g.wait={...wait,terminalReply:undefined};
  assert.equal(await read(),'unknown');
  g.messages.push(...turn);
  for (const invalid of [{runId:'other'},{sessionId:randomUUID()},{yielded:true},{pendingError:true},{stopReason:'aborted'},
    {status:'pending'},{terminalReply:{disposition:'visible',text:'旧回复'}},
    {terminalReceipt:{runId:g.runId,sessionId:'foreign'}},{endedAt:undefined}]) {
    g.wait={...wait,...invalid};
    assert.equal(await read(),'unknown');
  }
  g.wait=undefined;
  assert.equal(await read(),'unknown');
  g.messages.at(-1)!.__openclaw={runId:'other'};
  assert.equal(await read(),'unknown');
  g.messages.at(-1)!.__openclaw={runId:g.runId};
  assert.equal(await read(),'completed');
  assert.equal(g.calls.filter(m=>m==='chat.send').length,2);
});

test('only a linked terminal error can recover failure and a late result cannot replace a fenced writer',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  await client.attach(session);
  await client.start(input());
  g.close();
  g.active=false;
  g.wait={runId:g.runId,status:'error',endedAt:Date.now(),stopReason:'error'};
  const user=g.messages.at(-1)!;
  user.__openclaw={idempotencyKey:'other:user'};
  assert.equal((await client.inspect(g.runId,session)).status,'unknown');
  user.__openclaw={id:g.inputs[0]!.consumedByEventId};
  assert.equal((await client.inspect(g.runId,session)).status,'failed');
  await client.attach(session);
  await client.start(input());
  g.close();
  g.finish('late');
  client.writerExited(g.runId,session);
  assert.equal((await client.inspect(g.runId,session)).status,'cancelled');
});

test('OpenClaw drops a split echo before saving its full preview or terminal reply',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  await client.attach(session);
  await client.start(input());
  g.chat('delta',1,{deltaText:'provider-'});
  g.chat('delta',2,{deltaText:'marker'});
  g.chat('final',3);
  g.messages.push({role:'assistant',provider:'harniqo',model,content:[{type:'text',text:'provider-marker'}]});
  g.active=false;
  const result=await client.inspect(g.runId,session);
  assert.equal(result.status,'failed');
  client.close();
  const restarted=open();
  assert.deepEqual(await restarted.inspect(g.runId,session),result);
  const page=await readNativeEventPage(restarted,g.runId,null,AbortSignal.timeout(1000));
  assert.ok(!page.events.map(e=>e.text).join('').includes('provider-marker'));
});

test('only a failed OpenClaw turn with a provider guard error exposes model_mismatch',async t=>{
  const {open,gateway:g}=fixture(t);
  const client=open();
  await client.attach(session);
  await client.start(input());
  g.finish('harniqo_model_mismatch');
  const message=g.messages.at(-1)!;
  message.stopReason='error';
  message.errorMessage='422 harniqo_model_mismatch upstream-private-detail';
  g.chat('error',1);
  const result=await client.inspect(g.runId,session);
  assert.deepEqual(result,{nativeRunId:g.runId,nativeSessionId:session,status:'failed',diagnostic:'model_mismatch'});
  assert.deepEqual(await open().inspect(g.runId,session),result);
});

test('the private guard marker belongs to one OpenClaw turn even when the gateway strips the error',async t=>{
  const {options,gateway:g}=fixture(t);
  const client=new OpenClawAdapter({...options,evidenceDirectory:options.stateDirectory});
  t.after(()=>client.close());
  await client.attach(session);
  await client.start(input());
  const id=readFileSync(join(options.stateDirectory,'model-turn'),'utf8');
  assert.equal(id,g.runId);
  writeFileSync(join(options.stateDirectory,'rejected-'+id),'',{mode:0o600});
  g.active=false;
  g.chat('error',1);
  const result=await client.inspect(g.runId,session);
  assert.deepEqual(result,{nativeRunId:id,nativeSessionId:session,status:'failed',diagnostic:'model_mismatch'});
});
