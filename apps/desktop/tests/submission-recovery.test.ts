import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DesktopWorkbench } from '../src/main/workbench';
import { platformBuild } from './platform-fixture';

function fixture(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'harniqo-receipts-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const scope={organization_id:randomUUID(),project_id:randomUUID()};
  const revision=randomUUID(),session=randomUUID(),key=randomUUID(),id=randomUUID(),run=randomUUID();
  const target={...scope,id,name:'Hermes',harness:'hermes',session_id:session,deployment_revision_id:revision,
    configuration_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision};
  const platform={...platformBuild,platform_id:randomUUID(),platform_epoch:randomUUID(),
    supported_contract_versions:['0.1.0'],selected_contract_version:'0.1.0'};
  const state={posts:0,lookups:0,lookup:200,reject:false,delivered:false,snapshotSession:session};
  const prompt='PRIVATE_PROMPT',token='PRIVATE_TOKEN',subject='PRIVATE_SUBJECT';
  const accepted={run_id:run,command_id:randomUUID(),accepted_at:'2026-12-01T01:02:03.000Z',initial_state:'accepted'};
  const open=(account=subject)=>new DesktopWorkbench('https://api.example.invalid',token,Date.now()+60_000,
    async(url,init)=>{
      const path=new URL(String(url)).pathname;
      if (path==='/v1/handshakes') return Response.json(platform);
      if (path==='/v1/workbench/deployments') return Response.json({deployments:[target]});
      if (path.endsWith('/runs/'+run)) return Response.json({run:{scope,id:run,revision:1,
        session_id:state.snapshotSession,deployment_revision_id:revision,state:'succeeded'},
        last_seq:3,prompt,output:{through_seq:3,text:'完成'}});
      const original=new Headers(init?.headers).get('idempotency-key');
      if (path.endsWith('/runs')) {
        state.posts++;
        assert.equal(original,key);
        if (state.reject) return Response.json({code:'BUDGET_EXCEEDED'},{status:409});
        if (state.delivered) return Response.json(accepted,{status:202});
        throw Error('response lost after commit');
      }
      assert.ok(path.endsWith('/sessions/'+session+'/run-submissions:lookup'));
      assert.equal(original,key);
      assert.equal(init?.method??'GET','GET');
      state.lookups++;
      return state.lookup===200 ? Response.json(accepted) :
        Response.json({code:state.lookup===404?'NOT_FOUND':'FORBIDDEN'},{status:state.lookup});
    },{sourceCommit:'a'.repeat(40),appVersion:'0.1.0'},undefined,undefined,
    {dir,origin:'http://internal.invalid',issuer:'https://id.example.invalid',clientId:'desktop',subject:account});
  async function ticket(w:DesktopWorkbench) {
    const page=await w.list();
    assert.ok(page.ok);
    assert.ok(!JSON.stringify(page).includes(key));
    return page.deployments[0]!.pendingTicket;
  }
  return {dir,session,open,ticket,state,platform,target,id,run,key,prompt,token,subject};
}

test('a live uncertain command can be looked up without reposting or dismissing its cursor',async t=>{
  const f=fixture(t),client=f.open();
  await f.ticket(client);
  assert.deepEqual(await client.start(f.id,f.prompt,f.key),{ok:false,error:'business_unavailable'});
  const check=(key=f.key,discard=false)=>client.recoverSubmission(f.id,null,discard,
    async()=>assert.fail('read-only check must never offer dismissal'),key);
  assert.deepEqual(await check(f.key,true),{ok:false,error:'invalid_workbench_input'});
  assert.deepEqual(await check(randomUUID()),{ok:false,error:'submission_changed'});
  assert.equal(f.state.lookups,0);
  f.state.lookup=404;
  assert.deepEqual(await check(),{ok:true,missing:true});
  f.state.lookup=403;
  assert.deepEqual(await check(),{ok:false,error:'access_denied'});
  assert.ok(await f.ticket(client));
  f.state.lookup=200;
  const found=await check();
  assert.ok(found.ok && 'item' in found && found.matchesDraft);
  assert.equal(found.item.id,f.run);
  assert.ok((await client.follow(f.run,randomUUID())).ok);
  assert.equal(await f.ticket(client),undefined);
  assert.equal(f.state.lookups,3);
  assert.equal(f.state.posts,1);
});

test('restart after a lost POST receipt uses the original session and key without resubmission',async t=>{
  const f=fixture(t),first=f.open();
  assert.equal(await f.ticket(first),undefined);
  assert.deepEqual(await first.start(f.id,f.prompt,f.key),{ok:false,error:'business_unavailable'});
  first.close();
  assert.equal(readdirSync(f.dir).length,1);
  const file=join(f.dir,readdirSync(f.dir)[0]!);
  if (process.platform!=='win32') assert.equal(statSync(file).mode & 0o777,0o600);
  for(const value of [f.token,f.prompt,f.subject,f.id,f.target.project_id]) assert.ok(!readFileSync(file,'utf8').includes(value));
  assert.equal(await f.ticket(f.open('other')),undefined);
  const epoch=f.platform.platform_epoch;
  f.platform.platform_epoch=randomUUID();
  assert.equal(await f.ticket(f.open()),undefined);
  f.platform.platform_epoch=epoch;
  f.target.session_id=randomUUID();
  f.target.deployment_revision_id=randomUUID();
  const restored=f.open(),ticket=await f.ticket(restored);
  assert.ok(ticket);
  assert.deepEqual(await restored.start(f.id,'new',randomUUID()),{ok:false,error:'submission_pending'});
  const found=await restored.recoverSubmission(f.id,ticket,false,async()=>false,randomUUID());
  assert.ok(!('matchesDraft' in found));
  assert.ok(found.ok && 'item' in found && found.item.id===f.run && found.item.sessionId===f.session);
  assert.equal(await f.ticket(f.open()),ticket);
  const followed=await restored.follow(f.run,randomUUID());
  assert.ok(followed.ok && followed.run.reply==='完成');
  assert.equal(await f.ticket(f.open()),undefined);
  assert.equal(f.state.posts,1);
  assert.equal(f.state.lookups,1);
});

test('missing, stale, forbidden, offline and unrelated receipts cannot clear the original command',async t=>{
  const f=fixture(t),first=f.open();
  await f.ticket(first);
  await first.start(f.id,f.prompt,f.key);
  first.close();
  const restored=f.open(),ticket=await f.ticket(restored);
  assert.ok(ticket);
  const recover=(discard=false)=>restored.recoverSubmission(f.id,ticket,discard,async()=>assert.fail('unexpected dialog'));
  assert.deepEqual(await restored.recoverSubmission(f.id,randomUUID(),true,async()=>true),{ok:false,error:'submission_changed'});
  for (const [status,error] of [[403,'access_denied'],[503,'business_unavailable']] as const) {
    f.state.lookup=status;
    assert.deepEqual(await recover(true),{ok:false,error});
  }
  f.state.lookup=200;
  f.state.snapshotSession=randomUUID();
  assert.deepEqual(await recover(true),{ok:false,error:'invalid_workbench_response'});
  f.state.snapshotSession=f.session;
  f.state.lookup=404;
  assert.deepEqual(await recover(),{ok:true,missing:true});
  assert.deepEqual(await restored.recoverSubmission(f.id,ticket,true,async()=>false),{ok:true,missing:true});
  assert.equal(await f.ticket(restored),ticket);
  const result=await restored.recoverSubmission(f.id,ticket,true,async()=>{f.state.lookup=200;return true;});
  assert.ok(result.ok && 'item' in result && result.item.id===f.run);
  assert.equal(await f.ticket(restored),ticket);
  assert.equal(f.state.posts,1);
});

test('only confirmed repeated misses release a pending command, and stale dialogs cannot dismiss new work',async t=>{
  const f=fixture(t),client=f.open();
  await f.ticket(client);
  await client.start(f.id,f.prompt,f.key);
  const ticket=await f.ticket(client);
  f.state.lookup=404;
  const other=f.open();
  assert.equal(await f.ticket(other),ticket);
  const result=await client.recoverSubmission(f.id,ticket,true,async()=>{
    assert.deepEqual(await other.recoverSubmission(f.id,ticket,true,async()=>true),{ok:true,dismissed:true});
    assert.equal(await f.ticket(other),undefined);
    await other.start(f.id,f.prompt,f.key);
    return true;
  });
  assert.deepEqual(result,{ok:false,error:'submission_changed'});
  const next=await f.ticket(client);
  assert.ok(next && next!==ticket);
  assert.equal(f.state.posts,2);
});

test('a known rejection unlocks a new submission, a crash before following an accepted run retains it',async t=>{
  const f=fixture(t),client=f.open();
  await f.ticket(client);
  f.state.reject=true;
  assert.deepEqual(await client.start(f.id,f.prompt,f.key),{ok:false,error:'budget_exceeded'});
  assert.equal(await f.ticket(client),undefined);
  f.state.reject=false;
  f.state.delivered=true;
  assert.ok((await client.start(f.id,f.prompt,f.key)).ok);
  client.close();
  const restored=f.open(),ticket=await f.ticket(restored);
  assert.ok(ticket);
  const result=await restored.recoverSubmission(f.id,ticket,false,async()=>false);
  assert.ok(result.ok && 'item' in result && result.item.id===f.run);
  assert.equal(f.state.posts,2);
});

test('same-process retry queries the original key and refuses changed input without an extra POST',async t=>{
  const f=fixture(t),client=f.open();
  await f.ticket(client);
  await client.start(f.id,f.prompt,f.key);
  assert.deepEqual(await client.start(f.id,'changed',f.key),{ok:false,error:'idempotency_conflict'});
  assert.ok((await client.start(f.id,f.prompt,f.key)).ok);
  assert.ok((await client.follow(f.run,randomUUID())).ok);
  assert.equal(await f.ticket(client),undefined);
  assert.equal(f.state.posts,1);
  assert.equal(f.state.lookups,1);
});

test('denied reconfirmation keeps the same ticket and prevents a second command until recovery',async t=>{
  const f=fixture(t),client=f.open();
  await f.ticket(client);
  assert.deepEqual(await client.start(f.id,f.prompt,f.key),{ok:false,error:'business_unavailable'});
  const ticket=await f.ticket(client);
  assert.ok(ticket);
  f.state.lookup=403;
  assert.deepEqual(await client.start(f.id,f.prompt,f.key),{ok:false,error:'access_denied'});
  assert.equal(await f.ticket(client),ticket);
  assert.deepEqual(await client.start(f.id,'next',randomUUID()),{ok:false,error:'submission_pending'});
  f.state.lookup=200;
  assert.deepEqual(await client.recoverSubmission(f.id,ticket,false,async()=>false,'bad'),{ok:false,error:'invalid_workbench_input'});
  const recovered=await client.recoverSubmission(f.id,ticket,false,async()=>false,f.key);
  assert.ok(recovered.ok && 'item' in recovered && recovered.matchesDraft);
  assert.ok(!JSON.stringify(recovered).includes(f.key));
  assert.ok(recovered.ok && 'item' in recovered && recovered.item.id===f.run);
  assert.ok((await client.follow(f.run,randomUUID())).ok);
  assert.equal(await f.ticket(client),undefined);
  assert.equal(f.state.posts,1);
  assert.equal(f.state.lookups,2);
});

test('failed local reservation stops submission before POST',async t=>{
  const f=fixture(t),client=f.open();
  await f.ticket(client);
  rmSync(f.dir,{recursive:true});
  assert.deepEqual(await client.start(f.id,f.prompt,f.key),{ok:false,error:'submission_storage_unavailable'});
  assert.equal(f.state.posts,0);
});

test('a changed platform at write negotiation leaves no phantom receipt',async t=>{
  const f=fixture(t),client=f.open();
  await f.ticket(client);
  f.platform.platform_epoch=randomUUID();
  assert.deepEqual(await client.start(f.id,f.prompt,f.key),{ok:false,error:'platform_changed'});
  assert.equal(f.state.posts,0);
  assert.deepEqual(readdirSync(f.dir),[]);
});

test('a malformed cursor blocks that deployment without leaking to other projects',async t=>{
  const f=fixture(t),client=f.open();
  await f.ticket(client);
  await client.start(f.id,f.prompt,f.key);
  writeFileSync(join(f.dir,readdirSync(f.dir)[0]!),'{');
  const page=await client.list();
  assert.ok(page.ok && page.deployments[0]?.recoveryUnavailable);
  assert.deepEqual(await client.start(f.id,'new',randomUUID()),{ok:false,error:'submission_storage_unavailable'});
  f.target.project_id=randomUUID();
  const other=await client.list();
  assert.ok(other.ok && !other.deployments[0]?.recoveryUnavailable && !other.deployments[0]?.pendingTicket);
  assert.equal(f.state.posts,1);
});

test('concurrent starts cannot replace an unresolved receipt',async t=>{
  const f=fixture(t),a=f.open(),b=f.open();
  await f.ticket(a);
  await f.ticket(b);
  const results=await Promise.all([a.start(f.id,f.prompt,f.key),b.start(f.id,f.prompt,f.key)]);
  assert.ok(results.some(result=>!result.ok && result.error==='submission_pending'));
  assert.equal(f.state.posts,1);
  assert.ok(await f.ticket(a));
});
