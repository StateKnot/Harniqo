import { platformBuild } from './platform-fixture';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { RuntimeRelease } from '../src/shared/interface';
import { reportFixture,archiveFixture, comparisonAnalysis, comparisonPlan, comparisonPreset, comparisonRun, experimentFixture, executionFixture, usageFixture } from './comparison-fixture';
import { DesktopWorkbench } from '../src/main/workbench';
import { SmokeSubmissions } from '../src/main/smoke';
import {experimentProgress,experimentSave} from '../src/renderer/experiment-control';

const org = 'bce7ba01-295e-4ff4-9636-4f1f62368a03';
const project = 'c21d7d9b-5cb4-4c66-baea-dd6728e609af';
const deployment = '12fb6724-e729-4c60-ad11-06138d50bbed';
const revision = '538f76cd-36f0-4931-949e-5b1fa7ca33ae';
const firstSession = 'cbc79b7e-b2d4-40fb-af77-14cc75d63e49';
const otherSession = 'b5562cae-898c-4563-b29e-957684241a09';
const run = '4cc7534d-9121-4765-9ce7-c080e4e77112';
const key = '1886d637-5303-4786-9da6-74a4dbcdc698';
const origin = 'https://platform.example.invalid:10051';
const build = { sourceCommit: 'a'.repeat(40), appVersion: '0.1.0' };

function fixtureDigest(value:unknown):string {
  const sorted=(v:unknown):unknown=>Array.isArray(v)?v.map(sorted)
    :v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(Reflect.get(v,k))])):v;
  return createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex');
}

function sealComparison(plan:ReturnType<typeof comparisonPlan>) {
  plan.input_sha256=fixtureDigest([plan.draft.prompt,plan.files]);
  const {snapshot_sha256:_,...body}=plan;
  plan.snapshot_sha256=fixtureDigest(body);
  return plan;
}

test('comparison binds attachment metadata and checks every current deployment before upload and save',async t=>{
  const dir=mkdtempSync(resolve(tmpdir(),'harniqo-comparison-'));
  const source=resolve(dir,'orders.txt'),bytes='abc';
  writeFileSync(source,bytes);
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const draft={mode:'configuration' as const,prompt:'read orders.txt',session_ids:[firstSession,otherSession],
    input_snapshot_id:null,concurrency:1,require_approval:false};
  const plan=comparisonPlan({...draft,input_snapshot_id:org},org,project,revision,[deployment,run]);
  const file={id:key,filename:'orders.txt',size_bytes:3,sha256:createHash('sha256').update(bytes).digest('hex')};
  plan.files=[file];
  for(const candidate of plan.candidates) candidate.capabilities.push('files');
  sealComparison(plan);
  const stored={...file,file_object_id:key,media_type:'application/octet-stream'};
  const path='/v1/organizations/'+org+'/projects/'+project;
  let peer:Record<string,unknown>={},change:Partial<typeof file>={},uploads=0,saves=0;
  const uploadKeys:string[]=[],snapshotKeys:string[]=[];
  let puts=0;
  let enterUpload!:()=>void, releaseUpload!:()=>void;
  const entered=new Promise<void>(resolve=>{enterUpload=resolve;});
  const released=new Promise<void>(resolve=>{releaseUpload=resolve;});
  let delayPreview:(()=>Promise<void>)|undefined;
  const transport:typeof fetch=async(url,init)=>{
    const p=new URL(String(url)).pathname;
    if(p==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(p==='/v1/workbench/deployments') return Response.json({deployments:plan.candidates.map((c,i)=>({
      id:c.deployment_id,name:c.name,harness:c.harness,organization_id:org,project_id:project,session_id:c.session_id,
      configuration_revision_id:revision,deployment_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision,
      can_submit:true,can_upload:true,...(i?peer:{}),
    }))});
    if(p===path+'/uploads') {
      uploadKeys.push(new Headers(init?.headers).get('idempotency-key')!);
      if (uploadKeys.length===1) {
        enterUpload();
        await released;
        throw Error('lost prepare response');
      }
      uploads++;
      return Response.json({upload_id:revision,upload_path:'/v1/transfer/uploads/'+revision+'/content',
        expires_at:new Date(Date.now()+60000).toISOString(),maximum_size_bytes:99},{status:201});
    }
    if(p==='/v1/transfer/uploads/'+revision+'/content') {
      puts++;
      assert.equal(await new Response(init?.body).text(),bytes);
      return new Response(null,{status:204});
    }
    if(p===path+'/uploads/'+revision+'/complete') return Response.json({file:stored,upload_id:revision,state:'ready',verified_at:new Date().toISOString()});
    if(p===path+'/input-snapshots') {
      snapshotKeys.push(new Headers(init?.headers).get('idempotency-key')!);
      if (snapshotKeys.length===1) throw Error('lost snapshot response after commit');
      return Response.json({id:org,files:[stored]},{status:201});
    }
    if(p===path+'/comparisons/preview') {
      await delayPreview?.();
      return Response.json(sealComparison({...plan,files:[{...file,...change}]}));
    }
    assert.equal(p,path+'/comparisons');
    saves++;
    return Response.json({id:run,created_at:new Date().toISOString(),plan});
  };
  const client=new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,transport,build);
  t.after(()=>client.close());
  const refresh=async(fields:Record<string,unknown>)=>{peer=fields;assert.equal((await client.list()).ok,true);};
  await refresh({});
  const picked=await client.chooseFiles(deployment,async()=>[source]);
  assert.ok(picked.ok);
  const preview={action:'preview',draft,handles:[picked.files[0]!.handle]};
  const save={action:'save',digest:plan.snapshot_sha256,key};
  const first=client.comparison(deployment,preview);
  await entered;
  try {
    assert.deepEqual(await client.comparison(deployment,preview),{ok:false,error:'file_selection_busy'});
  } finally { releaseUpload(); }
  assert.deepEqual(await first,{ok:false,error:'business_unavailable'});
  assert.deepEqual(await client.comparison(deployment,preview),{ok:false,error:'business_unavailable'});
  assert.ok(uploadKeys[0]);
  assert.deepEqual(uploadKeys,[uploadKeys[0],uploadKeys[0]]);
  await refresh({can_upload:false});
  assert.deepEqual(await client.comparison(deployment,preview),{ok:false,error:'files_unavailable'});
  assert.equal(snapshotKeys.length,1);
  await refresh({});
  assert.equal((await client.comparison(deployment,save)).ok,false);
  assert.deepEqual(await client.comparison(deployment,preview),{ok:true,plan});
  assert.equal(puts,1,'recovery must not re-upload a verified attachment');
  assert.ok(snapshotKeys[0]);
  assert.deepEqual(snapshotKeys,[snapshotKeys[0],snapshotKeys[0]]);
  for(const mismatch of [{filename:'other.txt'},{size_bytes:4}]) await t.test(JSON.stringify(mismatch),async()=>{
    change=mismatch;
    assert.deepEqual(await client.comparison(deployment,preview),{ok:false,error:'invalid_workbench_response'});
    assert.equal((await client.comparison(deployment,save)).ok,false);
  });
  change={};
  const peerPin=plan.candidates[1]!;
  peerPin.disabled_by_policy=['files'];
  sealComparison(plan);
  assert.deepEqual(await client.comparison(deployment,preview),{ok:false,error:'invalid_workbench_response'});
  plan.blockers=['files'];
  sealComparison(plan);
  assert.deepEqual(await client.comparison(deployment,preview),{ok:true,plan});
  assert.equal((await client.comparison(deployment,{...save,digest:plan.snapshot_sha256})).ok,false);
  peerPin.disabled_by_policy=[];
  plan.blockers=[];
  sealComparison(plan);
  assert.deepEqual(await client.comparison(deployment,preview),{ok:true,plan});
  assert.equal(uploads,1);
  for(const restriction of [{can_submit:false},{handoff_mode:'reserved'},{can_upload:false},{deployment_revision_id:key},
    {configuration_revision_id:key},{session_id:key}])
    await t.test(JSON.stringify(restriction),async()=>{
      await refresh({});
      assert.deepEqual(await client.comparison(deployment,preview),{ok:true,plan});
      await refresh(restriction);
      assert.equal((await client.comparison(deployment,save)).ok,false);
      assert.equal(saves,0);
      await refresh({});
      assert.deepEqual(await client.comparison(deployment,save),{ok:false,error:'comparison_changed'});
      assert.equal(saves,0,'restoring a candidate should require a new preview');
      if('can_submit' in restriction || 'handoff_mode' in restriction || 'can_upload' in restriction) {
        await refresh(restriction);
        const fresh=resolve(dir,Object.keys(restriction)[0]+'.txt');
        writeFileSync(fresh,bytes);
        const next=await client.chooseFiles(deployment,async()=>[fresh]);
        assert.ok(next.ok);
        assert.equal((await client.comparison(deployment,{...preview,handles:[next.files.at(-1)!.handle]})).ok,false);
        assert.equal(uploads,1);
      }
    });
  await refresh({});
  for(const action of ['restore','replace']) await t.test('late preview after '+action,async()=>{
    let entered!:()=>void, release!:()=>void;
    const started=new Promise<void>(resolve=>{entered=resolve;});
    delayPreview=()=>new Promise<void>(resolve=>{release=resolve;entered();});
    const late=client.comparison(deployment,preview);
    await started;
    delayPreview=undefined;
    if(action==='restore') {
      await refresh({can_submit:false});
      await refresh({});
    } else {
      assert.deepEqual(await client.comparison(deployment,preview),{ok:true,plan});
    }
    release();
    assert.deepEqual(await late,{ok:false,error:'comparison_changed'});
    if(action==='restore') assert.deepEqual(await client.comparison(deployment,save),{ok:false,error:'comparison_changed'});
    assert.equal(saves,0);
  });
  await refresh({});
  assert.equal((await client.comparison(deployment,save)).ok,true);
  assert.equal(uploads,1);
  assert.equal(saves,1);
});

test('lost comparison rerun receipt survives restart and is recovered by read without another start',async t=>{
  const dir=mkdtempSync(resolve(tmpdir(),'harniqo-rerun-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const draft={mode:'configuration' as const,prompt:'PRIVATE_TASK',session_ids:[firstSession,otherSession],
    input_snapshot_id:null,concurrency:1,require_approval:false};
  const plan=sealComparison(comparisonPlan(draft,org,project,revision,[deployment,run]));
  const saved={id:run,created_at:'2026-10-01T10:00:00.000Z',plan};
  const fresh={...saved,id:key,origin:{kind:'rerun',comparison_id:run,snapshot_sha256:plan.snapshot_sha256}};
  const path='/v1/organizations/'+org+'/projects/'+project+'/comparisons';
  const posts:string[]=[],lookups:string[]=[];
  let corrupt=false,absent=false;
  const transport:typeof fetch=async(url,init)=>{
    const p=new URL(String(url)).pathname;
    if(p==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(p==='/v1/workbench/comparisons') return Response.json({items:[{
      organization_id:org,project_id:project,id:run,created_at:saved.created_at,prompt_preview:'task',candidates:2,
    }],next_cursor:null});
    if(p===path+'/'+run) return Response.json(saved);
    if(p.endsWith('/execution')) return Response.json({comparison_id:p.split('/').at(-2),snapshot_sha256:plan.snapshot_sha256,
      can_control:true,items:draft.session_ids.map(root_id=>({root_id,issue:null,session_id:null,attempt_id:null,run_id:null,state:'pending'}))});
    const original=new Headers(init?.headers).get('idempotency-key')!;
    if(p===path+'/'+run+'/rerun-receipt') {
      assert.equal(init?.method??'GET','GET');
      lookups.push(original);
      if(absent) return Response.json({code:'NOT_FOUND'},{status:404});
      return Response.json(corrupt?{...fresh,origin:{...fresh.origin,comparison_id:org}}:fresh);
    }
    assert.equal(p,path);
    assert.equal(init?.method,'POST');
    assert.deepEqual(JSON.parse(String(init.body)),{draft,snapshot_sha256:plan.snapshot_sha256,origin:fresh.origin});
    posts.push(original);
    if(posts.length===2) return Response.json({code:'BUDGET_EXCEEDED'},{status:409});
    throw Error('lost response');
  };
  const open=async(subject='PRIVATE_SUBJECT')=>{
    const client=new DesktopWorkbench(origin,'PRIVATE_TOKEN',Date.now()+60_000,transport,build,undefined,undefined,
      {dir,origin,issuer:'https://id.invalid',clientId:'desktop',subject});
    assert.ok((await client.comparison('',{action:'directory',cursor:null})).ok);
    assert.ok((await client.comparison('',{action:'read',id:run})).ok);
    const status=await client.comparison('',{action:'progress',id:run});
    assert.ok(status.ok && 'progress' in status);
    return {client,ticket:'rerunTicket' in status?status.rerunTicket:undefined};
  };
  const command={action:'derive',kind:'rerun',id:run,key:revision,digest:plan.snapshot_sha256};
  const first=await open();
  assert.equal(first.ticket,undefined);
  assert.equal((await first.client.comparison('',command)).ok,false);
  first.client.close();
  assert.equal(posts.length,1);
  assert.equal((await open('other')).ticket,undefined);
  const {client,ticket}=await open();
  assert.ok(typeof ticket==='string' && ticket!==posts[0]);
  const [file]=readdirSync(dir);
  assert.doesNotMatch(readFileSync(resolve(dir,file!),'utf8'),/PRIVATE_|example.invalid/);
  assert.equal((await client.comparison('',{...command,key:project})).ok,false);
  const lookup={action:'rerunLookup',id:run,ticket};
  assert.equal((await client.comparison('',{...lookup,ticket:org})).ok,false);
  assert.equal((await client.comparison('',{...command,ticket})).ok,false);
  assert.deepEqual(lookups,[]);
  assert.equal(posts.length,1);
  absent=true;
  assert.deepEqual(await client.comparison('',lookup),{ok:true,rerunMissing:true});
  assert.equal(posts.length,1);
  assert.deepEqual(await client.comparison('',{...command,key:project,ticket}),{ok:false,error:'budget_exceeded'});
  assert.equal((await open()).ticket,ticket,'a refused retry must not forget the original request');
  assert.deepEqual(posts,[posts[0],posts[0]]);
  absent=false;
  corrupt=true;
  assert.deepEqual(await client.comparison('',lookup),{ok:false,error:'invalid_workbench_response'});
  corrupt=false;
  assert.deepEqual(await client.comparison('',lookup),{ok:true,comparison:fresh});
  assert.equal((await client.comparison('',{action:'progress',id:key})).ok,true);
  assert.deepEqual(lookups,[posts[0],posts[0],posts[0]]);
  assert.deepEqual(readdirSync(dir),[]);
  const again=await open();
  assert.equal(again.ticket,undefined);
  assert.equal((await again.client.comparison('',{...command,ticket})).ok,false);
  assert.equal(posts.length,2);
});

test('comparison saves only a matching same-project preview and verifies the returned snapshot',async()=>{
  const draft={mode:'configuration' as const,prompt:'test',session_ids:[firstSession,otherSession],
    input_snapshot_id:null,concurrency:1,require_approval:false};
  const plan=sealComparison(comparisonPlan(draft,org,project,revision,[deployment,run]));
  const saved={id:run,created_at:'2026-10-01T10:00:00.000Z',plan};
  const path='/v1/organizations/'+org+'/projects/'+project+'/comparisons';
  const preset=comparisonPreset(plan,run,revision);
  const measured=comparisonAnalysis(plan,run,key,null);
  const availability={organization_id:org,project_id:project,platform_epoch:plan.platform_epoch,
    items:plan.candidates.map(c=>({session_id:c.session_id,mode:'dedicated',ready:2,files_ready:1}))};
  let pool=availability,checks=0;
  const first=measured.metrics[0]!;
  first.attempt_id=revision;
  first.billing='awaiting_bill';
  const report:import('@harniqo/client/runtime').ComparisonReport={
    format:'harniqo.comparison.v1',report_id:revision,created_at:saved.created_at,organization_id:org,project_id:project,
    comparison_id:run,snapshot_sha256:plan.snapshot_sha256,input_sha256:plan.input_sha256,origin:null,
    items:plan.candidates.map((c,i)=>({root_id:c.session_id,deployment_id:c.deployment_id,
      deployment_revision_id:c.deployment_revision_id,configuration_sha256:c.configuration_sha256,release_id:c.release_id,
      harness:c.harness,integration_mode:c.integration_mode,state:i?'cancelled':'succeeded',run_id:i?null:key,attempt_id:i?null:revision,
      output_sha256:i?null:createHash('sha256').update('answer from A').digest('hex'),artifact_count:i?0:1,
      artifacts_sha256:i?null:createHash('sha256').update(plan.input_sha256).digest('hex'),choices:0,notes:i?0:1,metrics:structuredClone(measured.metrics[i]!)})),
  };
  let alteredPlan:typeof plan|undefined;
  const posted:unknown[]=[];
  let delegated=false;
  let canReadFiles=true;
  let reports=0;
  let missingAttempt='';
  let corrupt=false;
  const transport:typeof fetch=async(url,init)=>{
    const p=new URL(String(url)).pathname;
    if(p==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(p==='/v1/workbench/deployments') return Response.json({deployments:plan.candidates.map(c=>({
      id:c.deployment_id,name:c.name,harness:c.harness,organization_id:org,project_id:project,session_id:c.session_id,
      configuration_revision_id:revision,deployment_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision,
    }))});
    if(p==='/v1/workbench/comparisons') return Response.json({items:[{
      organization_id:org,project_id:project,id:run,created_at:saved.created_at,prompt_preview:draft.prompt,candidates:2,
    }],next_cursor:null});
    if(p===path+'/'+run+'/report') {
      reports++;
      return Response.json(corrupt?{...report,prompt:'must not be written'}:report);
    }
    if(p===path.replace('/comparisons','/comparison-presets')) return Response.json(init?.method==='POST'?preset:
      {items:[preset],next_cursor:null,can_publish:true,can_submit:true});
    if(p===path+'/'+run+'/reviews') {
      if(init?.method==='POST'){
        const review=JSON.parse(String(init.body));
        return Response.json({id:revision,created_at:saved.created_at,author_id:org,comparison_id:run,
          review:corrupt?{...review,reason:'different'}:review});
      }
      return Response.json(corrupt?comparisonAnalysis(plan,run,revision,null):measured);
    }
    if(p===path.replace('/comparisons','/runs/'+key+'/artifacts')) {
      if(!canReadFiles) return new Response(null,{status:403});
      return Response.json({artifacts:[{id:key,scope:{organization_id:org,project_id:project},state:'ready',
        owner:{kind:'agent_attempt',run_id:key,attempt_id:revision},display_name:'report.txt',published_at:saved.created_at,
        file:{file_object_id:revision,sha256:plan.input_sha256,size_bytes:12,media_type:'text/plain'}}]});
    }
    if(p===path+'/'+run+'/runs/'+key) return Response.json(comparisonRun(plan,run,key,revision,corrupt?1:0));
    if(p===path.replace('/comparisons','/execution-workspaces/preview')) {
      checks++;
      assert.equal(init?.method,'POST');
      assert.deepEqual(JSON.parse(String(init?.body)),{platform_epoch:plan.platform_epoch,
        candidates:plan.candidates.map(({session_id,release_id,deployment_revision_id,configuration_revision_id,configuration_sha256})=>
          ({session_id,release_id,deployment_revision_id,configuration_revision_id,configuration_sha256}))});
      return Response.json(pool);
    }
    if(p===path+'/preview') return Response.json(alteredPlan??{...plan,project_id:corrupt?revision:project});
    if(p===path+'/'+run+'/execution') {
      if(init?.method==='POST') posted.push(JSON.parse(String(init.body)));
      return Response.json({comparison_id:run,snapshot_sha256:plan.snapshot_sha256,can_control:!delegated,
        ...(delegated?{can_delegate_stop:true}:{}),
        items:draft.session_ids.map((root_id,i)=>({root_id,issue:null,session_id:i?(corrupt?revision:null):revision,
          attempt_id:null,run_id:i?null:key,state:i?'pending':missingAttempt||'running'}))});
    }
    if(p===path+'/'+run) return Response.json(alteredPlan?{...saved,plan:alteredPlan}:saved);
    assert.equal(p,path);
    const submission=JSON.parse(String(init?.body));
    posted.push(submission);
    if(submission.origin) return Response.json({...saved,id:key,origin:corrupt?null:submission.origin});
    return Response.json(corrupt?{...saved,plan:{...plan,initial_memory:'inherited'}}:saved);
  };
  const client=new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,transport,build);
  assert.equal((await client.list()).ok,true);
  const preview={action:'preview',draft,handles:[]};
  const save={action:'save',digest:plan.snapshot_sha256,key};
  alteredPlan=structuredClone(plan);
  alteredPlan.candidates[1]!.model='unexpected-model';
  assert.deepEqual(await client.comparison(deployment,preview),{ok:false,error:'invalid_workbench_response'});
  assert.deepEqual(await client.comparison(deployment,{action:'read',id:run}),{ok:false,error:'invalid_workbench_response'});
  assert.equal((await client.comparison(deployment,save)).ok,false);
  alteredPlan=undefined;
  assert.equal((await client.comparison(deployment,save)).ok,false);
  assert.deepEqual(await client.comparison(deployment,preview),{ok:true,plan});
  const check={action:'availability',sha256:plan.snapshot_sha256};
  assert.equal((await client.comparison(deployment,{...check,sha256:'0'.repeat(64)})).ok,false);
  assert.equal(checks,0);
  assert.deepEqual(await client.comparison(deployment,check),{ok:true,availability});
  for(const change of [{project_id:org},{platform_epoch:org},{items:[...availability.items].reverse()},
    {items:availability.items.slice(1)},{items:availability.items.map(i=>({...i,files_ready:3}))}]) {
    pool={...availability,...change};
    assert.deepEqual(await client.comparison(deployment,check),{ok:false,error:'invalid_workbench_response'});
  }
  pool=availability;
  assert.equal((await client.comparison(deployment,{...save,digest:'f'.repeat(64)})).ok,false);
  assert.equal((await client.comparison(run,save)).ok,false);
  assert.deepEqual(await client.comparison(deployment,save),{ok:true,comparison:saved});
  assert.deepEqual(await client.comparison(deployment,{...check,id:run}),{ok:true,availability});
  assert.deepEqual(posted,[{draft,snapshot_sha256:plan.snapshot_sha256}]);
  assert.deepEqual(await client.comparison(deployment,{action:'read',id:run}),{ok:true,comparison:saved});
  const command={action:'command',id:run,key,body:{action:'start',snapshot_sha256:plan.snapshot_sha256}};
  assert.equal((await client.comparison(deployment,{...command,id:org})).ok,false);
  assert.equal((await client.comparison(deployment,{...command,body:{...command.body,action:'cancel',root_id:org}})).ok,false);
  assert.equal((await client.comparison(deployment,command)).ok,true);
  assert.deepEqual(posted.slice(1),[command.body]);
  for (missingAttempt of ['waiting_approval','waiting_input']) {
    assert.equal((await client.comparison(deployment,{action:'progress',id:run})).ok,false,missingAttempt);
  }
  missingAttempt='';
  assert.equal((await client.comparison(deployment,{action:'progress',id:run})).ok,true);
  const detail={action:'result',id:run,runId:key,before:null};
  const analysis={action:'analysis',id:run,cursor:null};
  const body={root_id:firstSession,run_id:key,snapshot_sha256:plan.snapshot_sha256,
    task_scope:'period report',reason:'accurate',kind:'note'};
  const note={action:'review',id:run,key,body};
  assert.equal((await client.comparison(deployment,note)).ok,false);
  assert.equal((await client.comparison(deployment,analysis)).ok,true);
  assert.equal((await client.comparison(deployment,{...note,body:{...body,kind:'choice'}})).ok,false);
  assert.equal((await client.comparison(deployment,{...note,body:{...body,root_id:otherSession}})).ok,false);
  assert.equal((await client.comparison(deployment,note)).ok,true);
  assert.equal((await client.comparison(deployment,detail)).ok,true);
  assert.equal((await client.comparison(deployment,{...detail,runId:revision})).ok,false);
  assert.equal((await client.comparison(deployment,{...detail,before:3})).ok,false);
  const priorWrites=posted.length;
  assert.equal((await client.list()).ok,true);
  assert.deepEqual(await client.comparison(deployment,{action:'read',id:run}),{ok:true,comparison:saved});
  assert.equal((await client.comparison(deployment,detail)).ok,false);
  assert.equal((await client.comparison(deployment,{action:'progress',id:run})).ok,true);
  assert.equal((await client.comparison(deployment,detail)).ok,true);
  assert.equal((await client.comparison(deployment,note)).ok,false);
  assert.equal(posted.length,priorWrites);
  const viewer=new DesktopWorkbench(origin,'fixture-reader',Date.now()+60_000,transport,build);
  assert.equal((await viewer.comparison('',{action:'read',id:run})).ok,false);
  assert.equal((await viewer.comparison('',{action:'directory',cursor:null})).ok,true);
  assert.equal((await viewer.comparison('',{action:'read',id:run})).ok,true);
  assert.equal((await viewer.comparison('',detail)).ok,false);
  assert.equal((await viewer.comparison('',{action:'progress',id:run})).ok,true);
  assert.equal((await viewer.artifacts(key)).ok,false);
  assert.equal((await viewer.comparison('',detail)).ok,true);
  const files=await viewer.artifacts(key);
  assert.ok(files.ok && files.artifacts[0]?.name==='report.txt' && files.artifacts[0].runId===key);
  canReadFiles=false;
  assert.deepEqual(await viewer.artifacts(key),{ok:false,error:'access_denied'});
  delegated=true;
  const shared=await viewer.comparison('',{action:'progress',id:run});
  assert.ok(shared.ok && 'progress' in shared && shared.progress.can_delegate_stop && !shared.progress.can_control);
  const cancel={action:'cancel',snapshot_sha256:plan.snapshot_sha256,root_id:otherSession,administrator_reason:'maintenance'};
  assert.equal((await viewer.comparison('',{...command,body:{...command.body,administrator_reason:'maintenance'}})).ok,false);
  assert.equal((await viewer.comparison('',{...command,body:cancel})).ok,true);
  assert.deepEqual(posted.at(-1),cancel);
  delegated=false;
  await viewer.comparison('',{action:'progress',id:run});
  assert.equal((await viewer.comparison('',preview)).ok,false);
  const publish={action:'publish',id:run,key,rootId:otherSession,name:preset.source.name,previousId:null};
  assert.equal((await viewer.comparison('',publish)).ok,false);
  assert.equal((await viewer.comparison('',{action:'presets',id:run,cursor:null})).ok,true);
  assert.deepEqual(await viewer.comparison('',publish),{ok:true,published:preset});
  assert.equal((await viewer.comparison('',analysis)).ok,true);
  assert.equal((await viewer.comparison('',note)).ok,true);
  const download={action:'export',id:run};
  assert.deepEqual(await viewer.comparison('',download,async()=>undefined),{ok:true,exported:false});
  assert.equal(reports,0);
  const tmp=mkdtempSync(resolve(tmpdir(),'harniqo-report-'));
  try {
    const output=resolve(tmp,'report.json');
    assert.deepEqual(await viewer.comparison('',download,async()=>output),{ok:true,exported:true});
    assert.deepEqual(JSON.parse(readFileSync(output,'utf8')),report);
    // The export can be newer than a pending row, but must agree with a completed detail.
    const completed=report.items[0]!;
    const unsafe=resolve(tmp,'inconsistent.json');
    const withoutAnalysis=new DesktopWorkbench(origin,'fixture-reader',Date.now()+60_000,transport,build);
    for(const req of [{action:'directory',cursor:null},{action:'read',id:run},{action:'progress',id:run},detail])
      assert.equal((await withoutAnalysis.comparison('',req)).ok,true);
    report.items[0]={...completed,metrics:{...first,tool_completions:0}};
    assert.deepEqual(await withoutAnalysis.comparison('',download,async()=>unsafe),{ok:false,error:'invalid_workbench_response'});
    assert.throws(()=>readFileSync(unsafe),{code:'ENOENT'});
    report.items[0]=completed;
    for(const change of [{state:'failed' as const},{attempt_id:org},{output_sha256:null},
      {artifacts_sha256:plan.input_sha256},{artifact_count:0},{notes:0}]) {
      report.items[0]={...completed,...change};
      const result=await viewer.comparison('',download,async()=>unsafe);
      assert.deepEqual(result,{ok:false,error:'invalid_workbench_response'},Object.keys(change)[0]);
      assert.throws(()=>readFileSync(unsafe),{code:'ENOENT'});
    }
    report.items[0]=completed;
    const cancelled=report.items[1]!;
    for(const change of [{choices:1},{state:'succeeded' as const},{run_id:key},{attempt_id:revision}]) {
      report.items[1]={...cancelled,...change};
      assert.deepEqual(await viewer.comparison('',download,async()=>unsafe),{ok:false,error:'invalid_workbench_response'});
      assert.throws(()=>readFileSync(unsafe),{code:'ENOENT'});
    }
    report.items[1]=cancelled;
    // A bill can arrive after the candidate was opened. Once seen, settled
    // amounts and references must agree with the exported summary.
    const billed={...first,total_tokens:70,billing:'settled' as const,
      model_cost:{precision:'actual' as const,amount:'0.000000000001',currency:'CNY',settlement_id:org},
      environment_cost:{precision:'actual' as const,amount:'0',currency:'CNY',settlement_id:org}};
    completed.metrics=billed;
    assert.deepEqual(await viewer.comparison('',download,async()=>resolve(tmp,'late.json')),{ok:true,exported:true});
    measured.metrics[0]=billed;
    assert.equal((await viewer.comparison('',analysis)).ok,true);
    measured.metrics[0]=first;
    assert.deepEqual(await viewer.comparison('',analysis),{ok:false,error:'invalid_workbench_response'});
    measured.metrics[0]=billed;
    for(const metrics of [null,first,{...billed,model_cost:{...billed.model_cost,amount:'0'}},
      {...billed,environment_cost:{...billed.environment_cost,settlement_id:run}},
      {...billed,total_tokens:69},{...billed,total_tokens:null},{...billed,decisions:0},{...billed,answers:null},{...billed,input_tokens:29},
      {...billed,tool_starts:0},{...billed,tool_failures:0},{...billed,execution_ms:123}]) {
      report.items[0]={...completed,metrics};
      assert.deepEqual(await viewer.comparison('',download,async()=>unsafe),{ok:false,error:'invalid_workbench_response'});
      assert.throws(()=>readFileSync(unsafe),{code:'ENOENT'});
    }
    report.items[0]={...completed,metrics:{...billed,events_pruned:true,tool_starts:0,tool_completions:0,tool_failures:0}};
    assert.deepEqual(await viewer.comparison('',download,async()=>resolve(tmp,'pruned.json')),{ok:true,exported:true});
    const corrected={...billed,
      model_cost:{...billed.model_cost,settlement_id:project,amount:'0.24'},
      environment_cost:{...billed.environment_cost,settlement_id:project}};
    report.items[0]={...completed,metrics:corrected};
    assert.deepEqual(await viewer.comparison('',download,async()=>unsafe),{ok:false,error:'invalid_workbench_response'});
    assert.throws(()=>readFileSync(unsafe),{code:'ENOENT'});
    measured.metrics[0]={...billed,model_cost:corrected.model_cost};
    assert.deepEqual(await viewer.comparison('',analysis),{ok:false,error:'invalid_workbench_response'});
    measured.metrics[0]={...billed,model_cost:{...billed.model_cost,amount:'0.24'}};
    assert.deepEqual(await viewer.comparison('',analysis),{ok:false,error:'invalid_workbench_response'});
    measured.metrics[0]=corrected;
    assert.deepEqual(await viewer.comparison('',analysis),{ok:true,analysis:measured});
    assert.deepEqual(await viewer.comparison('',download,async()=>resolve(tmp,'corrected.json')),{ok:true,exported:true});
    // One choice on each page. Re-reading the first receipt must not count it twice.
    const observed={id:project,created_at:saved.created_at,author_id:org,comparison_id:run,
      review:{...body,kind:'choice' as const}};
    measured.items=[observed];
    measured.next_cursor=project;
    assert.equal((await viewer.comparison('',analysis)).ok,true);
    assert.equal((await viewer.comparison('',analysis)).ok,true);
    measured.items=[{...observed,id:deployment}];
    measured.next_cursor=null;
    assert.equal((await viewer.comparison('',{...analysis,cursor:project})).ok,true);
    report.items[0]!.choices=1;
    assert.deepEqual(await viewer.comparison('',download,async()=>unsafe),{ok:false,error:'invalid_workbench_response'},
      'summary omitted a choice already read on another page');
    assert.throws(()=>readFileSync(unsafe),{code:'ENOENT'});
    report.items[0]!.choices=2;
    assert.deepEqual(await viewer.comparison('',download,async()=>resolve(tmp,'choices.json')),{ok:true,exported:true});
    measured.items=[{...observed,review:{...observed.review,kind:'note'}}];
    assert.deepEqual(await viewer.comparison('',analysis),{ok:false,error:'invalid_workbench_response'});
    measured.items=[];
    corrupt=true;
    assert.equal((await viewer.comparison('',download,async()=>resolve(tmp,'unsafe.json'))).ok,false);
    assert.throws(()=>readFileSync(resolve(tmp,'unsafe.json')),{code:'ENOENT'});
    corrupt=false;
  } finally {rmSync(tmp,{recursive:true,force:true});}
  const derive={action:'derive',kind:'copy',id:run,key,digest:plan.snapshot_sha256};
  assert.equal((await viewer.comparison('',derive)).ok,false);
  const copy={action:'copyPreview',id:run,prompt:draft.prompt,concurrency:1};
  const {snapshot_sha256:_,...otherInput}={...plan,input_sha256:'b'.repeat(64)};
  alteredPlan={...otherInput,snapshot_sha256:fixtureDigest(otherInput)};
  assert.deepEqual(await viewer.comparison('',copy),{ok:false,error:'invalid_workbench_response'});
  assert.equal((await viewer.comparison('',{...derive,digest:alteredPlan.snapshot_sha256})).ok,false);
  alteredPlan=structuredClone(plan);
  alteredPlan.candidates[1]!.required_capabilities=['tool_approval'];
  sealComparison(alteredPlan);
  assert.deepEqual(await viewer.comparison('',copy),{ok:false,error:'invalid_workbench_response'});
  assert.equal((await viewer.comparison('',{...derive,digest:alteredPlan.snapshot_sha256})).ok,false);
  alteredPlan=undefined;
  assert.equal((await viewer.comparison('',copy)).ok,true);
  corrupt=true;
  assert.equal((await viewer.comparison('',derive)).ok,false);
  corrupt=false;
  const source={comparison_id:run,snapshot_sha256:plan.snapshot_sha256};
  assert.deepEqual(await viewer.comparison('',derive),{ok:true,comparison:{...saved,id:key,origin:{...source,kind:'copy'}}});
  assert.equal((await viewer.comparison('',{...derive,kind:'rerun'})).ok,false);
  assert.equal((await viewer.comparison('',{action:'read',id:run})).ok,true);
  assert.equal((await viewer.comparison('',{action:'progress',id:run})).ok,true);
  assert.deepEqual(await viewer.comparison('',{...derive,kind:'rerun'}),
    {ok:true,comparison:{...saved,id:key,origin:{...source,kind:'rerun'}}});
  const pinned={...preview,presetId:revision};
  assert.equal((await viewer.list()).ok,true);
  assert.equal((await viewer.comparison(deployment,pinned)).ok,false);
  assert.equal((await viewer.comparison(deployment,{action:'presets',cursor:null})).ok,true);
  assert.equal((await viewer.comparison(deployment,pinned)).ok,true);
  assert.equal((await viewer.comparison(deployment,save)).ok,false);
  assert.deepEqual(await viewer.comparison(deployment,{...save,presetId:revision}),
    {ok:true,comparison:{...saved,id:key,origin:{...source,kind:'preset',preset_id:revision}}});
  corrupt=true;
  assert.equal((await client.comparison(deployment,note)).ok,false);
  assert.equal((await client.comparison(deployment,analysis)).ok,false);
  assert.equal((await client.comparison(deployment,detail)).ok,false);
  assert.equal((await client.comparison(deployment,{action:'progress',id:run})).ok,false);
  assert.equal((await client.comparison(deployment,save)).ok,false);
  assert.equal((await client.comparison(deployment,preview)).ok,false);
  assert.equal((await client.comparison(deployment,save)).ok,false);
});

test('runtime catalog binds capabilities to evidence, target revision and the submitted command',async()=>{
  const cases=JSON.parse(readFileSync(resolve(__dirname,'../../../../packages/contracts/fixtures/cases.json'),'utf8')).cases;
  const release:RuntimeRelease=cases.find((c:{id:string})=>c.id==='valid-RuntimeRelease').instance;
  const details={deployment_revision_id:revision,required_capabilities:['new_session'],missing:[],release};
  let posts=0;
  const transport:typeof fetch=async(input,init)=>{
    const path=new URL(String(input)).pathname;
    if (path==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if (path==='/v1/workbench/deployments') return Response.json({deployments:[{id:deployment,name:'Hermes',harness:'hermes',
      organization_id:org,project_id:project,session_id:firstSession,configuration_revision_id:revision,
      deployment_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision}]});
    if (path==='/v1/workbench/harness-releases') return Response.json({releases:[release],next_cursor:null,configuration_schema_json:'{}'});
    const session='/v1/organizations/'+org+'/projects/'+project+'/sessions/'+firstSession;
    if (path===session+'/capabilities') return Response.json(details);
    assert.equal(path,session+'/runs');
    assert.deepEqual(JSON.parse(String(init?.body)).required_capabilities,['new_session','tool_approval']);
    posts++;
    return Response.json({run_id:run,initial_state:'accepted'},{status:202});
  };
  const client=new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,transport,build);
  assert.equal((await client.list()).ok,true);
  assert.deepEqual(await client.runtimeReleases(undefined),{ok:true,releases:[release],schema:'{}',nextCursor:null});
  assert.deepEqual(await client.sessionCapabilities(deployment,firstSession),{ok:true,capabilities:details});
  details.deployment_revision_id=otherSession;
  assert.deepEqual(await client.sessionCapabilities(deployment,firstSession),{ok:false,error:'invalid_workbench_response'});
  release.features.new_session.evidence_ids=[otherSession];
  assert.deepEqual(await client.runtimeReleases(undefined),{ok:false,error:'invalid_workbench_response'});
  assert.equal((await client.start(deployment,'test',key,[],firstSession,false,['tool_approval','new_session'])).ok,true);
  assert.deepEqual(await client.start(deployment,'test',key,[],firstSession,false,['new_session']),{ok:false,error:'idempotency_conflict'});
  assert.equal(posts,1);
});

for (const harness of ['hermes','plugin-lab-new'] as const) test(harness+' an ambiguous submit looks up its original receipt after refresh and reads the persisted reply', async () => {
  let session = firstSession;
  let posts = 0;
  let lookups = 0;
  const projectPath = `/v1/organizations/${org}/projects/${project}`;
  const sessionPath = `${projectPath}/sessions/${firstSession}`;
  const runPath = `${projectPath}/runs/${run}`;
  const transport: typeof fetch = async (input, init) => {
    const target = new URL(String(input));
    assert.equal(target.origin, origin);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'error');
    switch (target.pathname) {
      case '/v1/handshakes':
        assert.equal(init?.method, 'POST');
        return Response.json({ platform_id: org, platform_epoch: revision,
          ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
      case '/v1/workbench/deployments':
        return Response.json({ deployments: [{ id: deployment, name: harness, harness,
          organization_id: org, project_id: project, session_id: session, configuration_revision_id: revision,
          deployment_revision_id: revision, input_snapshot_id: revision, budget_policy_id: revision }] });
      case sessionPath + '/runs':
        posts++;
        assert.equal(new Headers(init?.headers).get('idempotency-key'), key);
        assert.equal(init?.method, 'POST');
        assert.equal(JSON.parse(String(init?.body)).prompt, 'fixture instruction');
        throw new TypeError('connection lost after server acceptance');
      case sessionPath + '/run-submissions:lookup':
        lookups++;
        assert.equal(new Headers(init?.headers).get('idempotency-key'), key);
        return Response.json({ run_id: run, initial_state: 'accepted' });
      case runPath:
        return Response.json({ last_seq: 3, run: { id: run, revision: 6, state: 'succeeded', session_id: firstSession,
          scope: { organization_id: org, project_id: project }, deployment_revision_id: revision } });
      case runPath + '/events':
        assert.equal(target.searchParams.get('after'), '0');
        return Response.json({ run_id: run, next_after: 3, has_more: false, events: [
          { run_id: run, seq: 1 }, { run_id: run, seq: 2, source: { run_id: run, type: 'text.delta', payload: { text: harness+' reply' } } },
          { run_id: run, seq: 3 },
        ] });
      default:
        assert.fail('unexpected business route');
    }
  };
  const guard = new SmokeSubmissions();
  const workspace = new DesktopWorkbench(origin, 'fixture-token', Date.now() + 60_000, guard.observe(transport), build);
  assert.deepEqual(await workspace.list(), { ok: true, deployments: [{ id: deployment, name: harness, harness, sessionId:firstSession, organizationId:org, projectId:project }] });
  guard.allowTurn();
  assert.deepEqual(await workspace.start(deployment, 'fixture instruction', key), { ok: false, error: 'business_unavailable' });
  session = otherSession;
  assert.equal((await workspace.list()).ok, true);
  assert.deepEqual(await workspace.start(deployment, 'stale', crypto.randomUUID(), [], firstSession),
    {ok:false,error:'deployment_changed'});
  assert.deepEqual(await workspace.start(deployment, 'fixture instruction', key, [], otherSession),
    {ok:false,error:'idempotency_conflict'});
  assert.deepEqual(await workspace.start(deployment, 'fixture instruction', key, [], firstSession), {
    ok: true, run: { id: run, deploymentId: deployment, state: 'accepted' },
  });
  assert.deepEqual(await workspace.read(run), {
    ok: true, run: { id: run, deploymentId: deployment, revision: 6, state: 'succeeded', reply: harness+' reply' },
  });
  assert.equal(guard.count(), 1);
  assert.equal(posts, 1);
  assert.equal(lookups, 1);
});

test('late deployment directory cannot reopen a paused target or erase a newly available peer', async t => {
  let announce!: () => void, resume!: () => void;
  const ready = new Promise<void>(resolve=>{ announce=resolve; });
  const release = new Promise<void>(resolve=>{ resume=resolve; });
  const target = {id:deployment,name:'Hermes',harness:'hermes',organization_id:org,project_id:project,
    session_id:firstSession,configuration_revision_id:revision,deployment_revision_id:revision,
    input_snapshot_id:revision,budget_policy_id:revision,can_submit:true};
  const peer = {...target,id:otherSession,name:'OpenCode',harness:'opencode',session_id:key};
  const posts: string[] = [];
  let reads = 0;
  const transport: typeof fetch = async (url,init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if (path === '/v1/workbench/deployments') {
      if (++reads === 1) {
        announce();
        await release;
        return Response.json({deployments:[target]});
      }
      return Response.json({deployments:[{...target,can_submit:false},peer]});
    }
    if (init?.method === 'POST' && path.endsWith('/runs')) {
      posts.push(path);
      return Response.json({run_id:run,initial_state:'accepted'},{status:202});
    }
    assert.fail('unexpected request');
  };
  const client = new DesktopWorkbench(origin,'fixture',Date.now()+60_000,transport,build);
  t.after(()=>client.close());
  const prior = client.list();
  await ready;
  const fresh = await client.list();
  assert.ok(fresh.ok && fresh.deployments.length === 2);
  resume();
  const late = await prior;
  const paused = await client.start(deployment,'do not submit',key,[],firstSession);
  const active = await client.start(peer.id,'submit once',revision,[],peer.session_id);
  assert.deepEqual(posts,['/v1/organizations/'+org+'/projects/'+project+'/sessions/'+peer.session_id+'/runs']);
  assert.deepEqual(paused,{ok:false,error:'deployment_changed'});
  assert.ok(active.ok && active.run.deploymentId === peer.id);
  assert.deepEqual(late,{ok:false,error:'deployment_changed'});
});

test('business access tokens are never used on an HTTP origin or after sign-out', async () => {
  const transport: typeof fetch = async () => assert.fail('must not send credentials');
  const untrusted = new DesktopWorkbench('http://platform.example.invalid:10050', 'fixture-token', Date.now() + 60_000, transport, build);
  assert.deepEqual(await untrusted.list(), { ok: false, error: 'api_origin_required' });
  const workspace = new DesktopWorkbench(origin, 'fixture-token', Date.now() + 60_000, transport, build);
  workspace.close();
  assert.deepEqual(await workspace.list(), { ok: false, error: 'sign_in_required' });
});

test('a fresh desktop reads authorized history and resumes a reply from its last validated page', async () => {
  const projectPath = `/v1/organizations/${org}/projects/${project}`;
  const sessionPath = `${projectPath}/sessions/${firstSession}`;
  const historicRevision = 'cc59f53d-1d9e-4f8a-ad26-26e7e19ac30a';
  const summary = {model:'prior-model',memory_policy:'disabled',
    skills:[{name:'prior-skill',version:'1.2.3',sha256:'a'.repeat(64)}],
    mcp:[{installation_id:key,name:'reports',version:'1.0',manifest_sha256:'b'.repeat(64),tools:['lookup']}],
    tool_policy:{read_inputs:true,clarify:false,write_output:'approval'}};
  let details:unknown=summary;
  const offsets: string[] = [];
  let drop = true;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
    if (url.pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: revision,
      ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    assert.equal(init?.method, undefined, 'history must not submit a command');
    switch (url.pathname) {
      case '/v1/workbench/deployments':
        assert.equal(url.searchParams.get('include_history'), 'true');
        return Response.json({ deployments: [{ id: deployment, name: 'Hermes', harness: 'hermes',
          organization_id: org, project_id: project, session_id: firstSession, configuration_revision_id: revision,
          deployment_revision_id: revision, input_snapshot_id: revision, budget_policy_id: revision, can_submit: false, has_previous_sessions: true }] });
      case `${sessionPath}/runs`:
        assert.equal(url.searchParams.get('include_deployment_history'), 'true');
        return Response.json({ runs: [{ id: run, state: 'succeeded', accepted_at: '2026-11-25T08:39:33.643Z',
          session_id: otherSession, deployment_revision_id: historicRevision, prompt_preview: 'Original instruction' }], next_cursor: null });
      case `${projectPath}/runs/${run}`:
        assert.equal(url.searchParams.get('include_prompt'), 'true');
        return Response.json({ prompt: 'Original instruction', last_seq: 5, run: { id: run, revision: 6, state: 'succeeded', session_id: otherSession, configuration_summary: details, configuration_revision_id: key, configuration_sha256: 'c'.repeat(64),
          scope: { organization_id: org, project_id: project }, deployment_revision_id: historicRevision } });
      case `${projectPath}/runs/${run}/events`: {
        const after = url.searchParams.get('after')!;
        offsets.push(after);
        if (after === '4' && drop) { drop = false; throw new TypeError('connection lost before next page'); }
        const events = after === '0' ? [{ seq: 1 }, { seq: 2 }, { seq: 3 },
          { seq: 4, source: { run_id: run, type: 'text.delta', payload: { text: 'original ' } } }] :
          [{ seq: 5, source: { run_id: run, type: 'text.delta', payload: { text: 'reply' } } }];
        return Response.json({ run_id: run, next_after: events.at(-1)!.seq, has_more: after === '0',
          events: events.map(event => ({ ...event, run_id: run })) });
      }
      default: assert.fail('unexpected business route');
    }
  };
  const workspace = new DesktopWorkbench(origin, 'fixture-token', Date.now() + 60_000, transport, build);
  assert.deepEqual(await workspace.read(run), { ok: false, error: 'invalid_workbench_input' });
  assert.deepEqual(await workspace.list(), { ok: true, deployments: [{ id: deployment, name: 'Hermes', harness: 'hermes', sessionId:firstSession, organizationId:org, projectId:project, canSubmit: false }] });
  assert.deepEqual(await workspace.history(deployment, undefined), { ok: true,
    runs: [{ id: run, sessionId:otherSession, state: 'succeeded', acceptedAt: '2026-11-25T08:39:33.643Z', promptPreview: 'Original instruction' }], nextCursor: null });
  assert.deepEqual(await workspace.start(deployment, 'unexpected', key), { ok: false, error: 'deployment_changed' });
  assert.deepEqual(await workspace.read(run), { ok: false, error: 'business_unavailable' });
  assert.deepEqual(await workspace.read(run), { ok: true,
    run: { id: run, deploymentId: deployment, revision: 6, state: 'succeeded', prompt: 'Original instruction', reply: 'original reply',
      configuration: {revisionId: key, deploymentRevisionId: historicRevision, sha256: 'c'.repeat(64),summary} } });
  assert.deepEqual(offsets, ['0', '4', '4']);
  for (details of [{...summary,secret_ref:key},{...summary,tool_policy:undefined},
    {...summary,model:'https://private.invalid'}, {...summary,memory_policy:'invalid'}]) {
    assert.deepEqual(await workspace.read(run),{ok:false,error:'invalid_workbench_response'});
  }
  details=undefined;
  const legacy=await workspace.read(run);
  assert.ok(legacy.ok);
  assert.deepEqual(legacy.run.configuration,{revisionId:key,deploymentRevisionId:historicRevision,sha256:'c'.repeat(64)});
});

function completedSnapshot(last = 5, runRevision = 6) {
  return { prompt: 'Original instruction', last_seq: last, run: { id: run, revision: runRevision,
    state: 'succeeded', session_id: firstSession, scope: { organization_id: org, project_id: project },
    deployment_revision_id: revision } };
}

async function replyRecoveryFixture(options: {
  last?: number;
  expiredAfter?: number;
  removed?: () => boolean;
  singleEventPages?: boolean;
  chunks?: string[];
  expiredResponse?: () => Response;
  outputResponse?: () => Response;
}) {
  const last = options.last ?? 5;
  const calls = { output: 0, events: [] as number[] };
  const workspace = new DesktopWorkbench(origin, 'fixture-token', Date.now() + 60_000, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
    assert.ok(init?.signal);
    if (url.pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: revision,
      ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    assert.equal(init?.method, undefined, 'recovery is read-only');
    if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [{
      id: deployment, name: 'Hermes', harness: 'hermes', organization_id: org, project_id: project,
      session_id: firstSession, configuration_revision_id: revision, deployment_revision_id: revision,
      input_snapshot_id: revision, budget_policy_id: revision, can_submit: false,
    }] });
    if (url.pathname.endsWith(`/sessions/${firstSession}/runs`)) return Response.json({ runs: [{
      id: run, state: 'succeeded', accepted_at: '2026-12-10T00:00:00Z', deployment_revision_id: revision,
      prompt_preview: 'Original instruction',
    }], next_cursor: null });
    if (url.pathname.endsWith(`/runs/${run}`)) {
      assert.equal(url.searchParams.get('include_prompt'), 'true');
      if(options.removed?.()) return Response.json({...completedSnapshot(last,7),history_removed:true,
        prompt:'〔运行历史已清理〕',events_pruned_through:last});
      if (url.searchParams.get('include_output') !== 'true') return Response.json(completedSnapshot(last));
      calls.output++;
      assert.equal(calls.output, 1, 'one read must never loop through output snapshots');
      return options.outputResponse?.() ?? Response.json({ ...completedSnapshot(last, 7),
        output: { text: 'original complete reply', through_seq: last } });
    }
    assert.ok(url.pathname.endsWith(`/runs/${run}/events`));
    const after = Number(url.searchParams.get('after'));
    calls.events.push(after);
    if (after === (options.expiredAfter ?? 0)) return options.expiredResponse?.()
      ?? Response.json({ code: 'CURSOR_EXPIRED', retry_class: 'after_reconciliation' }, { status: 410 });
    const count = options.singleEventPages ? 1 : Math.min(4, last - after);
    const next = after + count;
    return Response.json({ run_id: run, next_after: next, has_more: next < last,
      events: Array.from({ length: count }, (_, i) => ({ run_id: run, seq: after + i + 1,
        ...(options.chunks || i === count - 1 ? { source: { run_id: run, type: 'text.delta',
          payload: { text: options.chunks ? options.chunks[after+i] : 'original ' } } } : {}),
      })) });
  }, build);
  assert.equal((await workspace.list()).ok, true);
  assert.equal((await workspace.history(deployment, undefined)).ok, true);
  return { workspace, calls };
}

test('history removal discards cached replies and ignores late stale snapshots',async()=>{
  let removed=false;
  const {workspace,calls}=await replyRecoveryFixture({removed:()=>removed});
  const before=await workspace.read(run);
  assert.ok(before.ok&&before.run.reply==='original complete reply');
  for(const flag of [true,false]) {
    removed=flag;
    const after=await workspace.read(run);
    assert.ok(after.ok&&after.run.historyRemoved&&!after.run.reply&&!after.run.recovery);
    assert.equal(after.run.prompt,'〔运行历史已清理〕');
    if(removed) assert.deepEqual(await workspace.follow(run,crypto.randomUUID()),after);
  }
  assert.deepEqual(calls,{output:1,events:[0]});
  workspace.close();
});

test('expired history replaces partial text with one complete snapshot and caches the recovered cursor', async () => {
  for (const expiredAfter of [0, 4]) {
    const { workspace, calls } = await replyRecoveryFixture({ expiredAfter });
    const expected = { ok: true, run: { id: run, deploymentId: deployment, revision: 7, state: 'succeeded',
      prompt: 'Original instruction', reply: 'original complete reply' } };
    assert.deepEqual(await workspace.read(run), expected);
    assert.deepEqual(await workspace.read(run), expected, 'repeated reads must not append cached text again');
    assert.deepEqual(calls, { output: 1, events: expiredAfter === 0 ? [0] : [0, 4] });
    workspace.close();
  }
});

test('recovery rejects missing projections and mismatched snapshot identity, revision or cursor without retrying', async t => {
  const good = () => ({ ...completedSnapshot(), output: { text: 'reply', through_seq: 5 } });
  const invalid: [string, () => unknown][] = [
    ['missing output', () => completedSnapshot()],
    ['wrong organization', () => { const value = good(); value.run.scope.organization_id = project; return value; }],
    ['wrong project', () => { const value = good(); value.run.scope.project_id = org; return value; }],
    ['wrong session', () => { const value = good(); value.run.session_id = otherSession; return value; }],
    ['wrong deployment revision', () => { const value = good(); value.run.deployment_revision_id = key; return value; }],
    ['wrong Run', () => { const value = good(); value.run.id = key; return value; }],
    ['nonterminal Run', () => { const value = good(); value.run.state = 'running'; return value; }],
    ['revision regression', () => { const value = good(); value.run.revision = 5; return value; }],
    ['cursor regression', () => { const value = good(); value.last_seq = value.output.through_seq = 4; return value; }],
    ['unsafe cursor', () => { const value = good(); value.last_seq = value.output.through_seq = Number.MAX_SAFE_INTEGER + 1; return value; }],
    ['output cursor mismatch', () => { const value = good(); value.output.through_seq = 4; return value; }],
    ['oversize output', () => { const value = good(); value.output.text = 'a'.repeat(256 * 1024 + 1); return value; }],
  ];
  for (const [name, value] of invalid) await t.test(name, async () => {
    const { workspace, calls } = await replyRecoveryFixture({ outputResponse: () => Response.json(value()) });
    assert.deepEqual(await workspace.read(run), { ok: false, error: 'invalid_workbench_response' });
    assert.deepEqual(calls, { output: 1, events: [0] });
    workspace.close();
  });
  await t.test('read authorization revoked', async () => {
    const { workspace, calls } = await replyRecoveryFixture({ outputResponse: () => new Response(null, { status: 403 }) });
    assert.deepEqual(await workspace.read(run), { ok: false, error: 'access_denied' });
    assert.deepEqual(calls, { output: 1, events: [0] });
    workspace.close();
  });
  await t.test('an unrelated 410 does not trigger reconciliation', async () => {
    const { workspace, calls } = await replyRecoveryFixture({ expiredResponse: () =>
      Response.json({ code: 'CURSOR_EXPIRED', retry_class: 'automatic' }, { status: 410 }) });
    assert.deepEqual(await workspace.read(run), { ok: false, error: 'business_unavailable' });
    assert.deepEqual(calls, { output: 0, events: [0] });
    workspace.close();
  });
});

test('paged replies count Unicode code points across pages and enforce both event and reply bounds', async () => {
  const chunks = [...Array<string>(16).fill('\u{20bb7}'.repeat(16_000)), '文'.repeat(6144)];
  const { workspace, calls } = await replyRecoveryFixture({ chunks, last: chunks.length, expiredAfter: -1 });
  const read = await workspace.read(run);
  assert.ok(read.ok, read.ok ? '' : read.error);
  assert.ok(read.run.reply === chunks.join(''));
  assert.deepEqual(calls, { events: [0, 4, 8, 12, 16], output: 0 });
  workspace.close();

  for (const invalid of [[...chunks,'末'], ['\u{20bb7}'.repeat(65_537)], ['x'.repeat(65_537)]]) {
    const bad = await replyRecoveryFixture({ chunks: invalid, last: invalid.length, expiredAfter: -1 });
    assert.deepEqual(await bad.workspace.read(run), { ok: false, error: 'invalid_workbench_response' });
    bad.workspace.close();
  }
});

test('large history and short event pages use a bounded snapshot recovery', async () => {
  const large = await replyRecoveryFixture({ last: 1_000_000 });
  const result = await large.workspace.read(run);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.run.reply, 'original complete reply');
  assert.deepEqual(large.calls, { output: 1, events: [] });
  assert.deepEqual(await large.workspace.read(run), result);
  large.workspace.close();

  const paged = await replyRecoveryFixture({ last: 300, expiredAfter: -1, singleEventPages: true });
  const pagedResult = await paged.workspace.read(run);
  assert.equal(pagedResult.ok, true);
  if (pagedResult.ok) assert.equal(pagedResult.run.reply, 'original complete reply');
  assert.equal(paged.calls.events.length, 256);
  assert.equal(paged.calls.output, 1);
  paged.workspace.close();
});


test('stopping a restored run retries the original command after a lost receipt without submitting a new run', async () => {
  const projectPath = `/v1/organizations/${org}/projects/${project}`;
  const runPath = `${projectPath}/runs/${run}`;
  const sent: { key: string | null; body: unknown }[] = [];
  let canStop = true;
  let drop = true;
  let runRevision = 4;
  let receiptState = 'stopping';
  let confirmed = false;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
    if (url.pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: revision,
      ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [{
      id: deployment, name: 'Hermes', harness: 'hermes', organization_id: org, project_id: project,
      session_id: firstSession, configuration_revision_id: revision, deployment_revision_id: revision,
      input_snapshot_id: revision, budget_policy_id: revision, can_submit: false, can_stop: canStop,
    }] });
    if (url.pathname === `${projectPath}/sessions/${firstSession}/runs`) {
      assert.notEqual(init?.method, 'POST', 'recovering a stop never submits a new Run');
      return Response.json({ runs: [{ id: run, state: 'running', accepted_at: '2026-12-10T00:00:00Z',
        deployment_revision_id: revision, prompt_preview: 'already running' }], next_cursor: null });
    }
    if (url.pathname === runPath) return Response.json({ run: { id: run, revision: runRevision,
      state: 'running', session_id: firstSession, scope: { organization_id: org, project_id: project },
      deployment_revision_id: revision } });
    if (url.pathname === `${runPath}/stop`) {
      assert.equal(init?.method, 'POST');
      sent.push({ key: new Headers(init?.headers).get('idempotency-key'), body: JSON.parse(String(init?.body)) });
      if (drop) { drop = false; throw new TypeError('receipt lost after acceptance'); }
      return Response.json({ run_id: run, command_id: key, state: receiptState, stop_confirmed: confirmed }, { status: 202 });
    }
    assert.fail('unexpected business route');
  };
  const workspace = new DesktopWorkbench(origin, 'fixture-token', Date.now() + 60_000, transport, build);
  assert.equal((await workspace.list()).ok, true);
  assert.equal((await workspace.history(deployment, undefined)).ok, true);
  assert.equal((await workspace.read(run)).ok, true);
  assert.deepEqual(await workspace.stop(run, 4, key), { ok: false, error: 'business_unavailable' });
  runRevision = 5;
  assert.equal((await workspace.read(run)).ok, true);
  assert.deepEqual(await workspace.stop(run, 5, key), { ok: false, error: 'idempotency_conflict' });
  assert.deepEqual(await workspace.stop(run, 4, key), { ok: true,
    receipt: { runId: run, commandId: key, state: 'stopping', stopConfirmed: false } });
  assert.deepEqual(sent, [1, 2].map(() => ({ key, body: { reason: 'user_requested', expected_run_revision: 4 } })));
  const nextKey = 'another-stop-command-0001';
  receiptState = 'cancelled';
  assert.deepEqual(await workspace.stop(run, 5, nextKey), { ok: false, error: 'invalid_workbench_response' },
    'a cancelled response requires actual stop confirmation');
  confirmed = true;
  assert.deepEqual(await workspace.stop(run, 5, nextKey), { ok: true,
    receipt: { runId: run, commandId: key, state: 'cancelled', stopConfirmed: true } });
  canStop = false;
  assert.equal((await workspace.list()).ok, true);
  const attempts = sent.length;
  assert.deepEqual(await workspace.stop(run, 5, 'denied-stop-command-0001'), { ok: false, error: 'access_denied' });
  assert.equal(sent.length, attempts, 'read-only users do not send stop commands');
  workspace.close();
  assert.deepEqual(await workspace.stop(run, 5, key), { ok: false, error: 'sign_in_required' });
});

test('a stale stop revision requires a refreshed snapshot and a new explicit command', async () => {
  const projectPath = `/v1/organizations/${org}/projects/${project}`;
  const runPath = `${projectPath}/runs/${run}`;
  let currentRevision = 8;
  let rejectsRevision = true;
  const requests: unknown[] = [];
  const workspace = new DesktopWorkbench(origin, 'fixture-token', Date.now() + 60_000, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: revision,
      ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [{
      id: deployment, name: 'Hermes', harness: 'hermes', organization_id: org, project_id: project,
      session_id: firstSession, configuration_revision_id: revision, deployment_revision_id: revision,
      input_snapshot_id: revision, budget_policy_id: revision, can_stop: true,
    }] });
    if (url.pathname.endsWith(`/sessions/${firstSession}/runs`)) return Response.json({ runs: [{
      id: run, state: 'running', accepted_at: '2026-12-10T00:00:00Z', deployment_revision_id: revision,
      prompt_preview: 'running',
    }], next_cursor: null });
    if (url.pathname === runPath) return Response.json({ run: { id: run, revision: currentRevision,
      state: 'running', session_id: firstSession, scope: { organization_id: org, project_id: project },
      deployment_revision_id: revision } });
    assert.equal(url.pathname, `${runPath}/stop`);
    requests.push(JSON.parse(String(init?.body)));
    if (rejectsRevision) return Response.json({ code: 'VALIDATION_FAILED' }, { status: 400 });
    return Response.json({ run_id: run, command_id: key, state: 'reconciling', stop_confirmed: false }, { status: 202 });
  }, build);
  await workspace.list();
  await workspace.history(deployment, undefined);
  await workspace.read(run);
  assert.deepEqual(await workspace.stop(run, 8, key), { ok: false, error: 'stop_revision_changed' });
  currentRevision = 9;
  rejectsRevision = false;
  await workspace.read(run);
  assert.deepEqual(await workspace.stop(run, 9, 'new-stop-command-0002'), { ok: true,
    receipt: { runId: run, commandId: key, state: 'reconciling', stopConfirmed: false } });
  assert.deepEqual(requests, [{ reason: 'user_requested', expected_run_revision: 8 },
    { reason: 'user_requested', expected_run_revision: 9 }]);
});

test('a branch keeps its own session across catalog refresh and only submits the selected snapshot explicitly', async () => {
  const scope = '/v1/organizations/'+org+'/projects/'+project;
  const root = { id:deployment, name:'Hermes', harness:'hermes', organization_id:org, project_id:project,
    session_id:firstSession, configuration_revision_id:revision, deployment_revision_id:revision,
    input_snapshot_id:revision, budget_policy_id:revision, can_submit:true, can_upload:true, can_stop:true };
  const second = crypto.randomUUID(), transferId = crypto.randomUUID(), emptyId = crypto.randomUUID();
  const file = {file_object_id:crypto.randomUUID(),filename:'source.txt',size_bytes:1};
  const reference = {session_id:otherSession,source_session_id:firstSession,source_run_id:run,
    source_deployment_id:deployment,created_at:'2026-12-20T01:02:03Z',
    preparation:{state:'ready',diagnostic_code:null,revision:1,preparation_id:second,principal_id:org,
      runtime_instance_id:transferId,deployment_revision_id:revision}};
  const chosen:string[]=[];
  let creates=0, wrongScope=true;
  const transport:typeof fetch = async (input,init)=>{
    const url = new URL(String(input));
    switch (url.pathname) {
      case '/v1/handshakes': return Response.json({platform_id:org,platform_epoch:revision,
        ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
      case '/v1/workbench/deployments': return Response.json({deployments:[root,{...root,id:second,project_id:second}]});
      case scope+'/sessions/'+firstSession+'/runs':
        assert.notEqual(init?.method,'POST');
        return Response.json({runs:[{id:run,state:'succeeded',deployment_revision_id:revision,
          prompt_preview:'source',accepted_at:reference.created_at}],next_cursor:null});
      case scope+'/runs/'+run+'/branch-inputs': return Response.json({id:revision,files:[file]});
      case scope+'/sessions/'+firstSession+'/branches':
        assert.equal(new Headers(init?.headers).get('idempotency-key'),key);
        assert.deepEqual(JSON.parse(String(init?.body)),{source_run_id:run,include_prompt:false,summary:'hand off',file_ids:[file.file_object_id]});
        creates++;
        return Response.json({session_id:otherSession});
      case scope+'/deployments/'+deployment+'/branches':
        return Response.json({branches:[reference],next_cursor:null});
      case scope+'/sessions/'+otherSession+'/branch':
        return Response.json({branch:reference,workspace_id:second,target:{...root,session_id:otherSession,
          project_id:wrongScope?second:project,input_snapshot_id:emptyId},summary:'hand off',source_prompt:null,
          transfer:{id:transferId,files:[file]},has_runs:false});
      case scope+'/sessions/'+otherSession+'/runs':
        if (init?.method!=='POST') {
          assert.equal(url.searchParams.has('include_deployment_history'),false);
          return Response.json({runs:[],next_cursor:null});
        }
        chosen.push(JSON.parse(String(init.body)).input_snapshot_id);
        return Response.json({run_id:crypto.randomUUID(),initial_state:'accepted'},{status:202});
      default: assert.fail('unexpected branch endpoint');
    }
  };
  const workspace=new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,transport,build);
  assert.ok((await workspace.list()).ok);
  assert.ok((await workspace.history(deployment,undefined,firstSession)).ok);
  assert.deepEqual(await workspace.branchInputs(run),{ok:true,files:[{name:file.filename,id:file.file_object_id,sizeBytes:1}]});
  const command={deploymentId:deployment,rootSessionId:firstSession,runId:run,includePrompt:false,summary:'hand off',fileIds:[file.file_object_id]};
  assert.deepEqual(await workspace.createBranch({...command,deploymentId:second},key),{ok:false,error:'deployment_changed'});
  assert.deepEqual(await workspace.createBranch(command,key),{ok:true,sessionId:otherSession});
  assert.equal(creates,1);
  assert.ok((await workspace.listBranches(deployment,undefined)).ok);
  assert.deepEqual(await workspace.readBranch(deployment,otherSession),{ok:false,error:'invalid_workbench_response'});
  assert.deepEqual(await workspace.start(deployment,'wrong',key,[],otherSession),{ok:false,error:'deployment_changed'});
  wrongScope=false;
  assert.ok((await workspace.readBranch(deployment,otherSession)).ok);
  assert.ok((await workspace.list()).ok);
  assert.deepEqual(await workspace.history(deployment,undefined,otherSession),{ok:true,runs:[],nextCursor:null});
  assert.deepEqual(chosen,[]);
  assert.ok((await workspace.start(deployment,'hand off',key,[],otherSession,true)).ok);
  assert.deepEqual(await workspace.start(deployment,'hand off',key,[],otherSession,false),{ok:false,error:'idempotency_conflict'});
  assert.ok((await workspace.start(deployment,'continue',crypto.randomUUID(),[],otherSession)).ok);
  assert.deepEqual(chosen,[transferId,emptyId]);
  workspace.close();
});

// A poll taken before submission may return its waiting page after the receipt.
for (const kind of ['approval', 'question'] as const) {
  for (const arrival of ['during','after']) test(`late ${kind} poll ${arrival} submission cannot restore a waiting action`, async () => {
    const digest = 'f'.repeat(64);
    let releasePage!: () => void, pollStarted!: () => void, releasePost!: () => void, postStarted!: () => void;
    const poll = new Promise<void>(resolve => { pollStarted = resolve; });
    const page = new Promise<void>(resolve => { releasePage = resolve; });
    const post = new Promise<void>(resolve => { postStarted = resolve; });
    const sent = new Promise<void>(resolve => { releasePost = resolve; });
    let posts = 0, reads = 0;
    const transport: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: revision,
        ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
      if (init?.method === 'POST') {
        posts++;
        postStarted();
        if (posts === 1) await sent;
        return Response.json({ interaction_id: key, command_id: otherSession, run_id: run,
          accepted_at: new Date().toISOString(), decision_status: 'accepted' }, { status: 202 });
      }
      if (++reads === 2) { pollStarted(); await page; }
      return Response.json({items:[{delivery:'waiting',takeover:false,request:{
        id:key, run_id:run, scope:{organization_id:org,project_id:project}, attempt_id:firstSession,
        binding:{platform_epoch:revision,lease_generation:7}, revision:1, runtime_instance_id:deployment,
        expires_at:new Date(Date.now()+20_000).toISOString(), state:'pending',
        ...(kind==='approval' ? {tool_name:'harniqo_write_output',action_summary:'发布文件',parameters_sha256:digest}
          : {questions:[{id:otherSession,kind:'select',choices:['A','B'],prompt:'格式'}]}),
      }}]});
    };
    const client = new DesktopWorkbench(origin,'fixture',Date.now()+60_000,transport,build);
    const list = () => kind === 'approval' ? client.listApprovals(undefined) : client.listQuestions(undefined);
    const send = () => kind === 'approval' ? client.respondApproval(key,digest,'deny')
      : client.answerQuestion(key,otherSession,'A','',deployment);
    const expired = {ok:false,error:kind === 'approval' ? 'approval_expired' : 'input_expired'};
    assert.ok((await list()).ok);
    const late = list();
    await poll;
    const receipt = send();
    await post;
    const duplicate = await send();
    if (arrival === 'after') {
      releasePost();
      assert.ok((await receipt).ok);
    }
    releasePage();
    const stale = await late;
    const repeated = await send();
    if (arrival === 'during') {
      releasePost();
      assert.ok((await receipt).ok);
    }
    assert.deepEqual(duplicate,expired);
    assert.deepEqual(stale,expired);
    assert.deepEqual(repeated,expired);
    assert.equal(posts,1);
    client.close();
  });
}

test('lost approval receipt keeps the same key after rereading the same request and decision', async () => {
  const digest='a'.repeat(64), keys:string[]=[];
  let generation=7;
  const transport:typeof fetch=async(input,init)=>{
    const {pathname}=new URL(String(input));
    if(pathname==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(pathname==='/v1/workbench/approvals') return Response.json({items:[{delivery:'waiting',request:{
      id:key,run_id:run,scope:{organization_id:org,project_id:project},attempt_id:firstSession,
      binding:{platform_epoch:revision,lease_generation:generation},revision:1,runtime_instance_id:deployment,
      expires_at:new Date(Date.now()+20_000).toISOString(),state:'pending',
      tool_name:'harniqo_write_output',action_summary:'发布 result.txt',parameters_sha256:digest,
    }}]});
    assert.equal(init?.method,'POST');
    keys.push(new Headers(init.headers).get('idempotency-key')!);
    throw Error('lost receipt');
  };
  for(const decision of ['allow','allow','deny','allow'] as const) {
    if(keys.length===3) generation++;
    const client=new DesktopWorkbench(origin,'fixture',Date.now()+60_000,transport,build);
    const before=keys.length;
    assert.ok((await client.listApprovals(undefined)).ok);
    assert.equal(keys.length,before);
    assert.deepEqual(await client.respondApproval(key,digest,decision),{ok:false,error:'business_unavailable'});
    assert.deepEqual(await client.respondApproval(key,digest,decision),{ok:false,error:'approval_expired'});
    assert.equal(keys.length,before+1);
    client.close();
  }
  assert.match(keys[0]!,/^[A-Za-z0-9._:-]{16,128}$/);
  assert.equal(keys[0],keys[1]);
  assert.equal(new Set(keys).size,3);
});

test('approval IPC only responds to a read, unexpired item and binds the exact decision to its lease and digest', async () => {
  const digest = 'f'.repeat(64);
  const binding = { platform_epoch: revision, lease_generation: 7 };
  let posts = 0;
  let revoked = false;
  const transport: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: revision,
      ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    if (pathname === '/v1/workbench/approvals' && revoked) return Response.json({}, {status:403});
    if (pathname === '/v1/workbench/approvals') return Response.json({ items: [key, otherSession].map(id => ({ delivery: 'waiting', request: {
      id, run_id: run, scope: { organization_id: org, project_id: project }, attempt_id: firstSession, binding,
      revision: 1, runtime_instance_id: deployment, expires_at: new Date(Date.now() + 20_000).toISOString(),
      tool_name: 'harniqo_write_output', action_summary: '发布 result.txt', parameters_sha256: digest, state: 'pending',
    } })) });
    posts++;
    if (posts >= 3) return Response.json({}, {status:403});
    assert.equal(pathname, '/v1/organizations/' + org + '/projects/' + project + '/approvals/' + key + '/responses');
    assert.equal(init?.method, 'POST');
    assert.ok(new Headers(init?.headers).get('idempotency-key'));
    assert.deepEqual(JSON.parse(String(init?.body)), { binding, attempt_id: firstSession, expected_request_revision: 1,
      parameters_sha256: digest, decision: 'allow' });
    if (posts === 2) return Response.json({ code: 'INTERACTION_EXPIRED' }, { status: 410 });
    return Response.json({ interaction_id: key, command_id: otherSession, run_id: run,
      accepted_at: new Date().toISOString(), decision_status: 'accepted' }, { status: 202 });
  };
  const client = new DesktopWorkbench(origin, 'fixture', Date.now() + 60_000, transport, build);
  const expired = { ok: false, error: 'approval_expired' };
  assert.deepEqual(await client.respondApproval(key, digest, 'allow'), expired);
  const page = await client.listApprovals(undefined);
  assert.ok(page.ok && page.items[0]?.runId === run);
  assert.deepEqual(await client.respondApproval(key, '0'.repeat(64), 'allow'), expired);
  assert.deepEqual(await client.respondApproval(key, digest, 'always'), expired);
  assert.deepEqual(await client.respondApproval(key, digest, 'allow'), { ok: true, commandId: otherSession });
  assert.deepEqual(await client.respondApproval(key, digest, 'allow'), expired);
  await client.listApprovals(undefined);
  assert.deepEqual(await client.respondApproval(key, digest, 'allow'), expired);
  assert.equal(posts, 2);
  await client.listApprovals(undefined);
  assert.deepEqual(await client.respondApproval(key, digest, 'allow'), { ok:false, error:'access_denied' });
  assert.deepEqual(await client.respondApproval(otherSession, digest, 'deny'), expired);
  assert.equal(posts, 3);
  assert.ok((await client.listApprovals(undefined)).ok);
  revoked = true;
  assert.deepEqual(await client.listApprovals(undefined), { ok:false, error:'access_denied' });
  assert.deepEqual(await client.respondApproval(otherSession, digest, 'deny'), expired);
  assert.equal(posts, 3);
  client.close();
});

test('question answers stay bound to the selected prompt and reuse the receipt key on transport failure', async () => {
  const binding = { platform_epoch: revision, lease_generation: 7 };
  let posts = 0;
  let live = true;
  let refusal = 0;
  let revoked = false;
  const transport: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: revision,
      ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    if (pathname === '/v1/workbench/input-requests' && revoked) return Response.json({}, {status:403});
    if (pathname === '/v1/workbench/input-requests') return Response.json({ items: [key, firstSession].map(id => ({ delivery: 'waiting', takeover: true, request: {
      id, run_id: run, scope: { organization_id: org, project_id: project }, attempt_id: firstSession, binding,
      revision: 2, runtime_instance_id: deployment, expires_at: new Date(Date.now() + (live ? 20_000 : -10)).toISOString(),
      questions: [{id: otherSession, kind: 'select', choices: ['A','B'], prompt: '格式'}], state: 'pending',
    } })) });
    posts++;
    if (refusal) return Response.json({}, {status:refusal});
    assert.equal(pathname, '/v1/organizations/' + org + '/projects/' + project + '/input-requests/' + key + '/responses');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('idempotency-key'), deployment);
    assert.deepEqual(JSON.parse(String(init?.body)), { binding, attempt_id: firstSession, expected_request_revision: 2,
      answers: [{question_id: otherSession, value: 'A'}], takeover_reason: '交接' });
    if (posts === 1) throw Error('lost response');
    return Response.json({ interaction_id: key, command_id: otherSession, run_id: run,
      accepted_at: new Date().toISOString(), decision_status: 'accepted' }, { status: 202 });
  };
  const client = new DesktopWorkbench(origin, 'fixture', Date.now() + 60_000, transport, build);
  const send = (answer = 'A', reason = '交接', id = otherSession) => client.answerQuestion(key,id,answer,reason,deployment);
  const expired = { ok: false, error: 'input_expired' };
  assert.deepEqual(await send(),expired);
  assert.equal((await client.listQuestions(undefined)).ok,true);
  assert.deepEqual(await send('A','交接',firstSession),expired);
  assert.equal((await send('X')).ok,false);
  assert.equal((await send('B',' ')).ok,false);
  assert.equal(posts,0);
  assert.equal((await send()).ok,false);
  assert.deepEqual(await send(),{ok:true,commandId:otherSession});
  assert.deepEqual(await send(),expired);
  live=false;
  assert.equal((await client.listQuestions(undefined)).ok,true);
  assert.deepEqual(await send(),expired);
  assert.equal(posts,2);
  live = true;
  const sibling = () => client.answerQuestion(firstSession,otherSession,'B','交接',deployment);
  for (refusal of [410, 404, 403]) {
    assert.ok((await client.listQuestions(undefined)).ok);
    const before: number = posts;
    assert.deepEqual(await send(),refusal === 403 ? {ok:false,error:'access_denied'} : expired);
    assert.deepEqual(await send(), expired);
    if (refusal === 403) assert.deepEqual(await sibling(), expired);
    assert.equal(posts,before + 1);
  }
  assert.ok((await client.listQuestions(undefined)).ok);
  revoked = true;
  assert.deepEqual(await client.listQuestions(undefined), {ok:false,error:'access_denied'});
  assert.deepEqual(await sibling(), expired);
  assert.equal(posts,5);
  client.close();
});

test('project selection scopes every workbench directory and fences late task notifications', async () => {
  const ids = [project, revision].sort();
  const notices: string[] = [];
  const requests: string[] = [];
  let signalStart!: () => void, signalFinish!: () => void;
  const started = new Promise<void>(resolve => { signalStart = resolve; });
  const finish = new Promise<void>(resolve => { signalFinish = resolve; });
  let foreign = false;
  const transport: typeof fetch = async input => {
    const { pathname, searchParams } = new URL(String(input));
    if (pathname === '/v1/handshakes') return Response.json({platform_id:org, platform_epoch:revision,
      ...platformBuild, selected_contract_version:'0.1.0', supported_contract_versions:['0.1.0']});
    const scope = searchParams.get('project_id');
    const query = pathname.slice('/v1/workbench/'.length);
    const row = (id:string) => ({organization_id:org, project_id:id, can_publish:false, can_submit:false});
    if (query === 'evaluation-projects' && !scope) return Response.json({items:ids.map(row), next_cursor:null});
    requests.push(query + '/' + scope);
    if (query === 'evaluation-projects') return Response.json({items:[row(foreign ? revision : project)], next_cursor:null});
    if (query === 'deployments') return Response.json({deployments:[]});
    if (query === 'deployment-projects') return Response.json({projects:[], next_cursor:null});
    if (query.startsWith('tasks')) {
      if (searchParams.get('filter') === 'active') {
        signalStart();
        await finish;
      }
      return Response.json({items:[], unread_count:0, alerts:foreign || searchParams.get('filter') === 'active'
        ? [{project_id:foreign ? revision : project, event_id:key, run_id:run, state:'failed', revision:1}] : []});
    }
    return Response.json({items:[], next_cursor:null});
  };
  const first = new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,transport,build,
    {available:()=>true, show:text=>notices.push(text), close:()=>{}});
  const selected = org+'/'+project;
  assert.equal(first.switchProject(selected), undefined);
  assert.deepEqual(await first.listWorkbenchProjects(undefined),
    {ok:true,projects:ids.map(id=>org+'/'+id),nextCursor:null});
  assert.equal(first.switchProject(key+'/'+project), undefined);
  const current = first.switchProject(selected)!;
  assert.equal(current.switchProject(selected),current);
  assert.equal(first.switchProject(selected),undefined);
  for (const response of [
    await current.list(), await current.managementProjects(undefined),
    await current.listTasks('all',''), await current.listTasks('attention','query'),
    await current.listQuestions(undefined), await current.listApprovals(undefined),
    await current.dataset({action:'projects',cursor:null}), await current.comparison('',{action:'directory',cursor:null}),
  ]) assert.deepEqual(response.ok,true,JSON.stringify(response));
  assert.deepEqual(requests,['deployments','deployment-projects','tasks','tasks/search','input-requests',
    'approvals','evaluation-projects','comparisons'].map(path=>path+'/'+project));
  foreign = true;
  assert.equal((await current.listTasks('all','')).ok,false);
  assert.equal((await current.dataset({action:'projects',cursor:null})).ok,false);
  foreign = false;
  const pending = current.listTasks('active','');
  await started;
  const next = current.switchProject(org+'/'+revision)!;
  signalFinish();
  assert.equal((await pending).ok,false);
  assert.deepEqual(notices,[]);
  assert.ok((await next.list()).ok);
  assert.equal(requests.at(-1),'deployments/'+revision);
  next.close();
});

test('task page revalidates the authorized snapshot, scopes cleanup and emits only one metadata notification', async () => {
  const path = '/v1/organizations/'+org+'/projects/'+project;
  const tag = '"'+ 'b'.repeat(64) + '"';
  const notices: string[] = [];
  let available = true, closed = false, polls = 0, reads = 0, cleanups = 0;
  const item = {id:run,state:'failed',revision:3,accepted_at:'2026-12-19T22:11:11.100100Z',prompt_preview:'private body',
    preparation_id:key,unread:true,target:{id:deployment,name:'private name',harness:'openclaw',can_submit:false,
      organization_id:org,project_id:project,session_id:firstSession,configuration_revision_id:revision,
      deployment_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision}};
  const page = {items:[item],unread_count:1,alerts:[{event_id:run,revision:3,state:'failed',run_id:run,project_id:project}]};
  const transport: typeof fetch = async (input,init) => {
    const url = new URL(String(input));
    assert.equal(url.origin,origin);
    if (url.pathname==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if (url.pathname==='/v1/workbench/tasks') {
      polls++;
      if (polls===2) {
        assert.equal(new Headers(init?.headers).get('if-none-match'),tag);
        return new Response(null,{status:304,headers:{etag:tag}});
      }
      if (polls===3) return Response.json({code:'FORBIDDEN'},{status:403});
      return Response.json(page,{headers:{etag:tag}});
    }
    if (url.pathname==='/v1/workbench/tasks/search') {
      assert.equal(url.search,'');
      assert.equal(init?.method,'POST');
      assert.deepEqual(JSON.parse(String(init.body)),{filter:'attention',limit:20,text:'private body'});
      return Response.json(page);
    }
    if (url.pathname===path+'/runs/'+run+'/read') {
      reads++;
      assert.deepEqual(JSON.parse(String(init?.body)),{revision:3});
      return Response.json({run_id:run,revision:3});
    }
    if (url.pathname===path+'/runs/'+run) {
      return Response.json({run:{id:run,state:'failed',revision:3,session_id:firstSession,
        scope:{organization_id:org,project_id:project},deployment_revision_id:revision},prompt:'private body'});
    }
    const prep = path+'/deployments/'+deployment+'/preparations/'+key;
    if (url.pathname===prep || url.pathname===prep+'/cleanup') {
      if (url.pathname.endsWith('/cleanup')) cleanups++;
      return Response.json({preparation_id:key,principal_id:revision,deployment_revision_id:revision,
        runtime_instance_id:firstSession,revision:1,state:'ready',diagnostic_code:null});
    }
    assert.fail('unexpected task route');
  };
  const client = new DesktopWorkbench(origin,'fixture',Date.now()+60_000,transport,build,
    {available:()=>available,show:(value,projectId,runId)=>{
      assert.equal(projectId,project);
      assert.equal(runId,run);
      notices.push(value);
    },close:()=>{closed=true;}});
  assert.equal((await client.markTaskRead(run,3)).ok,false);
  assert.equal((await client.listTasks('bogus','')).ok,false);
  const tasks = await client.listTasks('all','');
  assert.ok(tasks.ok);
  assert.equal(tasks.items[0]?.sessionId,firstSession);
  assert.equal(tasks.items[0]?.harness,'openclaw');
  assert.equal(tasks.unreadCount,1);
  assert.deepEqual(await client.listTasks('all',''),tasks);
  assert.deepEqual(notices,['项目 '+project.slice(0,8)+' · 任务 '+run.slice(0,8)+' · 执行失败']);
  assert.equal((await client.read(run)).ok,true);
  assert.equal((await client.readPreparation(project,deployment,key)).ok,true);
  assert.equal((await client.readPreparation(project,deployment,revision)).ok,false);
  assert.equal((await client.changePreparation(project,deployment,key,'retry',1,revision)).ok,false);
  assert.equal((await client.changePreparation(project,deployment,key,'cleanup',1,revision)).ok,true);
  assert.equal(cleanups,1);
  assert.equal((await client.markTaskRead(run,4)).ok,false);
  assert.deepEqual(await client.markTaskRead(run,3),{ok:true,revision:3});
  assert.equal(reads,1);
  available=false;
  const searched=await client.listTasks('attention','private body');
  assert.ok(searched.ok && !searched.notificationsAvailable);
  closed=false;
  assert.deepEqual(await client.listTasks('all',''),{ok:false,error:'access_denied'});
  assert.equal((await client.readPreparation(project,deployment,key)).ok,false);
  assert.equal((await client.markTaskRead(run,3)).ok,false);
  assert.equal(notices.length,1);
  assert.ok(closed,'permission loss must dismiss an outstanding system notification');
  client.close();
});

test('task denial discards stale polls, read actions and notices while transport outages preserve the last page', async () => {
  const item = {id:run,state:'failed',revision:3,accepted_at:'2026-12-19T22:11:11Z',prompt_preview:'private',
    unread:true,target:{id:deployment,name:'hidden',harness:'hermes',can_submit:false,organization_id:org,
      project_id:project,session_id:firstSession,configuration_revision_id:revision,deployment_revision_id:revision,
      input_snapshot_id:revision,budget_policy_id:revision}};
  const alerts=[{event_id:key,revision:1,state:'waiting_approval',run_id:run,project_id:project}];
  let shown='', reads=0;
  let mode:'active'|'pending'|'offline'|'empty'='active';
  let signalStart!:()=>void, signalFinish!:()=>void;
  const started=new Promise<void>(resolve=>{signalStart=resolve;});
  const release=new Promise<void>(resolve=>{signalFinish=resolve;});
  const client=new DesktopWorkbench(origin,'fixture',Date.now()+60_000,async input=>{
    const path=new URL(String(input)).pathname;
    if (path==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,...platformBuild,
      selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if (path==='/v1/workbench/tasks') {
      if(mode==='offline') throw new TypeError('offline');
      const snapshot=mode==='empty'?{items:[],unread_count:0,alerts:[]}:{items:[item],unread_count:1,alerts};
      if (mode==='pending') { signalStart(); await release; }
      return Response.json(snapshot);
    }
    if(path.endsWith('/read')) {
      reads++;
      return Response.json({code:'NOT_FOUND'},{status:404});
    }
    if(path.endsWith('/runs/'+run+'/usage')) return Response.json({code:'NOT_FOUND'},{status:404});
    assert.ok(path.endsWith('/runs/'+run));
    return Response.json({code:'FORBIDDEN'},{status:403});
  },build,{available:()=>true,show:body=>{shown=body;},close:()=>{shown='';}});
  try {
    assert.ok((await client.listTasks('all','')).ok);
    assert.ok(shown && !shown.includes('private') && !shown.includes('hidden'));
    mode='offline';
    assert.deepEqual(await client.listTasks('all',''),{ok:false,error:'business_unavailable'});
    assert.ok(shown);
    mode='pending';
    const late=client.listTasks('all','');
    await started;
    assert.deepEqual(await client.read(run),{ok:false,error:'access_denied'});
    signalFinish();
    assert.deepEqual(await late,{ok:false,error:'task_changed'});
    assert.equal(shown,'');
    assert.deepEqual(await client.markTaskRead(run,3),{ok:false,error:'task_changed'});
    assert.equal(reads,0);
    mode='active';
    alerts[0]!.revision++;
    assert.ok((await client.listTasks('all','')).ok && shown);
    assert.deepEqual(await client.markTaskRead(run,3),{ok:false,error:'history_not_found'});
    assert.equal(shown,'');
    assert.deepEqual(await client.markTaskRead(run,3),{ok:false,error:'task_changed'});
    assert.equal(reads,1);
    for (const panel of ['events','usage'] as const) {
      alerts[0]!.revision++;
      assert.ok((await client.listTasks('all','')).ok && shown);
      assert.deepEqual(await client[panel](run,undefined),{ok:false,error:panel==='events'?'access_denied':'history_not_found'});
      assert.equal(shown,'',panel+' denial must also withdraw the task notification');
      assert.deepEqual(await client.markTaskRead(run,3),{ok:false,error:'task_changed'});
      assert.equal(reads,1);
    }
    alerts[0]!.revision++;
    assert.ok((await client.listTasks('all','')).ok && shown);
    mode='empty';
    assert.ok((await client.listTasks('all','')).ok);
    assert.equal(shown,'','a successful empty snapshot must dismiss a resolved alert');
  } finally { signalFinish(); client.close(); }
});

test('a failure requires an authorized recovery snapshot and retries bind only the source revision', async () => {
  const path='/v1/organizations/'+org+'/projects/'+project+'/runs/'+run;
  const acceptedAt='2026-12-19T22:11:11.100100Z';
  const commands:string[]=[];
  let category='uncertain', state='reconciling', canRerun=false;
  let started!:()=>void, finish!:()=>void;
  const inFlight=new Promise<void>(resolve=>{started=resolve;});
  const lost=new Promise<void>(resolve=>{finish=resolve;});
  const client=new DesktopWorkbench(origin,'fixture',Date.now()+60000,async(input,init)=>{
    const url=new URL(String(input));
    if (url.pathname==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if (url.pathname==='/v1/workbench/tasks') return Response.json({items:[{id:run,revision:3,state,accepted_at:acceptedAt,
      prompt_preview:'private',unread:true,target:{id:deployment,name:'Hermes',harness:'hermes',can_submit:false,
        organization_id:org,project_id:project,session_id:firstSession,configuration_revision_id:revision,
        deployment_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision}}],unread_count:1,alerts:[]});
    if (url.pathname===path) return Response.json({run:{id:run,state,revision:3,session_id:firstSession,
      scope:{organization_id:org,project_id:project},deployment_revision_id:revision},
      recovery:{category,can_rerun:canRerun,last_event_at:acceptedAt}});
    assert.equal(url.pathname,path+'/rerun');
    assert.equal(init?.method,'POST');
    assert.deepEqual(JSON.parse(String(init.body)),{expected_run_revision:3,acknowledge_side_effects:true});
    commands.push(new Headers(init.headers).get('idempotency-key')!);
    if (commands.length===1) { started(); await lost; throw Error('lost receipt'); }
    return Response.json({initial_state:'accepted',accepted_at:acceptedAt,run_id:otherSession,command_id:revision},{status:202});
  },build);
  assert.ok((await client.listTasks('all','')).ok);
  assert.ok((await client.read(run)).ok);
  assert.equal((await client.rerun(run,3,key)).ok,false);
  canRerun=true;
  assert.deepEqual(await client.read(run),{ok:false,error:'invalid_workbench_response'});
  state='failed';
  for (category of ['execution_deadline','native_authorization','model_mismatch','file_boundary','model_authorization']) {
    const failed=await client.read(run);
    assert.ok(failed.ok && failed.run.recovery?.category===category);
  }
  assert.equal((await client.rerun(run,2,key)).ok,false);
  assert.deepEqual(commands,[]);
  const first=client.rerun(run,3,key);
  await inFlight;
  try {
    assert.equal((await client.rerun(run,3,key)).ok,false);
    assert.equal((await client.rerun(run,3,otherSession)).ok,false);
    assert.deepEqual(commands,[key]);
  } finally { finish(); }
  assert.deepEqual(await first,{ok:false,error:'business_unavailable'});
  // The lost receipt must be reconciled against an authorized source read before another POST.
  assert.equal((await client.rerun(run,3,key)).ok,false);
  const restored=await client.read(run);
  assert.ok(restored.ok && restored.run.recovery?.canRerun && restored.run.recovery.rerunUnconfirmed);
  assert.equal((await client.rerun(run,3,otherSession)).ok,false);
  assert.deepEqual(commands,[key]);
  assert.deepEqual(await client.rerun(run,3,key),{ok:true,runId:otherSession,acceptedAt});
  // A same-revision snapshot without the child can arrive after its receipt.
  const stale=await client.read(run);
  assert.ok(stale.ok && stale.run.recovery?.nextRunId===otherSession && !stale.run.recovery.canRerun);
  assert.equal((await client.rerun(run,3,key)).ok,false);
  assert.deepEqual(commands,[key,key]);
  client.close();
});

for (const lost of [false,true]) test('cross-Harness handoff survives sign-in, sends the chosen files once and binds only the first turn, lost receipt='+lost, async t => {
  const dir=mkdtempSync(resolve(tmpdir(),'harniqo-handoff-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const accepted=crypto.randomUUID();
  const scope = '/v1/organizations/'+org+'/projects/'+project;
  const source = {id:deployment, name:'Octop', harness:'octop', organization_id:org, project_id:project,
    session_id:firstSession, configuration_revision_id:revision, deployment_revision_id:revision,
    input_snapshot_id:revision, budget_policy_id:revision, can_submit:true, can_upload:true, can_stop:true};
  const dest = {...source,id:crypto.randomUUID(),session_id:otherSession,name:'OpenCode',harness:'opencode'};
  const ref = {session_id:otherSession,source_session_id:firstSession,source_run_id:run,source_deployment_id:deployment,
    source_harness:'octop',target_harness:'opencode',reserved_fresh:true,preparation:null,created_at:'2026-12-20T01:02:03Z'};
  const file = {file_object_id:crypto.randomUUID(),filename:'source.txt',size_bytes:1};
  const transfer = {id:crypto.randomUUID(),files:[file]};
  const sent:Record<string,unknown>[]=[];
  let reserved = false, wrong = true;
  const originalTransfer = transfer.id;
  const transport:typeof fetch = async (input,init) => {
    switch (new URL(String(input)).pathname) {
      case '/v1/handshakes': return Response.json({platform_id:org,platform_epoch:revision,
        ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
      case '/v1/workbench/deployments': return Response.json({deployments:[source,{...dest,handoff_mode:reserved?'reserved':'fresh'}]});
      case scope+'/sessions/'+firstSession+'/runs':
        return Response.json({runs:[{id:run,state:'succeeded',deployment_revision_id:revision,
          prompt_preview:'source',accepted_at:ref.created_at}],next_cursor:null});
      case scope+'/sessions/'+otherSession+'/branches':
        assert.deepEqual(JSON.parse(String(init?.body)),{source_run_id:run,include_prompt:true,summary:'检查',
          file_ids:[file.file_object_id],reserve_fresh:true});
        reserved=true;
        return Response.json({session_id:otherSession,reserved_fresh:true});
      case scope+'/sessions/'+otherSession+'/branch':
        return Response.json({branch:wrong?{...ref,target_harness:'hermes'}:ref,workspace_id:org,target:dest,
          summary:'检查',source_prompt:'source',transfer,has_runs:false});
      case scope+'/sessions/'+otherSession+'/runs':
        assert.equal(init?.method,'POST');
        sent.push(JSON.parse(String(init?.body)));
        if (lost && sent.length===1) throw Error('lost first receipt');
        return Response.json({run_id:crypto.randomUUID(),initial_state:'accepted'},{status:202});
      case scope+'/sessions/'+otherSession+'/run-submissions:lookup':
        assert.equal(new Headers(init?.headers).get('idempotency-key'),key);
        return Response.json({run_id:accepted,command_id:crypto.randomUUID(),accepted_at:ref.created_at,initial_state:'accepted'});
      case scope+'/runs/'+accepted:
        return Response.json({run:{scope:{organization_id:org,project_id:project},id:accepted,revision:1,
          session_id:otherSession,deployment_revision_id:revision,state:'succeeded'},
          last_seq:3,prompt:'检查',output:{through_seq:3,text:'完成'}});
      default: assert.fail('unexpected handoff request');
    }
  };
  const original=new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,transport,build);
  const list=await original.list();
  assert.ok(list.ok && list.deployments[1]?.handoffMode==='fresh');
  assert.ok((await original.history(deployment,undefined,firstSession)).ok);
  const command={deploymentId:dest.id,rootSessionId:otherSession,runId:run,includePrompt:true,summary:'检查',fileIds:[file.file_object_id]};
  assert.deepEqual(await original.createBranch(command,key),{ok:false,error:'handoff_changed'});
  assert.deepEqual(await original.createBranch({...command,reserveFresh:true},key),{ok:true,sessionId:otherSession});
  original.close();
  const workspace=new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,transport,build,undefined,undefined,
    lost ? {dir,origin,issuer:'https://id.example.invalid',clientId:'desktop',subject:'fixture'} : undefined);
  const restored=await workspace.list();
  assert.ok(restored.ok && restored.deployments[1]?.handoffMode==='reserved');
  assert.deepEqual(await workspace.readBranch(dest.id,otherSession),{ok:false,error:'invalid_workbench_response'});
  wrong=false;
  assert.ok((await workspace.history(deployment,undefined,firstSession)).ok);
  for (const field of ['source_session_id','source_deployment_id'] as const) {
    const previous = ref[field];
    ref[field] = crypto.randomUUID();
    assert.deepEqual(await workspace.readBranch(dest.id,otherSession),{ok:false,error:'invalid_workbench_response'});
    ref[field] = previous;
  }
  const opened=await workspace.readBranch(dest.id,otherSession);
  assert.ok(opened.ok && opened.branch.reservedFresh && opened.branch.sourcePrompt==='source' && !opened.branch.hasRuns);
  transfer.id = crypto.randomUUID();
  assert.deepEqual(await workspace.readBranch(dest.id,otherSession),{ok:false,error:'invalid_workbench_response'});
  transfer.id = originalTransfer;
  assert.deepEqual(await workspace.start(dest.id,'stale',key,[],otherSession),{ok:false,error:'handoff_changed'});
  assert.equal(sent.length,0);
  const first=await workspace.start(dest.id,'检查',key,[],otherSession,true,[],run);
  if (lost) {
    assert.deepEqual(first,{ok:false,error:'business_unavailable'});
    const page=await workspace.list();
    const ticket=page.ok && page.deployments[1]?.pendingTicket;
    assert.ok(ticket);
    const receipt=await workspace.recoverSubmission(dest.id,ticket,false,async()=>false,key);
    assert.ok(receipt.ok && 'item' in receipt && receipt.item.id===accepted && receipt.matchesDraft);
    assert.ok((await workspace.follow(accepted,crypto.randomUUID())).ok);
  } else {
    assert.ok(first.ok);
    assert.deepEqual(await workspace.start(dest.id,'检查',key,[],otherSession,true),{ok:false,error:'idempotency_conflict'});
  }
  assert.ok((await workspace.start(dest.id,'继续',crypto.randomUUID(),[],otherSession)).ok);
  assert.deepEqual(sent.map(body=>[body.input_snapshot_id,body.handoff_source_run_id]),[[transfer.id,run],[revision,undefined]]);
  workspace.close();
});

test('personal MCP consent binds the loopback state, S256 challenge, installation and current session without exposing credentials',async()=>{
  const {createHash}=await import('node:crypto');
  const cases=JSON.parse(readFileSync(resolve(__dirname,'../../../../packages/contracts/fixtures/cases.json'),'utf8')).cases;
  const release:RuntimeRelease=cases.find((c:{id:string})=>c.id==='valid-RuntimeRelease').instance;
  release.profile='workspace_vm';
  release.features.mcp_tools=release.features.new_session;
  release.evidence[0]!.passed.push('mcp_tools');
  const pin={name:'reports',version:'1.0',installation_id:key,tools:['lookup'],manifest_sha256:'b'.repeat(64)};
  const scopes=['reports.read'];
  let grant:string|null=null, challenge='', badScope=false, completes=0, blocked=false, prepares=0;
  const transport:typeof fetch=async(input,init)=>{
    const url=new URL(String(input));
    assert.equal(url.origin,origin);
    const path=url.pathname;
    if(path==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(path==='/v1/workbench/deployments') return Response.json({deployments:[{id:deployment,name:'Hermes',harness:'hermes',
      organization_id:org,project_id:project,session_id:firstSession,configuration_revision_id:revision,
      deployment_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision}]});
    const session='/v1/organizations/'+org+'/projects/'+project+'/sessions/'+firstSession;
    if(path===session+'/capabilities') return Response.json({release,deployment_revision_id:revision,mcp:[pin],
      mcp_authorizations:[{installation_id:key,scopes,grant_id:grant}],
      required_capabilities:['new_session','mcp_tools'],missing:grant && !blocked?[]:['mcp_tools'],
      ...(blocked?{disabled_by_policy:['mcp_tools']}:{})});
    assert.equal(path,session+'/mcp-authorizations');
    const cmd=JSON.parse(String(init?.body));
    assert.equal(cmd.installation_id,key);
    assert.equal(cmd.manifest_sha256,pin.manifest_sha256);
    assert.equal(cmd.deployment_revision_id,revision);
    if(cmd.action==='prepare') {
      prepares++;
      challenge=cmd.challenge;
      return Response.json({ticket:run,status:'prepared',client_id:'client',scopes:badScope?['admin']:scopes,
        authorization_endpoint:'https://auth.invalid/auth',resource:'https://resource.invalid/mcp'});
    }
    if(cmd.action==='complete') {
      assert.equal(cmd.code,'fixture-response');
      assert.equal(cmd.ticket,run);
      assert.equal(createHash('sha256').update(cmd.verifier).digest('base64url'),challenge);
      assert.ok(cmd.port>=10078 && cmd.port<=10082);
      completes++;
      grant=run;
      return Response.json({status:'authorized',grant_id:run});
    }
    assert.equal(cmd.action,'revoke');
    assert.equal(cmd.grant_id,grant);
    grant=null;
    return Response.json({status:'cleanup_pending',grant_id:run});
  };
  const client=new DesktopWorkbench(origin,'fixture-token',Date.now()+60000,transport,build);
  assert.ok((await client.list()).ok);
  let opened=0;
  const browse=async(href:string)=>{
    opened++;
    const auth=new URL(href);
    assert.equal(auth.origin,'https://auth.invalid');
    assert.equal(auth.searchParams.get('code_challenge'),challenge);
    assert.equal(auth.searchParams.get('code_challenge_method'),'S256');
    assert.equal(auth.searchParams.get('scope'),scopes[0]);
    assert.equal(auth.searchParams.get('resource'),'https://resource.invalid/mcp');
    assert.equal(href.includes('fixture-token'),false);
    const redirect=new URL(auth.searchParams.get('redirect_uri')!);
    assert.equal(redirect.hostname,'127.0.0.1');
    assert.equal(redirect.pathname,'/oauth/mcp/'+key);
    redirect.searchParams.set('code','fixture-response');
    redirect.searchParams.set('state','wrong');
    assert.equal((await fetch(redirect)).status,400);
    redirect.searchParams.set('state',auth.searchParams.get('state')!);
    assert.equal((await fetch(redirect)).status,200);
  };
  const change=(value:string|null)=>client.changeMcpAuthorization(deployment,firstSession,key,value,browse);
  badScope=true;
  assert.deepEqual(await change(null),{ok:false,error:'invalid_workbench_response'});
  badScope=false;
  assert.deepEqual(await client.changeMcpAuthorization(deployment,firstSession,key,null,async()=>{throw Error('cancel');}),
    {ok:false,error:'mcp_consent_cancelled'});
  assert.deepEqual(await change(null),{ok:true,status:'authorized'});
  assert.deepEqual(await change(null),{ok:false,error:'deployment_changed'});
  blocked=true;
  assert.deepEqual(await change(run),{ok:true,status:'cleanup_pending'});
  const before=prepares;
  assert.deepEqual(await change(null),{ok:false,error:'deployment_changed'});
  blocked=false;
  delete release.features.mcp_tools;
  release.evidence[0]!.passed.pop();
  assert.deepEqual(await change(null),{ok:false,error:'deployment_changed'});
  assert.equal(prepares,before);
  assert.equal(opened,1);
  assert.equal(completes,1);
  client.close();
});
test('dataset preview binds scope, content and retry key before publishing',async()=>{
  const task={id:'arithmetic',prompt:'2+3',require_approval:false,files:[],success_condition:'Only the sum'};
  const dataset={name:'Sums',license:'MIT',confidential:true,tasks:[{...task,verifier:{kind:'exact_text',expected:'5'}}]};
  const summary={name:dataset.name,license:dataset.license,confidential:true,organization_id:org,project_id:project,
    version:1,previous_id:null,task_count:1,sha256:'c80502632072c95db11e24259a54b7bb09ea6df7cd17927e4b16749713b8c8ec'};
  const v={...summary,id:revision,author_id:key,created_at:'2026-12-21T00:00:00.000Z'};
  const taskSummary={...task,verifier:'exact_text',
    input_sha256:'b5eb43b978f401d309d3d4e39da4a0d4743e6a5dfb63457091d9732d8941a3f3',
    verifier_sha256:'197ce65fdf3669505244003c542bbb2644888d209de95d853c759efd84f44f44'};
  const path='/v1/organizations/'+org+'/projects/'+project+'/datasets';
  const keys:string[]=[];
  const bodies:unknown[]=[];
  let allowed=true,corrupt=false,wrong='',previews=0;
  const client=new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,async(url,init)=>{
    const p=new URL(String(url)).pathname;
    if(p==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(p==='/v1/workbench/evaluation-projects') return Response.json({items:[
      {organization_id:org,project_id:project,can_submit:true,can_publish:allowed}],next_cursor:null});
    if(p===path+'/preview') previews++;
    const sample=wrong && wrong!=='sha256'?{...taskSummary,[wrong]:'b'.repeat(64)}:taskSummary;
    if(p===path+'/preview') return Response.json({...summary,existing_id:null,
      ...(wrong==='sha256'?{sha256:'a'.repeat(64)}:{}),tasks:[corrupt?{...sample,prompt:'different'}:sample]});
    if(p===path+'/'+revision) return Response.json({version:v,tasks:allowed||corrupt?[sample]:null});
    assert.equal(p,path);
    if(init?.method!=='POST') return Response.json({items:[corrupt?{...v,project_id:revision}:v],next_cursor:null});
    keys.push(new Headers(init.headers).get('idempotency-key')!);
    bodies.push(JSON.parse(String(init.body)));
    if(keys.length===1) throw Error('lost receipt');
    return Response.json(v);
  },build);
  const directory={action:'projects',cursor:null};
  const list={action:'list',projectId:project,cursor:null};
  const read={action:'read',projectId:project,id:revision};
  const preview={action:'preview',projectId:project,json:JSON.stringify(dataset)};
  const publish={action:'publish',projectId:project,digest:summary.sha256};
  assert.equal((await client.dataset(preview)).ok,false);
  assert.equal((await client.dataset(directory)).ok,true);
  assert.equal((await client.dataset(list)).ok,true);
  assert.equal((await client.dataset({...preview,json:'{}'})).ok,false);
  assert.equal((await client.dataset({...preview,json:' '.repeat(1048577)})).ok,false);
  const file={filename:'sample.txt',base64:'QQ==',size_bytes:1,sha256:createHash('sha256').update('A').digest('hex')};
  const withFiles=[{...file,size_bytes:2},{...file,base64:'Qg=='},{...file,sha256:'b'.repeat(64)}];
  for(const tasks of [[...dataset.tasks,...dataset.tasks],...withFiles.map(f=>[{...dataset.tasks[0],files:[f]}])]) {
    const json=JSON.stringify({...dataset,tasks});
    assert.deepEqual(await client.dataset({...preview,json}),{ok:false,error:'invalid_workbench_input'});
  }
  assert.equal(previews,0);
  assert.equal((await client.dataset(publish)).ok,false);
  corrupt=true;
  assert.equal((await client.dataset(list)).ok,false);
  assert.equal((await client.dataset(preview)).ok,false);
  corrupt=false;
  for(wrong of ['sha256','input_sha256','verifier_sha256']) {
    assert.deepEqual(await client.dataset(preview),{ok:false,error:'invalid_workbench_response'},wrong);
    assert.deepEqual(await client.dataset(publish),{ok:false,error:'invalid_workbench_input'});
    if(wrong==='input_sha256') assert.deepEqual(await client.dataset(read),{ok:false,error:'invalid_workbench_response'});
  }
  wrong='';
  assert.equal((await client.dataset(read)).ok,true);
  assert.equal((await client.dataset(preview)).ok,true);
  assert.equal((await client.dataset({...publish,projectId:revision})).ok,false);
  assert.equal((await client.dataset({...publish,digest:'0'.repeat(64)})).ok,false);
  assert.equal(keys.length,0);
  assert.equal((await client.dataset(publish)).ok,false);
  assert.deepEqual(await client.dataset(publish),{ok:true,published:v});
  assert.equal(keys.length,2);
  assert.ok(keys[0] && keys[0]===keys[1]);
  assert.deepEqual(bodies,Array(2).fill({dataset,sha256:summary.sha256,previous_id:null}));
  assert.equal((await client.dataset(publish)).ok,false);
  assert.equal((await client.dataset(preview)).ok,true);
  allowed=false;
  assert.equal((await client.dataset(directory)).ok,true);
  assert.equal((await client.dataset(publish)).ok,false);
  assert.equal((await client.dataset(preview)).ok,false);
  assert.deepEqual(await client.dataset(read),{ok:true,detail:{version:v,tasks:null}});
  corrupt=true;
  assert.equal((await client.dataset(read)).ok,false);
});
test('experiment control reads once on an ambiguous response and stops immediately on denial',async()=>{
  const request={action:'control' as const,id:run,projectId:project,
    command:{action:'cancel' as const,revision:3,sha256:'a'.repeat(64),administrator_reason:'maintenance'}};
  for(const error of ['access_denied','sign_in_required','experiment_changed','business_unavailable'] as const) {
    const calls:unknown[]=[];
    const outcome=await experimentProgress(async action=>{
      calls.push(action);
      return {ok:false,error:action.action==='control'?error:'access_denied'};
    },request);
    const checked=error==='experiment_changed'||error==='business_unavailable';
    assert.deepEqual(calls,checked?[request,{action:'progress',id:run,projectId:project}]:[request]);
    assert.deepEqual(outcome,{checked,result:{ok:false,error:checked?'access_denied':error}});
  }
  let reads=0;
  const denied=await experimentProgress(async action=>{
    if(action.action==='control') throw new Error('IPC lost');
    reads++;
    return {ok:false,error:'business_unavailable'};
  },request);
  assert.equal(reads,1);
  assert.deepEqual(denied,{checked:true,result:{ok:false,error:'business_unavailable'}});
});

test('a lost experiment command and lost reconciliation IPC replies leave only a retryable read',async()=>{
  const request={action:'control' as const,id:run,projectId:project,
    command:{action:'start' as const,revision:0,sha256:'a'.repeat(64)}};
  const progress={action:'progress' as const,id:run,projectId:project};
  const calls:unknown[]=[];
  const unavailable=async(action:unknown)=>{calls.push(action);throw Error('IPC disconnected');};
  const result={ok:false,error:'business_unavailable'};
  assert.deepEqual(await experimentProgress(unavailable,request),{checked:true,result});
  assert.deepEqual(await experimentProgress(unavailable,progress),{checked:false,result});
  assert.deepEqual(calls,[request,progress,progress]);
});

test('experiment receipt recovery reads only the exact preview and respects definitive failures',async()=>{
  const experiment=experimentFixture(org,project,revision,run,[firstSession,otherSession,revision],[deployment,key,org]);
  const {sha256}=experiment.manifest;
  const lookup={action:'read' as const,projectId:project,id:run,sha256};
  const submit={action:'confirm' as const,projectId:project,sha256};
  for(const error of ['access_denied','sign_in_required','experiment_changed','budget_exceeded']) {
    const calls:unknown[]=[];
    const outcome=await experimentSave(async action=>{
      calls.push(action);
      return {ok:false,error};
    },lookup,'confirm');
    assert.deepEqual(calls,[submit]);
    assert.deepEqual(outcome,{checked:false,result:{ok:false,error}});
  }
  for(const field of ['id','digest','match']) {
    const other=structuredClone(experiment);
    if(field==='id') other.manifest.draft.experiment_id=otherSession;
    if(field==='digest') other.manifest.sha256=(sha256.startsWith('0')?'1':'0')+sha256.slice(1);
    const calls:unknown[]=[];
    const outcome=await experimentSave(async action=>{
      calls.push(action);
      return {ok:true,experiment:other};
    },lookup,'confirm');
    if(field==='match') {
      assert.deepEqual(calls,[submit]);
      assert.deepEqual(outcome,{checked:false,result:{ok:true,experiment}});
    } else {
      assert.deepEqual(calls,[submit,lookup]);
      assert.deepEqual(outcome,{checked:true,result:{ok:false,error:'experiment_changed'}});
    }
  }
  const calls:unknown[]=[];
  const missing=await experimentSave(async action=>{
    calls.push(action);
    return {ok:false,error:'history_not_found'};
  },lookup,'read');
  assert.deepEqual(calls,[lookup]);
  assert.deepEqual(missing,{checked:true,result:{ok:false,error:'history_not_found'}});
});

test('file-backed trial checks the ordered Run inputs before reading its reply or grade',async()=>{
  const experiment=experimentFixture(org,project,revision,run,[firstSession,otherSession,revision],[deployment,key,org]);
  const {manifest}=experiment;
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const frozen=[{filename:'题目.txt',size_bytes:3,sha256:hash('abc')},{filename:'notes.csv',size_bytes:4,sha256:hash('a,b\n')}];
  const prompt='Read both inputs';
  manifest.dataset.confidential=true;
  for(const task of manifest.tasks) task.id=null;
  Object.assign(manifest.tasks[0]!,{files:2,input_sha256:fixtureDigest([prompt,frozen]),version_id:otherSession,version_sha256:hash('program')});
  for(const c of manifest.candidates) if(c.pin) {
    c.accepts_files=true;
    c.pin.capabilities.push('files');
  }
  manifest.draft.retry_undispatched=true;
  manifest.budget.spend={revision_id:revision,currency:'USD',remaining:'200',per_run_hold:'1',planned_hold:'150',per_verification_hold:'0.25',verification_count:120};
  const {sha256:_,...body}=manifest;
  manifest.sha256=fixtureDigest(body);
  const report=reportFixture(manifest);
  const trial=report.progress.items[0]!;
  const archive=archiveFixture(manifest,trial);
  const document=JSON.stringify({...archive,trial_id:report.items[0]!.trial_id,output_sha256:hash('answer')});
  const scope={organization_id:org,project_id:project};
  const path='/v1/organizations/'+org+'/projects/'+project;
  const detail=path+'/runs/'+run;
  const files=frozen.map((file,i)=>({...file,file_object_id:i?key:revision,media_type:'application/octet-stream'}));
  const listing={scope:{...scope},run_id:run,snapshot:{id:key,files}};
  let canPublish=false,removed=false,status=200,actual=prompt;
  const reads:string[]=[];
  const client=new DesktopWorkbench(origin,'fixture-token',Date.now()+60000,async url=>{
    const p=new URL(String(url)).pathname;
    if(p==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(p==='/v1/workbench/evaluation-projects') return Response.json({items:[{...scope,can_submit:true,can_publish:canPublish}],next_cursor:null});
    if(p===path+'/experiments/'+run) return Response.json(experiment);
    if(p===path+'/experiments/'+run+'/report') return Response.json(report);
    if(p===detail&&!canPublish&&new URL(String(url)).searchParams.has('include_prompt')) reads.push('prompt');
    if(p===detail) return Response.json({...(removed?{history_removed:true}:{prompt:actual}),last_seq:1,events_pruned_through:0,run:{
      id:run,scope,session_id:trial.session_id,revision:3,deployment_revision_id:revision,configuration_revision_id:revision,
      input_snapshot_id:key,workspace_id:key,active_attempt_id:trial.attempt_id,state:'succeeded'}});
    reads.push(p.split('/').at(-1)!);
    if(p===detail+'/inputs') return status===200?Response.json(listing):Response.json({code:'NOT_FOUND'},{status});
    if(p===detail+'/events') return Response.json({run_id:run,events:[
      {run_id:run,seq:1,source:{run_id:run,type:'text.delta',payload:{text:'answer'}}}],next_after:1,has_more:false});
    if(p===path+'/experiments/'+run+'/evidence/'+archive.verification.id) return Response.json({document,sha256:hash(document)});
    throw Error('unexpected trial request');
  },build);
  const ref={projectId:project,id:run};
  const drill={...ref,action:'trialRun',ordinal:1,runId:run,reportAsOf:report.usage.as_of};
  async function sample() {
    assert.equal((await client.dataset({action:'projects',cursor:null})).ok,true);
    assert.deepEqual(await client.experiment({...ref,action:'read'}),{ok:true,experiment});
    assert.deepEqual(await client.experiment({...ref,action:'report'}),{ok:true,report});
  }
  async function reject(error='trial_input_mismatch') {
    assert.deepEqual(await client.experiment(drill),{ok:false,error});
    assert.deepEqual(reads.splice(0),['inputs']);
  }
  try {
    await sample();
    const shared=await client.experiment(drill);
    assert.ok(shared.ok&&'run' in shared&&shared.run.state==='succeeded');
    assert.equal(shared.inputCheck,'restricted');
    assert.deepEqual(shared.checkedGrades,[]);
    assert.ok(!shared.run.prompt&&!shared.run.reply&&!shared.run.preview);
    assert.deepEqual(reads,[]);
    canPublish=true;
    await sample();
    const [a,b]=[files[0]!,files[1]!];
    for(const pair of [[b,a],[a],[{...a,filename:'other.txt'},b],[a,{...b,size_bytes:5}],[a,{...b,sha256:hash('a,c\n')}]]) {
      listing.snapshot.files=pair;
      await reject();
    }
    listing.snapshot.files=[a,a];
    await reject('invalid_workbench_response');
    listing.snapshot.files=files;
    listing.snapshot.id=revision;
    await reject();
    listing.snapshot.id=key;
    listing.scope.project_id=otherSession;
    await reject('invalid_workbench_response');
    listing.scope.project_id=project;
    listing.run_id=otherSession;
    await reject('invalid_workbench_response');
    listing.run_id=run;
    actual=prompt+' ';
    await reject();
    actual=prompt;
    status=404;
    await reject('trial_input_unavailable');
    status=503;
    await reject('business_unavailable');
    status=200;
    const opened=await client.experiment(drill);
    assert.ok(opened.ok&&'run' in opened&&opened.run.reply==='answer');
    assert.deepEqual(opened.inputCheck,{files:frozen});
    assert.deepEqual(opened.checkedGrades,['verification']);
    assert.deepEqual(reads.splice(0),['inputs','events',archive.verification.id]);
    removed=true;
    const cleared=await client.experiment(drill);
    assert.ok(cleared.ok&&'run' in cleared&&cleared.inputCheck==='removed'&&!cleared.run.reply);
    assert.deepEqual(reads,[]);
    removed=false;
    status=403;
    await reject('access_denied');
  } finally {client.close();}
});

test('experiment creation requires an intact reviewed matrix and retries the original confirmation',async()=>{
  const roots=[firstSession,otherSession,revision];
  const ids=[deployment,key,org];
  const experiment=experimentFixture(org,project,revision,run,roots,ids);
  const {manifest}=experiment;
  let tracing=false;
  let replay:typeof manifest|undefined;
  const earlierId='fbefa23d-c8b0-49f1-90d2-5f14692db819';
  const seal=(m:typeof manifest)=>{
    const {sha256:_,...body}=m;
    m.sha256=fixtureDigest(body);
    return m;
  };
  const earlier=()=>seal({...manifest,draft:{...manifest.draft,experiment_id:earlierId}});
  manifest.dataset.name='private-dataset';
  manifest.tasks[0]!.input_sha256=fixtureDigest(['original request',[]]);
  let replyReads=0;
  manifest.candidates[0]!.pin!.model='private-model';
  manifest.draft.retry_undispatched=true;
  manifest.budget.spend={revision_id:revision,currency:'USD',remaining:'200',per_run_hold:'1',planned_hold:'150',per_verification_hold:'0.25',verification_count:120};
  let wrongGrade='',retryProgress:ReturnType<typeof executionFixture>|undefined;
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  let evidenceDigest='';
  const reviewWrites:string[]=[];
  // Trial 145 finished without a grade. Its charge is on page five, not
  // embedded in the report. The first trial still has both billed attempts.
  function missingGradeUsage(page:ReturnType<typeof usageFixture>) {
    page.admitted++;
    page.usage.attempts++;
    Object.assign(page.billing,{awaiting_bill:1,held:'1',pending_hold:'1'});
    Object.assign(page.grading,{released:1,combined_held:'1'});
    const bill=page.items.find(item=>item.ordinal===145);
    if(!bill) return;
    bill.run_id=org;
    bill.billing='awaiting_bill';
    bill.held='1';
    bill.attempts.push({attempt_id:deployment,retry:false,input_tokens:null,output_tokens:null,total_tokens:null,
      environment_ms:null,model:null,environment:null,estimate:null});
    page.grading.items.push({ordinal:145,judge:false,verification_id:null,billing:'released',settlement_id:null,
      held:null,amount:null,previous_amount:null,model:null,environment:null,input_tokens:null,output_tokens:null});
  }
  const initialReport=reportFixture(manifest);
  const reportTrial=initialReport.items[0]!.trial_id;
  let denyAfterGrade=false;
  const evidencePaths=[revision,initialReport.progress.items[0]!.verification!.id];
  manifest.tasks[0]!.version_id=otherSession;
  manifest.tasks[0]!.version_sha256=hash('program');
  let download:Record<string,unknown>={};
  let refuse=false;
  let firstPageReads=0;
  const sampleScore={id:revision,reason:'matched',state:'passed' as const};
  const path='/v1/organizations/'+org+'/projects/'+project+'/experiments';
  const grade={version_id:otherSession,available:2};
  const grading={dataset_id:revision,versions:[grade]};
  let inventory=grading;
  const keys:string[]=[];
  const bodies:unknown[]=[];
  let broken=false,allowed=true;
  let candidateChange:Record<string,unknown>={};
  let delayPreview:(()=>Promise<void>)|undefined;
  const commandKeys:string[]=[];
  const client=new DesktopWorkbench(origin,'fixture-token',Date.now()+60000,async(url,init)=>{
    const p=new URL(String(url)).pathname;
    if(p==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(p==='/v1/workbench/evaluation-projects') return Response.json({items:[
      {organization_id:org,project_id:project,can_submit:allowed,can_publish:allowed}],next_cursor:null});
    if(p==='/v1/workbench/deployments') return Response.json({deployments:roots.map((session_id,i)=>({
      id:ids[i],session_id,organization_id:org,project_id:project,harness:i?'octop':'hermes',name:'Test '+i,
      configuration_revision_id:revision,deployment_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision,
      ...(i===1 ? candidateChange : {}),
    }))});
    if(p===path.replace('/experiments','/execution-workspaces/preview')) {
      const body=JSON.parse(String(init?.body));
      assert.equal(body.dataset_id,manifest.dataset.id);
      return Response.json({organization_id:org,project_id:project,platform_epoch:revision,grading:inventory,
        items:roots.slice(0,2).map(session_id=>({session_id,mode:'managed'}))});
    }
    if(p===path+'/preview') {
      const proposal=JSON.parse(String(init?.body));
      if(proposal.rerun_of) {
        replay=structuredClone(manifest);
        replay.draft=proposal;
        if(wrongGrade==='drift'||wrongGrade==='blocked') replay.candidates[0]!.pin!.model='changed';
        if(wrongGrade==='blocked') replay.blockers=['source_candidates'];
        if(wrongGrade==='loweredHold') Object.assign(replay.budget.spend!,{verification_count:119,planned_hold:'149.75'});
        if(wrongGrade==='balance'||wrongGrade==='spendBlocker') replay.budget.spend!.remaining='149.999999999999';
        if(wrongGrade==='spendBlocker') replay.blockers=['spend'];
        return Response.json(seal(replay));
      }
      manifest.draft=proposal;
      const altered=structuredClone(seal(manifest));
      if(['needsApproval','noWriter','noFileAccess','approvedWriter'].includes(wrongGrade)) {
        altered.tasks[0]!.verifier='file';
        for(const [i,candidate] of altered.candidates.entries()) {
          if(!candidate.pin) continue;
          candidate.accepts_files=i!==0||wrongGrade!=='noFileAccess';
          candidate.pin.capabilities.push('files','tool_approval');
          candidate.pin.approval_enabled=i!==0||wrongGrade!=='needsApproval';
          candidate.pin.tool_policy={read_inputs:true,clarify:false,
            write_output:i===0&&wrongGrade==='noWriter'?'disabled':'approval'};
        }
      }
      if(wrongGrade==='deploymentApproval') altered.candidates[1]!.pin!.required_capabilities=['tool_approval'];
      if(wrongGrade==='taskApproval'||wrongGrade==='excludedApproval') altered.tasks[1]!.require_approval=true;
      if(wrongGrade==='excludedApproval') {
        for(const t of altered.trials) if(t.task===2 && t.candidate!==3) t.issues=['approval'];
        altered.eligible=114;
        Object.assign(altered.budget.spend!,{verification_count:114,planned_hold:'142.5'});
      }
      if(wrongGrade==='changedInput') altered.tasks[0]!.input_sha256='b'.repeat(64);
      if(wrongGrade==='unpricedGrades') {
        const spend=altered.budget.spend!;
        delete spend.verification_count;
        delete spend.per_verification_hold;
        spend.planned_hold='120';
      }
      if(wrongGrade==='hold') altered.budget.spend!.planned_hold='149.999999999999';
      if(wrongGrade==='stableBaseline') {
        const [first,second,third]=altered.candidates;
        first!.pin!.stage='stable';
        second!.pin!.stage='stable';
        third!.pin={...second!.pin!,session_id:third!.session_id,deployment_id:third!.deployment_id};
        third!.issues=[];
        for(const task of altered.tasks) Object.assign(task,{version_id:revision,version_sha256:hash('exact_text')});
        for(const trial of altered.trials) trial.issues=[];
        altered.eligible=180;
        Object.assign(altered.budget,{project_remaining:180,organization_remaining:180});
        Object.assign(altered.budget.spend!,{verification_count:180,planned_hold:'225',remaining:'225'});
      }
      if(wrongGrade==='projectLimit') altered.budget.project_remaining=119;
      if(wrongGrade==='orgLimit') altered.budget.organization_remaining=119;
      if(wrongGrade==='noConcurrencyBlock') altered.budget.concurrent_limit=1;
      if(wrongGrade==='maskedSpend'||wrongGrade==='limited') {
        altered.budget.project_remaining=119;
        altered.budget.spend!.remaining='149.999999999999';
        altered.blockers=wrongGrade==='limited'?['quota','spend']:['quota'];
      }
      if(wrongGrade==='duplicateTask') altered.tasks[19]!.id=altered.tasks[0]!.id;
      if(wrongGrade==='inconsistent') {
        altered.trials[1]!.issues=['files'];
        altered.eligible--;
      }
      if(wrongGrade==='reordered') [altered.trials[0],altered.trials[1]]=[altered.trials[1]!,altered.trials[0]!];
      if(broken) altered.trials=altered.trials.slice(1);
      if(delayPreview) await delayPreview();
      return Response.json(wrongGrade==='changedInput'?altered:seal(altered));
    }
    if(p===path+'/'+earlierId) {
      const peer=earlier();
      if(wrongGrade==='fault') {peer.draft.purpose='reliability';seal(peer);}
      return Response.json({...experiment,manifest:peer});
    }
    if(p===path+'/'+earlierId+'/report') {
      if(refuse) return Response.json({},{status:404});
      return Response.json(reportFixture(wrongGrade==='different'?manifest:earlier()));
    }
    if(p===path+'/'+manifest.draft.experiment_id) return Response.json(wrongGrade==='changedBudget'
      ?{...experiment,manifest:{...manifest,budget:{...manifest.budget,project_remaining:23}}}:experiment);
    const resultPath=path.slice(0,-'/experiments'.length)+'/runs/'+manifest.draft.experiment_id;
    if(p===path+'/'+manifest.draft.experiment_id+'/report') {
      const data=reportFixture(manifest);
      if(wrongGrade==='denominator') data.summary.final.planned=120;
      if(wrongGrade==='reviewed'||wrongGrade==='reviewWithoutGrade') {
        data.progress.items[wrongGrade==='reviewed'?0:144]!.review_count=2;
        data.summary.reviewed=1;
      }
      // Trial 145 is outside the 30 bills embedded in the live report.
      if(wrongGrade.startsWith('late')) {
        const trial=data.progress.items[144]!;
        trial.run_id=wrongGrade==='lateRun'?data.progress.items[0]!.run_id:org;
        trial.session_id=wrongGrade==='lateSession'?data.progress.items[0]!.session_id:key;
        data.items[144]!.first_attempt_id=wrongGrade==='lateAttempt'?data.progress.items[0]!.retry!.attempt_id:deployment;
        if(wrongGrade==='lateMissing') {
          trial.state='succeeded';
          Object.assign(data.items[144]!,{execution_ms:200,first:'missing',final:'missing'});
          missingGradeUsage(data.usage);
        } else {
          data.usage.admitted++;
          data.usage.billing.unpriced++;
          if(wrongGrade!=='lateCount') data.usage.usage.attempts++;
        }
      }
      if(wrongGrade==='trialDrift') data.items[0]!.trial_id=key;
      if(wrongGrade==='order') data.items[0]!.repetition=3;
      if(wrongGrade==='first') data.items[0]!.first='passed';
      if(wrongGrade==='attempt') data.items[0]!.first_attempt_id=org;
      if(wrongGrade==='billDuration') data.progress.items[0]!.retry!.first_environment_ms++;
      if(wrongGrade==='billAttempt') data.usage.items[0]!.attempts[1]!.attempt_id=org;
      if(wrongGrade==='billGrade') data.usage.grading.items[0]!.verification_id=org;
      if(wrongGrade==='releasedPass') {
        const g=data.usage.grading;
        Object.assign(g.items[0]!,{billing:'released',amount:null,settlement_id:null,model:null,environment:null,previous_amount:null});
        Object.assign(g,{settled:0,corrected:0,released:1,model:null,environment:null,amount:null,combined_amount:data.usage.billing.amount});
      }
      if(wrongGrade==='wrongVerifier') data.progress.items[0]!.verification!.checks=[true];
      if(wrongGrade==='billMissing') data.usage.grading.items=[];
      if(wrongGrade==='billAmounts') data.usage.items[0]!.attempts[1]!.environment='0.13';
      if(wrongGrade==='ledgerTotal') data.usage.usage.environment_ms='902';
      return Response.json(data);
    }
    if(p===resultPath) return Response.json({
      ...(wrongGrade==='cleared'?{history_removed:true}:wrongGrade==='missingPrompt'?{}:
        {prompt:wrongGrade==='wrongPrompt'?'original request\n':'original request'}),
      last_seq:tracing?19:1,events_pruned_through:tracing?2:0,run:{
      id:manifest.draft.experiment_id,scope:{organization_id:org,project_id:project},session_id:otherSession,
      revision:3,deployment_revision_id:revision,configuration_revision_id:revision,input_snapshot_id:key,
      configuration_sha256:wrongGrade==='pin'?'0'.repeat(64):manifest.candidates[0]!.pin!.configuration_sha256,
      workspace_id:key,active_attempt_id:wrongGrade==='differentAttempt'?org:firstSession,
      state:wrongGrade==='differentTerminal'?'cancelled':'succeeded'}});
    if(p===resultPath+'/events') replyReads++;
    if(tracing && p===resultPath+'/events') {
      const query=new URL(String(url)).searchParams;
      const after=Number(query.get('after')),limit=Number(query.get('limit'));
      const run_id=manifest.draft.experiment_id;
      const events=Array.from({length:limit},(_,i)=>{
        const seq=after+i+1;
        if(seq===4 && wrongGrade==='terminalMismatch') return {
          event_id:'a0000000-0000-4000-8000-000000000004',run_id,seq,persisted_at:'2026-12-21T00:00:00.000Z',
          platform:{type:'run.status_changed',payload:{state:'failed'}}};
        const type=seq===3?'tool.started':seq===19?'tool.completed':seq===4?'private.event':'text.delta';
        return {event_id:'a0000000-0000-4000-8000-'+String(seq).padStart(12,'0'),run_id,seq,
          persisted_at:'2026-12-21T00:00:00.000Z',source:{type,scope:{organization_id:org,project_id:project},run_id,
            attempt_id:wrongGrade==='foreignAttempt'?org:
              wrongGrade==='undispatchedEvents'?manifest.dataset.id:manifest.candidates[0]!.session_id,
            stream_id:revision,runtime_instance_id:otherSession,source_seq:seq,
            payload:{tool_call_id:'private-call',tool_name:'private-tool',text:'private-response',outcome:'succeeded',elapsed_ms:50}}};
      });
      return Response.json({run_id,events,next_after:after+limit,has_more:wrongGrade==='truncated'?false:after+limit<19});
    }
    if(p===resultPath+'/events') return Response.json({run_id:manifest.draft.experiment_id,events:[
      {run_id:manifest.draft.experiment_id,seq:1,source:{run_id:manifest.draft.experiment_id,type:'text.delta',payload:{text:'original reply'}}}],
      next_after:1,has_more:false});
    if(evidencePaths.some(id=>p===path+'/'+manifest.draft.experiment_id+'/evidence/'+id)) {
      if(refuse) return Response.json({},{status:403});
      if(wrongGrade==='offlineArchive') return Response.json({},{status:503});
      if(denyAfterGrade) refuse=true;
      const document=JSON.stringify(download);
      return Response.json({document,sha256:broken?'0'.repeat(64):hash(document)});
    }
    if(p===path+'/'+manifest.draft.experiment_id+'/reviews') {
      if(init?.method==='POST') {
        const data=JSON.parse(String(init.body));
        reviewWrites.push(new Headers(init.headers).get('idempotency-key')!);
        return Response.json({...data,id:data.revision?revision:org,author_id:project,revision:broken?3:data.revision+1,created_at:'2026-12-21T00:00:00.000Z'});
      }
      const ordinal=Number(new URL(String(url)).searchParams.get('ordinal'));
      const evidence={agent_attempt_id:broken?revision:key,artifact_sha256:null,experiment_id:manifest.draft.experiment_id,
        ordinal,output:'answer',output_sha256:hash('answer'),prompt:'question',run_id:run,sha256:manifest.sha256,
        success_condition:'correct',trial_id:reportTrial,verification:sampleScore};
      evidenceDigest=hash(JSON.stringify(evidence));
      return Response.json({evidence,evidence_sha256:evidenceDigest,records:[],revision:0,next_before:null});
    }
    if(p===path+'/'+manifest.draft.experiment_id+'/usage') {
      if(refuse) return Response.json({},{status:403});
      const report=usageFixture(manifest,Number(new URL(String(url)).searchParams.get('after')));
      if(wrongGrade==='lateMissing') missingGradeUsage(report);
      if(wrongGrade==='ledgerTotal') report.usage.environment_ms='902';
      if(wrongGrade==='undispatchedTokens') {
        Object.assign(report.items[0]!.attempts[0]!,{input_tokens:4,output_tokens:2,total_tokens:6});
        Object.assign(report.usage,{inputs_known:1,outputs_known:1,tokens_known:1,input_tokens:'4',output_tokens:'2',total_tokens:'6'});
      }
      if(wrongGrade==='liveDuration') {
        const [first,second]=report.items[0]!.attempts;
        [first!.environment_ms,second!.environment_ms]=[second!.environment_ms,first!.environment_ms];
      }
      if(wrongGrade==='liveAttempt') report.items[0]!.attempts[1]!.attempt_id=org;
      if(wrongGrade==='liveGrade') report.grading.items[0]!.verification_id=org;
      if(wrongGrade==='retryInvoice') report.items[0]!.attempts[1]!.environment='0.13';
      if(wrongGrade==='missingZero') report.items[0]!.attempts[0]!.model=null;
      if(wrongGrade==='releasedInvoice') report.grading.items[0]!.billing='released';
      if(wrongGrade==='releasedRun') {
        Object.assign(report.billing,{settled:0,corrected:0,released:1,model:null,environment:null,amount:null});
        report.grading.combined_amount=report.grading.amount;
        const bill=report.items[0]!;
        Object.assign(bill,{billing:'released',amount:null,settlement_id:null,previous_amount:null});
        for(const a of bill.attempts) Object.assign(a,{model:null,environment:null});
      }
      if(wrongGrade==='noInvoice') report.grading.items[0]!.settlement_id=null;
      if(wrongGrade==='pendingInvoice') report.grading.items[0]!.held='0.25';
      if(wrongGrade==='wrongLimit') report.billing.over_limit=false;
      if(wrongGrade==='duplicateRun') {
        report.admitted++;
        report.billing.released++;
        Object.assign(report.items[1]!,{run_id:report.items[0]!.run_id,billing:'released'});
      }
      if(wrongGrade==='pageDrift'&&report.items[0]!.ordinal===31) report.usage.environment_ms='904';
      if(wrongGrade==='reissued'&&report.items[0]!.ordinal===1&&++firstPageReads===2)
        report.items[0]!.settlement_id=org;
      if(broken) report.items[0]!.attempts.reverse();
      if(wrongGrade==='sum') report.grading.combined_amount='0.14';
      if(wrongGrade==='trial') report.grading.items[0]!.ordinal=2;
      if(wrongGrade==='removed') Object.assign(report,{report_removed:true});
      if(wrongGrade==='judge') report.grading.items[0]!.judge=true;
      return Response.json(report);
    }
    if(p===path+'/'+manifest.draft.experiment_id+'/execution') {
      if(init?.method!=='POST') return Response.json(retryProgress??executionFixture(manifest,'planned',0));
      commandKeys.push(new Headers(init.headers).get('idempotency-key')!);
      if(retryProgress?.can_delegate_stop) {
        assert.deepEqual(JSON.parse(String(init.body)),{action:'cancel',revision:1,sha256:manifest.sha256,administrator_reason:'maintenance'});
        return Response.json({...retryProgress,state:'cancelling',revision:2});
      }
      assert.deepEqual(JSON.parse(String(init.body)),{action:'start',revision:0,sha256:manifest.sha256});
      const progress=executionFixture(manifest,'running',1);
      if(commandKeys.length===1) throw Error('lost receipt');
      if(broken) progress.items.pop();
      return Response.json(progress);
    }
    assert.equal(p,path);
    keys.push(new Headers(init!.headers).get('idempotency-key')!);
    bodies.push(JSON.parse(String(init!.body)));
    if(keys.length===1||keys.length===3) throw Error('lost');
    return Response.json(replay?{...experiment,manifest:replay}:experiment);
  },build);
  const directory={action:'projects',cursor:null};
  const {experiment_id:_,...draft}=manifest.draft;
  const preview={action:'preview',projectId:project,draft};
  const confirm={action:'confirm',projectId:project,sha256:manifest.sha256};
  assert.equal((await client.list()).ok,true);
  assert.equal((await client.experiment(preview)).ok,false);
  assert.equal((await client.dataset(directory)).ok,true);
  assert.equal((await client.experiment({...preview,draft:{...draft,session_ids:[key]}})).ok,false);
  broken=true;
  assert.equal((await client.experiment(preview)).ok,false);
  assert.equal((await client.experiment(confirm)).ok,false);
  broken=false;
  for(wrongGrade of ['needsApproval','noWriter','noFileAccess','deploymentApproval','taskApproval',
      'projectLimit','orgLimit','maskedSpend','changedInput','duplicateTask','inconsistent','reordered','hold','unpricedGrades']) {
    assert.deepEqual(await client.experiment(preview),{ok:false,error:'invalid_workbench_response'},wrongGrade);
    assert.equal((await client.experiment({...confirm,sha256:manifest.sha256})).ok,false);
  }
  wrongGrade='excludedApproval';
  const excluded=await client.experiment(preview);
  assert.ok(excluded.ok&&'manifest' in excluded&&excluded.manifest.eligible===114);
  wrongGrade='approvedWriter';
  assert.ok((await client.experiment(preview)).ok);
  wrongGrade='noConcurrencyBlock';
  assert.deepEqual(await client.experiment({...preview,draft:{...draft,concurrency:2}}),{ok:false,error:'invalid_workbench_response'});
  wrongGrade='limited';
  const limited=await client.experiment(preview);
  assert.ok(limited.ok&&'manifest' in limited&&limited.manifest.blockers.includes('quota'));
  assert.equal((await client.experiment({...confirm,sha256:limited.manifest.sha256})).ok,false);
  wrongGrade='';
  // All eligible candidates are preview releases. A baseline may show them
  // as incompatible, but must never dispatch them.
  assert.deepEqual(await client.experiment({...preview,draft:{...draft,purpose:'baseline'}}),{ok:false,error:'invalid_workbench_response'});
  wrongGrade='stableBaseline';
  const exact=await client.experiment({...preview,draft:{...draft,purpose:'baseline',concurrency:4,max_spend:'225.000000000000'}});
  assert.ok(exact.ok&&'manifest' in exact&&exact.manifest.eligible===180&&!exact.manifest.blockers.length);
  wrongGrade='';
  assert.equal(keys.length,0);
  assert.deepEqual(await client.experiment(preview),{ok:true,manifest});
  const resources={action:'availability',projectId:project,id:manifest.draft.experiment_id,sha256:manifest.sha256};
  const checked=await client.experiment(resources);
  assert.ok(checked.ok && 'availability' in checked);
  assert.deepEqual(checked.availability.grading,grading);
  for(inventory of [{...grading,dataset_id:run},{...grading,versions:[{...grade,version_id:run}]},
      {...grading,versions:[grade,{...grade,available:1}]}]) {
    assert.deepEqual(await client.experiment(resources),{ok:false,error:'invalid_workbench_response'});
  }
  inventory=grading;
  for (const change of [{can_submit:false},{session_id:org},{deployment_revision_id:run},{handoff_mode:'reserved'}]) {
    assert.deepEqual(await client.experiment(preview),{ok:true,manifest});
    candidateChange=change;
    assert.equal((await client.list()).ok,true);
    candidateChange={};
    assert.equal((await client.list()).ok,true);
    assert.deepEqual(await client.experiment({...confirm,sha256:manifest.sha256}),{ok:false,error:'experiment_changed'});
    assert.equal(keys.length,0,'expired matrix posted a confirmation');
  }
  let release!:()=>void;
  const pending=new Promise<void>(started=>{
    delayPreview=()=>new Promise<void>(resume=>{release=resume;started();});
  });
  const late=client.experiment(preview);
  await pending;
  delayPreview=undefined;
  candidateChange={configuration_revision_id:run};
  assert.equal((await client.list()).ok,true);
  candidateChange={};
  assert.equal((await client.list()).ok,true);
  release();
  assert.deepEqual(await late,{ok:false,error:'experiment_changed'});
  assert.deepEqual(await client.experiment({...confirm,sha256:manifest.sha256}),{ok:false,error:'experiment_changed'});
  assert.deepEqual(await client.experiment(preview),{ok:true,manifest});
  assert.equal((await client.list()).ok,true);
  confirm.sha256=manifest.sha256;
  assert.equal(new Set(manifest.trials.map(t=>[t.task,t.candidate,t.repetition].join('/'))).size,180);
  assert.equal((await client.experiment({...confirm,sha256:'0'.repeat(64)})).ok,false);
  assert.equal(keys.length,0);
  assert.equal((await client.experiment(confirm)).ok,false);
  assert.deepEqual(await client.experiment(confirm),{ok:true,experiment});
  assert.ok(keys[0] && keys[0]===keys[1]);
  assert.deepEqual(bodies,Array(2).fill({draft:manifest.draft,sha256:manifest.sha256}));
  assert.equal((await client.experiment(confirm)).ok,false);
  const read={action:'progress',projectId:project,id:manifest.draft.experiment_id};
  wrongGrade='changedBudget';
  assert.deepEqual(await client.experiment({...read,action:'read'}),{ok:false,error:'invalid_workbench_response'});
  wrongGrade='';
  const control={...read,action:'control',command:{action:'start',revision:0,sha256:manifest.sha256}};
  assert.deepEqual(await client.experiment(read),{ok:true,progress:executionFixture(manifest,'planned',0)});
  assert.equal((await client.experiment({...control,id:revision})).ok,false);
  assert.equal((await client.experiment({...control,command:{...control.command,sha256:'0'.repeat(64)}})).ok,false);
  assert.deepEqual([...commandKeys],[]);
  assert.equal((await client.experiment(control)).ok,false);
  broken=true;
  assert.equal((await client.experiment(control)).ok,false);
  broken=false;
  assert.deepEqual(await client.experiment(control),{ok:true,progress:executionFixture(manifest,'running',1)});
  assert.ok(commandKeys[0] && commandKeys.length===3 && new Set(commandKeys).size===1);
  retryProgress={...executionFixture(manifest,'paused',1),can_control:false,can_delegate_stop:true};
  assert.deepEqual(await client.experiment(read),{ok:true,progress:retryProgress});
  const stop={action:'cancel',revision:1,sha256:manifest.sha256,administrator_reason:'maintenance'};
  assert.equal((await client.experiment({...control,command:{...stop,action:'resume'}})).ok,false);
  assert.deepEqual(await client.experiment({...control,command:stop}),{ok:true,progress:{...retryProgress,state:'cancelling',revision:2}});
  retryProgress=executionFixture(manifest,'running',1);
  const trial=retryProgress.items.find(t=>t.state==='pending')!;
  Object.assign(trial,{state:'queued',session_id:firstSession,run_id:run,attempt_id:key});
  trial.retry={attempt_id:key,first_attempt_id:revision,reason:'never_authorized',first_environment_ms:120};
  assert.deepEqual(await client.experiment(read),{ok:true,progress:retryProgress});
  // A retry receipt describes history. It does not prove that the current
  // approval or question belongs to a particular active Attempt.
  for (const state of ['waiting_approval','waiting_input'] as const) {
    trial.state=state;
    assert.equal((await client.experiment(read)).ok,true);
    trial.attempt_id=null;
    assert.equal((await client.experiment(read)).ok,false,state+' without an active attempt');
    trial.attempt_id=key;
  }
  const peer=retryProgress.items.find(t=>t.state==='pending')!;
  const original={...peer};
  Object.assign(peer,{session_id:otherSession,run_id:deployment,attempt_id:org,state:'waiting_approval'});
  assert.equal((await client.experiment(read)).ok,true);
  const independent={...peer};
  for(const change of [{session_id:firstSession},{run_id:run},{attempt_id:key},{attempt_id:revision},
    {retry:{...trial.retry,first_attempt_id:key,attempt_id:org}}]) {
    Object.assign(peer,change);
    assert.equal((await client.experiment(read)).ok,false,JSON.stringify(change));
    delete peer.retry;
    Object.assign(peer,independent);
  }
  Object.assign(peer,original);
  Object.assign(trial,{state:'cancelled',attempt_id:null});
  assert.equal((await client.experiment(read)).ok,true,'terminal attempt already released');
  Object.assign(trial,{state:'queued',attempt_id:key});
  trial.retry.first_attempt_id=key;
  assert.equal((await client.experiment(read)).ok,false);
  trial.retry.first_attempt_id=revision;
  trial.attempt_id=org;
  assert.equal((await client.experiment(read)).ok,false);
  const sample={...read,action:'reviews',ordinal:trial.ordinal,before:null};
  assert.equal((await client.experiment(sample)).ok,false);
  Object.assign(trial,{attempt_id:key,state:'succeeded',verification:sampleScore});
  retryProgress.can_review=true;
  assert.equal((await client.experiment(read)).ok,true);
  broken=true;
  assert.equal((await client.experiment(sample)).ok,false);
  broken=false;
  assert.equal((await client.experiment(sample)).ok,true);
  const body={ordinal:trial.ordinal,evidence_sha256:evidenceDigest,revision:0,reason:'evidence mismatch',decision:'fail'};
  const review={...read,action:'review',key,body};
  assert.equal((await client.experiment({...review,body:{...body,ordinal:0}})).ok,false);
  assert.equal((await client.experiment({...review,body:{...body,evidence_sha256:'a'.repeat(64)}})).ok,false);
  broken=true;
  assert.equal((await client.experiment(review)).ok,false);
  broken=false;
  assert.equal((await client.experiment(review)).ok,true);
  // Losing the IPC receipt must still allow an authorized replay, but not
  // a different review based on the previous version.
  assert.equal((await client.experiment(review)).ok,true);
  const second={...review,key:revision,body:{...body,revision:1,reason:'second opinion'}};
  assert.deepEqual(await client.experiment(sample),{ok:false,error:'experiment_changed'},'a delayed version zero page cannot rewind the reviewer');
  assert.equal((await client.experiment(second)).ok,true,'append immediately after the first receipt');
  assert.equal((await client.experiment({...second,body:{...second.body,reason:'changed'}})).ok,false);
  assert.equal((await client.experiment({...second,key:org})).ok,false);
  assert.equal((await client.experiment(review)).ok,false);
  assert.deepEqual(reviewWrites,[key,key,key,revision]);
  retryProgress.can_review=false;
  assert.equal((await client.experiment(read)).ok,true);
  assert.equal((await client.experiment(review)).ok,false);
  const evidenceAction={...read,action:'evidence',ordinal:trial.ordinal,verificationId:revision};
  const evidence={...archiveFixture(manifest,trial),trial_id:reportTrial};
  const sha256=hash(JSON.stringify(evidence));
  for(const altered of [{trial_id:otherSession},{run_id:revision},{ordinal:2},{agent_attempt_id:firstSession},{verifier_revision_id:org},
    {input_sha256:hash('bad')},{program_sha256:hash('bad')},{score:0},{expected:'hidden'},{verification:{...sampleScore,id:firstSession}}]) {
    download={...evidence,...altered};
    assert.equal((await client.experiment(evidenceAction)).ok,false);
  }
  download=evidence;
  broken=true;
  assert.equal((await client.experiment(evidenceAction)).ok,false);
  broken=false;
  assert.deepEqual(await client.experiment(evidenceAction),{ok:true,evidence,sha256});
  const saveFile={...evidenceAction,action:'exportEvidence',sha256};
  assert.deepEqual(await client.experiment(saveFile,async()=>undefined),{ok:true,exported:false});
  const tmp=mkdtempSync(resolve(tmpdir(),'harniqo-verification-'));
  try {
    const output=resolve(tmp,'score.json');
    const picker=async()=>output;
    assert.equal((await client.experiment({...saveFile,sha256:'0'.repeat(64)},picker)).ok,false);
    assert.equal((await client.experiment(saveFile,async()=>{refuse=true;return output;})).ok,false);
    assert.throws(()=>readFileSync(output),{code:'ENOENT'});
    refuse=false;
    assert.deepEqual(await client.experiment(saveFile,picker),{ok:true,exported:true});
    assert.equal(hash(readFileSync(output,'utf8')),sha256);
  } finally {rmSync(tmp,{recursive:true,force:true});}
  retryProgress=undefined;
  const reportAction={...read,action:'report'};
  assert.deepEqual(await client.experiment(reportAction),{ok:true,report:reportFixture(manifest)});
  const reported=reportFixture(manifest);
  const reportArchive=archiveFixture(manifest,reported.progress.items[0]!);
  const inspectGrade={...evidenceAction,ordinal:1,verificationId:reportArchive.verification.id};
  // A self-consistent archive hash cannot establish the Trial identity.
  download={...reportArchive,trial_id:reported.items[1]!.trial_id};
  assert.equal((await client.experiment(inspectGrade)).ok,false,'evidence must belong to the selected trial');
  download={...reportArchive,trial_id:reported.items[0]!.trial_id};
  assert.equal((await client.experiment(inspectGrade)).ok,true);
  const cost={...read,action:'usage',after:0,reportAsOf:reportFixture(manifest).usage.as_of};
  assert.deepEqual(await client.experiment(cost),{ok:true,usage:usageFixture(manifest,0)});
  for(wrongGrade of ['liveDuration','liveAttempt','liveGrade']) {
    assert.equal((await client.experiment(cost)).ok,false,wrongGrade);
  }
  wrongGrade='';
  assert.equal((await client.experiment({...cost,reportAsOf:'2026-12-20T00:00:00.000Z'})).ok,false);
  const drill={...read,action:'trialRun',ordinal:1,runId:manifest.draft.experiment_id,reportAsOf:cost.reportAsOf};
  for(wrongGrade of ['differentAttempt','differentTerminal']) {
    assert.deepEqual(await client.experiment(drill),{ok:false,error:'cursor_expired'},wrongGrade);
  }
  wrongGrade='';
  assert.deepEqual(await client.experiment({...drill,reportAsOf:'2026-12-20T00:00:00.000Z'}),{ok:false,error:'cursor_expired'});
  // Valid archive, identical trial, attempt and score. Even a lost newline
  // changes the exact bytes that were submitted to the independent verifier.
  download={...download,output_sha256:hash('original reply\n')};
  assert.deepEqual(await client.experiment(drill),{ok:false,error:'verification_reply_mismatch'});
  download={...download,output_sha256:hash('original reply')};
  const before=replyReads;
  for(wrongGrade of ['wrongPrompt','missingPrompt']) {
    assert.deepEqual(await client.experiment(drill),{ok:false,error:'trial_input_mismatch'},wrongGrade);
  }
  wrongGrade='cleared';
  const cleared=await client.experiment(drill);
  assert.ok(cleared.ok&&'run' in cleared&&cleared.run.historyRemoved&&!cleared.run.reply);
  assert.equal(cleared.inputCheck,'removed');
  assert.deepEqual(cleared.checkedGrades,[]);
  assert.equal(replyReads,before,'unverified or removed input must not trigger a reply read');
  wrongGrade='';
  broken=true;
  assert.deepEqual(await client.experiment(drill),{ok:false,error:'invalid_workbench_response'});
  broken=false;
  wrongGrade='offlineArchive';
  assert.deepEqual(await client.experiment(drill),{ok:false,error:'business_unavailable'});
  wrongGrade='';
  refuse=true;
  assert.deepEqual(await client.experiment(drill),{ok:false,error:'access_denied'});
  refuse=false;
  const opened=await client.experiment(drill);
  assert.ok(opened.ok && 'run' in opened && opened.run.reply==='original reply' && opened.run.prompt==='original request');
  assert.equal(opened.inputCheck,'matched');
  assert.deepEqual('checkedGrades' in opened&&opened.checkedGrades,['verification']);
  const reference={action:'reference',projectId:project,id:earlierId,sha256:earlier().sha256,currentId:read.id};
  assert.equal((await client.experiment({...reference,currentId:earlierId})).ok,false);
  assert.equal((await client.experiment({...reference,sha256:manifest.sha256})).ok,false);
  for(wrongGrade of ['fault','different']) assert.equal((await client.experiment(reference)).ok,false);
  wrongGrade='';
  refuse=true;
  assert.equal((await client.experiment(reference)).ok,false);
  refuse=false;
  assert.deepEqual(await client.experiment(reference),{ok:true,reference:{manifest:earlier(),report:reportFixture(earlier())}});
  const exchange={...read,action:'exportExperiment',sha256:manifest.sha256,asOf:reportFixture(manifest).usage.as_of};
  const trace={...exchange,action:'exportTrace',ordinal:1,runId:drill.runId};
  const files=mkdtempSync(resolve(tmpdir(),'harniqo-exchange-'));
  try {
    const file=resolve(files,'report.json'),timeline=resolve(files,'trace.json');
    const proof=resolve(files,'grade.json'),digest=hash(JSON.stringify(download));
    assert.deepEqual(await client.experiment({...inspectGrade,action:'exportEvidence',sha256:digest},
      async()=>proof),{ok:true,exported:true});
    const save=async()=>file;
    assert.deepEqual(await client.experiment(exchange,async()=>undefined),{ok:true,exported:false});
    assert.equal((await client.experiment({...exchange,asOf:'stale'},save)).ok,false);
    assert.equal((await client.experiment({...exchange,sha256:'0'.repeat(64)},save)).ok,false);
    assert.equal((await client.experiment(exchange,async()=>file+'.txt')).ok,false);
    assert.equal((await client.experiment(exchange,async()=>{refuse=true;return file;})).ok,false);
    refuse=false;
    assert.throws(()=>readFileSync(file),{code:'ENOENT'});
    wrongGrade='removed';
    assert.deepEqual(await client.experiment(exchange,save),{ok:false,error:'history_not_found'});
    wrongGrade='';
    assert.equal((await client.experiment(exchange,save)).ok,false);
    assert.throws(()=>readFileSync(file),{code:'ENOENT'});
    wrongGrade='reviewWithoutGrade';
    assert.equal((await client.experiment(reportAction)).ok,false,'ungraded trial cannot own two reviews');
    wrongGrade='reviewed';
    assert.ok((await client.experiment(reportAction)).ok);
    wrongGrade='';
    assert.deepEqual(await client.experiment(exchange,save),{ok:true,exported:true});
    const bytes=readFileSync(file,'utf8');
    assert.doesNotMatch(bytes,/private-|Service A|model-a|endpoint_ref|price_version|settlement_id|author_id|task-1|fixture-token/);
    const exported=JSON.parse(bytes);
    assert.equal(exported.manifest_sha256,manifest.sha256);
    assert.equal(exported.manifest.trials.length,180);
    assert.equal(exported.manifest.candidates[0].pin.model_sha256,hash(manifest.candidates[0]!.pin!.model));
    assert.equal(exported.report.items.length,180);
    assert.equal(exported.report.execution[0].retry.reason,'not_dispatched');
    assert.equal(exported.report.totals.grading.combined_amount,'0.17');
    assert.equal(exported.report.summary.first.passed,0);
    assert.equal(exported.report.summary.final.passed,1);
    assert.equal(exported.report.summary.reviewed,1);
    assert.equal(exported.report.execution[0].reviews,2);
    assert.equal(exported.report.ledger,undefined);
    const audit=resolve(files,'audit.json');
    const costs={...exchange,action:'candidateCosts'};
    const empty={admitted:0,model:null,environment:null,retry:null,grading:null,amount:null,held:null,
      settled:0,pending:0,unpriced:0,released:0};
    assert.deepEqual(await client.experiment(costs),{ok:true,costs:[
      {...empty,admitted:1,model:'0',environment:'0.14',retry:'0.12',grading:'0.03',amount:'0.17',settled:2},
      empty,empty,
    ]});
    for(const change of [{asOf:'stale'},{sha256:'0'.repeat(64)},{projectId:org},{id:earlierId}])
      assert.equal((await client.experiment({...costs,...change})).ok,false);
    refuse=true;
    assert.equal((await client.experiment(costs)).ok,false);
    refuse=false;
    // All six pages agree with the report, but their attempts add up to 901 ms.
    wrongGrade='ledgerTotal';
    assert.ok((await client.experiment(reportAction)).ok);
    assert.equal((await client.experiment(costs)).ok,false);
    assert.equal((await client.experiment({...exchange,ledger:true},async()=>audit)).ok,false);
    assert.throws(()=>readFileSync(audit),{code:'ENOENT'});
    wrongGrade='';
    assert.ok((await client.experiment(reportAction)).ok);
    wrongGrade='pageDrift';
    assert.equal((await client.experiment(costs)).ok,false);
    assert.equal((await client.experiment({...exchange,ledger:true},async()=>audit)).ok,false);
    assert.throws(()=>readFileSync(audit),{code:'ENOENT'});
    wrongGrade='reissued';
    assert.deepEqual(await client.experiment(costs),{ok:false,error:'cursor_expired'});
    firstPageReads=0;
    assert.deepEqual(await client.experiment({...exchange,ledger:true},async()=>audit),{ok:false,error:'cursor_expired'});
    assert.throws(()=>readFileSync(audit),{code:'ENOENT'});
    wrongGrade='';
    assert.deepEqual(await client.experiment({...exchange,ledger:true},async()=>audit),{ok:true,exported:true});
    const batch={...exchange,ledger:true,withEvidence:true};
    const parent=async(name:string,directory?:boolean)=>{
      assert.ok(directory&&name.startsWith('harniqo-audit-'));
      return files;
    };
    const before=readdirSync(files);
    assert.deepEqual(await client.experiment(batch,async()=>undefined),{ok:true,exported:false});
    assert.equal((await client.experiment({...batch,ledger:false},parent)).ok,false);
    assert.equal((await client.experiment({...batch,asOf:'stale'},parent)).ok,false);
    assert.deepEqual(await client.experiment(batch,async()=>audit),{ok:false,error:'folder_save_failed'});
    const original=download;
    for(download of [{...original,trial_id:reported.items[1]!.trial_id},
      {...original,stop:{...reportArchive.stop,method:'libvirt_absent_without_dispatch'}}]) {
      assert.equal((await client.experiment(batch,parent)).ok,false);
    }
    download=original;
    broken=true;
    assert.equal((await client.experiment(batch,parent)).ok,false);
    broken=false;
    denyAfterGrade=true;
    assert.deepEqual(await client.experiment(batch,parent),{ok:false,error:'access_denied'});
    denyAfterGrade=false;
    refuse=false;
    assert.deepEqual(readdirSync(files),before,'never publish a partial set or leave staging files');
    const exportedSet=await client.experiment(batch,parent);
    assert.ok(exportedSet.ok&&'exported' in exportedSet&&exportedSet.exported);
    const [folder]=readdirSync(files).filter(n=>!before.includes(n));
    assert.ok(folder&&folder.startsWith('harniqo-'));
    const group=resolve(files,folder);
    const gradeName='harniqo-verification-'+reportArchive.verification.id+'.json';
    const reportName='harniqo-audit-'+exchange.id+'.json';
    assert.deepEqual(readdirSync(group).sort(),[reportName,gradeName]);
    assert.deepEqual(readFileSync(resolve(group,reportName)),readFileSync(audit));
    assert.deepEqual(readFileSync(resolve(group,gradeName)),readFileSync(proof));
    const roundTrip=await (await import('@harniqo/client/experiment-reader')).readLocalReport(
      readdirSync(group).map(n=>resolve(group,n)));
    assert.equal(roundTrip.rows.length,180);
    assert.equal(roundTrip.rows[0]!.evidence?.sha256,digest);
    assert.equal(roundTrip.rows.filter(row=>row.evidence).length,1);
    const {readAuditFolder}=await import('@harniqo/client/experiment-reader');
    assert.deepEqual(await readAuditFolder(group),roundTrip);
    // Picking just the report is still useful. Opening the entire export
    // must never silently fall back to a report with missing evidence.
    const incomplete=mkdtempSync(resolve(files,'incomplete-'));
    writeFileSync(resolve(incomplete,reportName),readFileSync(audit));
    await assert.rejects(readAuditFolder(incomplete));
    writeFileSync(resolve(incomplete,gradeName),JSON.stringify({...download,trial_id:reported.items[1]!.trial_id}));
    await assert.rejects(readAuditFolder(incomplete));
    const renamed=mkdtempSync(resolve(files,'renamed-'));
    writeFileSync(resolve(renamed,reportName),readFileSync(audit));
    writeFileSync(resolve(renamed,'harniqo-verification-'+org+'.json'),readFileSync(proof));
    await assert.rejects(readAuditFolder(renamed));
    if(process.platform!=='win32') {
      const linked=mkdtempSync(resolve(files,'linked-'));
      writeFileSync(resolve(linked,reportName),readFileSync(audit));
      symlinkSync(proof,resolve(linked,gradeName));
      await assert.rejects(readAuditFolder(linked));
    }
    const ledger=JSON.parse(readFileSync(audit,'utf8')).report.ledger;
    assert.equal(ledger.length,6);
    assert.deepEqual(ledger[5],usageFixture(manifest,150));
    tracing=true;
    const saveTrace=async()=>timeline;
    assert.equal((await client.experiment({...trace,ordinal:2},saveTrace)).ok,false);
    assert.equal((await client.experiment({...trace,runId:org},saveTrace)).ok,false);
    for(wrongGrade of ['foreignAttempt','truncated','pin','differentAttempt','undispatchedEvents']) assert.equal((await client.experiment(trace,saveTrace)).ok,false);
    wrongGrade='';
    assert.equal((await client.experiment(trace,async()=>{refuse=true;return timeline;})).ok,false);
    refuse=false;
    assert.throws(()=>readFileSync(timeline),{code:'ENOENT'});
    assert.deepEqual(await client.experiment(trace,saveTrace),{ok:true,exported:true});
    const log=readFileSync(timeline,'utf8');
    assert.doesNotMatch(log,/private|payload|original reply|fixture-token/);
    const data=JSON.parse(log);
    assert.equal(data.trial_id,exported.report.items[0].trial_id);
    assert.equal(data.pruned_through,2);
    assert.equal(data.last_seq,19);
    assert.equal(data.events.length,17);
    assert.equal(data.events[0].seq,3);
    assert.equal(data.events[1].type,'other');
    assert.equal(data.events[2].characters,16);
    assert.equal(data.events[0].link,1);
    assert.equal(data.events.at(-1).link,1);
    assert.equal(data.events.at(-1).elapsed_ms,50);
    assert.equal(data.events.at(-1).outcome,'succeeded');
    const reader=resolve(require.resolve('@harniqo/client/runtime'),'../../../scripts/contracts/read-exchange.mjs');
    const offline=JSON.parse(execFileSync(process.execPath,[reader,file,timeline],{encoding:'utf8'}));
    assert.deepEqual(offline.final,exported.report.summary.final);
    assert.deepEqual(JSON.parse(execFileSync(process.execPath,[reader,audit,timeline],{encoding:'utf8'})),offline);
    assert.equal(offline.events,17);
    const {readLocalReport}=await import('@harniqo/client/experiment-reader');
    const local=await readLocalReport(file);
    assert.equal(local.hasLedger,false);
    assert.equal(local.accounting,null);
    assert.equal(local.rows.length,180);
    assert.equal(local.rows.filter(row=>row.final==='incompatible').length,60);
    assert.deepEqual(local.summary,exported.report.summary);
    assert.deepEqual(local.rows.map(r=>r.ordinal),Array.from({length:180},(_,i)=>i+1));
    assert.equal(local.rows[0]!.verification,exported.report.execution[0].verification.id);
    assert.equal(local.rows[0]!.grade,exported.report.execution[0].verification.state);
    assert.equal(local.candidates[0]!.parameters_sha256,exported.manifest.candidates[0].pin.parameters_sha256);
    assert.equal(local.candidates[0]!.network_sha256,exported.manifest.candidates[0].pin.network_sha256);
    assert.ok(!('endpoint_ref' in local.candidates[0]!));
    const audited=await readLocalReport(audit);
    assert.equal(audited.hasLedger,true);
    assert.equal(audited.accounting!.totals.grading.combined_amount,'0.17');
    assert.equal(audited.accounting!.bills[0]!.item.attempts[1]!.retry,true);
    assert.equal(audited.accounting!.bills[0]!.grades[0]!.verification_id,audited.rows[0]!.verification);
    assert.equal(audited.accounting!.bills[0]!.grades[0]!.amount,'0.03');
    assert.equal(audited.rows[0]!.wait_ms,exported.report.items[0].wait_ms);
    assert.ok(!JSON.stringify(audited).includes(exported.manifest.candidates[0].deployment_id));
    assert.equal(audited.summary.reviewed,0);
    assert.deepEqual(audited.summary.final,local.summary.final);
    assert.deepEqual(audited.candidates,local.candidates);
    assert.ok(!JSON.stringify(local).includes(exported.manifest.candidates[0].deployment_id));
    const selection=await readLocalReport([timeline,proof,audit]);
    const matched=selection.rows[0]!.evidence!;
    assert.equal(matched.sha256,digest);
    assert.equal(matched.verification.id,selection.accounting!.bills[0]!.grades[0]!.verification_id);
    assert.equal(selection.rows[0]!.trace!.events.length,17);
    assert.deepEqual((await readLocalReport([file,proof])).rows[0]!.evidence,matched);
    assert.ok(selection.rows.slice(1).every(r=>!r.evidence&&!r.judgeEvidence));
    const paired=await readLocalReport([timeline,audit]);
    const pairedRow=paired.rows[0]!;
    assert.equal(pairedRow.trace!.pruned,2);
    assert.equal(pairedRow.trace!.events.length,17);
    assert.equal(pairedRow.trace!.events[0]!.seq,3);
    assert.equal(pairedRow.trace!.events.at(-1)!.origin,'retry');
    assert.equal(pairedRow.trace!.events.at(-1)!.outcome,'succeeded');
    assert.equal(pairedRow.trace!.events.at(-1)!.elapsed_ms,50);
    assert.equal(paired.rows.filter(r=>r.trace).length,1);
    assert.deepEqual((await readLocalReport([file,timeline])).rows,paired.rows);
    assert.deepEqual(paired.accounting,audited.accounting);
    assert.doesNotMatch(JSON.stringify(pairedRow.trace),/attempt_id|trial_id|run_id|payload/);
    for(const paths of [[timeline,timeline,file],[audit,file],[timeline],[],[file,timeline,audit]])
      await assert.rejects(readLocalReport(paths));
    const altered=resolve(files,'foreign-trace.json');
    for(const field of ['experiment_id','trial_id','run_id','first_attempt_id','attempt_id','manifest_sha256','ordinal']) {
      writeFileSync(altered,JSON.stringify({...data,[field]:field==='ordinal'?2:field==='manifest_sha256'?'b'.repeat(64):crypto.randomUUID()}));
      await assert.rejects(readLocalReport([audit,altered]),field);
    }
    const gap=structuredClone(data);
    gap.events.splice(1,1);
    writeFileSync(altered,JSON.stringify(gap));
    await assert.rejects(readLocalReport([altered,file]));
    await assert.rejects(readLocalReport(timeline));
    await assert.rejects(readLocalReport(files));
    const shifted=structuredClone(exported);
    shifted.report.execution[0].reviews=0;
    shifted.report.execution[144].reviews=2;
    const shiftedFile=resolve(files,'moved-reviews.json');
    writeFileSync(shiftedFile,JSON.stringify(shifted));
    await assert.rejects(readLocalReport(shiftedFile));
    assert.throws(()=>execFileSync(process.execPath,[reader,shiftedFile],{stdio:'pipe'}));
    // Keep the denominator and all 60 incompatible outcomes intact. Neither
    // their frozen reasons nor their lack of admission can be rewritten.
    const restricted=structuredClone(exported);
    assert.equal(restricted.report.items.filter((r:{final:string})=>r.final==='incompatible').length,60);
    restricted.manifest.trials[7].issues.push('files');
    writeFileSync(shiftedFile,JSON.stringify(restricted));
    assert.throws(()=>execFileSync(process.execPath,[reader,shiftedFile],{stdio:'pipe'}));
    const admitted=structuredClone(exported);
    admitted.report.execution[7].run_id=org;
    admitted.report.totals.admitted++;
    writeFileSync(shiftedFile,JSON.stringify(admitted));
    assert.throws(()=>execFileSync(process.execPath,[reader,shiftedFile],{stdio:'pipe'}));
    const unexpectedJudge=structuredClone(exported);
    unexpectedJudge.report.execution[0].judge={id:org,state:'verifier_error'};
    writeFileSync(shiftedFile,JSON.stringify(unexpectedJudge));
    assert.throws(()=>execFileSync(process.execPath,[reader,shiftedFile],{stdio:'pipe'}));
    wrongGrade='lateMissing';
    assert.ok((await client.experiment(reportAction)).ok);
    const detail=await client.experiment({...read,action:'usage',after:144,reportAsOf:exchange.asOf});
    assert.ok(detail.ok && 'usage' in detail && detail.usage.items[0]!.run_id===org);
    const missing=resolve(files,'ungraded.json');
    assert.deepEqual(await client.experiment({...exchange,ledger:true},async()=>missing),{ok:true,exported:true});
    const snapshot=JSON.parse(readFileSync(missing,'utf8')).report;
    assert.equal(snapshot.items[144].final,'missing');
    assert.equal(snapshot.execution[144].verification,null);
    assert.deepEqual(snapshot.ledger[4].items[24],detail.usage.items[0]);
    assert.deepEqual(snapshot.ledger[0].items[0].attempts,ledger[0].items[0].attempts);
    assert.deepEqual(JSON.parse(execFileSync(process.execPath,[reader,missing],{encoding:'utf8'})).final,
      {planned:180,valid:1,passed:1,delivered:1,repeated:0,mixed:0});
    wrongGrade='';
    assert.ok((await client.experiment(reportAction)).ok);
    // Even a complete pair of matching tool events cannot belong to an
    // Attempt proven never to have started.
    const moved=structuredClone(data);
    for(const event of moved.events) event.attempt_id=data.first_attempt_id;
    writeFileSync(timeline,JSON.stringify(moved));
    assert.throws(()=>execFileSync(process.execPath,[reader,file,timeline],{stdio:'pipe'}));
    // Partial reattribution and changing an event kind are also invalid.
    for(const change of [{attempt_id:data.first_attempt_id},{type:'subtask.updated',outcome:'completed',elapsed_ms:null},
      {link:null},{type:'run.status_changed',state:'failed',attempt_id:null,link:null,outcome:null,elapsed_ms:null}]) {
      const altered=structuredClone(data);
      Object.assign(altered.events.at(-1),change);
      writeFileSync(timeline,JSON.stringify(altered));
      assert.throws(()=>execFileSync(process.execPath,[reader,file,timeline],{stdio:'pipe'}),JSON.stringify(change));
    }
    wrongGrade='terminalMismatch';
    assert.equal((await client.experiment(trace,saveTrace)).ok,false);
    wrongGrade='';
    tracing=false;
  } finally {rmSync(files,{recursive:true,force:true});}
  assert.equal((await client.experiment({...drill,ordinal:2})).ok,false);
  wrongGrade='pin';
  assert.equal((await client.experiment(drill)).ok,false);
  wrongGrade='lateValid';
  assert.equal((await client.experiment(reportAction)).ok,true,'released Attempt with no active attempt');
  for(wrongGrade of ['lateRun','lateSession','lateAttempt','lateCount','denominator','order','trialDrift','first','attempt',
    'billDuration','billAttempt','billGrade','releasedPass','wrongVerifier','billMissing','billAmounts']) {
    assert.equal((await client.experiment(reportAction)).ok,false,wrongGrade);
  }
  wrongGrade='';
  const usage={...read,action:'usage',after:0};
  assert.deepEqual(await client.experiment(usage),{ok:true,usage:usageFixture(manifest,0)});
  assert.deepEqual(await client.experiment({...usage,after:150}),{ok:true,usage:usageFixture(manifest,150)});
  for(wrongGrade of ['sum','trial','judge','undispatchedTokens','retryInvoice','missingZero',
    'releasedInvoice','releasedRun','noInvoice','pendingInvoice','wrongLimit','duplicateRun']) {
    assert.deepEqual(await client.experiment(usage),{ok:false,error:'invalid_workbench_response'},wrongGrade);
  }
  wrongGrade='';
  assert.equal((await client.experiment({...usage,after:180})).ok,false);
  assert.equal((await client.experiment({...usage,id:revision})).ok,false);
  broken=true;
  assert.equal((await client.experiment(usage)).ok,false);
  broken=false;
  const rerun={...read,action:'rerunPreview',sha256:manifest.sha256};
  assert.equal((await client.experiment({...rerun,sha256:'0'.repeat(64)})).ok,false);
  assert.equal((await client.experiment({...preview,draft:{...draft,rerun_of:{experiment_id:read.id,sha256:manifest.sha256}}})).ok,false);
  for(wrongGrade of ['drift','loweredHold','balance']) {
    assert.deepEqual(await client.experiment(rerun),{ok:false,error:'invalid_workbench_response'},wrongGrade);
    assert.equal((await client.experiment({...confirm,sha256:replay!.sha256})).ok,false);
  }
  wrongGrade='spendBlocker';
  const low=await client.experiment(rerun);
  assert.ok(low.ok&&'manifest' in low&&low.manifest.blockers.includes('spend'));
  assert.equal((await client.experiment({...confirm,sha256:low.manifest.sha256})).ok,false);
  wrongGrade='blocked';
  const drift=await client.experiment(rerun);
  assert.ok(drift.ok&&'manifest' in drift&&drift.manifest.blockers.includes('source_candidates'));
  assert.deepEqual(await client.experiment({...confirm,sha256:drift.manifest.sha256}),{ok:false,error:'invalid_workbench_input'});
  wrongGrade='';
  const next=await client.experiment(rerun);
  assert.ok(next.ok&&'manifest' in next);
  const rerunConfirm={...confirm,sha256:next.manifest.sha256};
  assert.notEqual(next.manifest.draft.experiment_id,read.id);
  assert.deepEqual(next.manifest.draft.rerun_of,{experiment_id:read.id,sha256:manifest.sha256});
  assert.equal((await client.experiment(rerunConfirm)).ok,false);
  assert.deepEqual(await client.experiment(rerunConfirm),{ok:true,experiment:{...experiment,manifest:next.manifest}});
  assert.deepEqual(await client.experiment(rerunConfirm),{ok:false,error:'invalid_workbench_input'});
  assert.equal(keys.length,4);
  assert.ok(keys[2]&&keys[2]===keys[3]&&keys[2]!==keys[0]);
  assert.deepEqual(bodies[2],bodies[3]);
  assert.deepEqual(await client.experiment(reportAction),{ok:true,report:reportFixture(manifest)});
  allowed=false;
  await client.dataset(directory);
  assert.equal((await client.experiment(rerun)).ok,false);
  assert.equal((await client.experiment(preview)).ok,false);
  const reopen={action:'read',projectId:project,id:manifest.draft.experiment_id};
  assert.deepEqual(await client.experiment({...reopen,sha256:'0'.repeat(64)}),{ok:false,error:'experiment_changed'});
  assert.deepEqual(await client.experiment({...reopen,sha256:manifest.sha256}),{ok:true,experiment});
  assert.deepEqual(await client.experiment(reopen),{ok:true,experiment});
});

test('personal task archive requires the reviewed session and key, retries uncertain receipts and rejects scope changes',async()=>{
  const path='/v1/organizations/'+org+'/projects/'+project+'/runs/'+run+'/disposition';
  const item={id:run,state:'failed',revision:3,accepted_at:'2026-12-19T22:11:11.100100Z',prompt_preview:'example',
    unread:true,target:{id:deployment,name:'unit',harness:'openclaw',can_submit:false,organization_id:org,
    project_id:project,session_id:firstSession,configuration_revision_id:revision,deployment_revision_id:revision,
    input_snapshot_id:revision,budget_policy_id:revision}};
  const empty={total:0,linked:0,within_retention:0,retain_until:null};
  const confirmation='a'.repeat(64);
  const data={organization_id:org,project_id:project,run_id:run,session_id:firstSession,scope:'session',confirmation,
    committed:null,runs:2,archived:0,active_runs:0,uncertain_runs:0,pending_writers:0,unsettled_runs:0,managed_instances:0,
    branches:0,effective:{hold:false,days:{inputs:null,history:7,traces:null,artifacts:null,reports:null,audit:null}},
    categories:{history:{...empty,total:2},traces:empty,artifacts:empty,inputs:empty,reports:empty,audit:empty}};
  let calls=0,commits=0,revoked=false;
  const client=new DesktopWorkbench(origin,'fixture',Date.now()+60_000,async(input,init)=>{
    const url=new URL(String(input));
    if(url.pathname==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(url.pathname==='/v1/workbench/tasks') {
      assert.equal(url.searchParams.get('filter'),'archived');
      return Response.json({items:[item],unread_count:0,alerts:[]});
    }
    assert.equal(url.pathname,path);
    assert.equal(new Headers(init?.headers).get('idempotency-key'),key);
    calls++;
    if(revoked) return new Response(null,{status:403});
    if(JSON.parse(String(init?.body)).action==='preview') return Response.json(data);
    const {action}=JSON.parse(String(init?.body));
    if(action==='delete_history'||action==='delete_audit'||action==='delete_reports')
      return Response.json({...data,categories:{...data.categories,[action.slice(7)]:empty,traces:empty},
        committed:{action,changed:action==='delete_history'?2:1}});
    if(JSON.parse(String(init?.body)).action==='delete_inputs')
      return Response.json({...data,categories:{...data.categories,inputs:empty},file_removals:{pending:1,deleted:0},
        committed:{action:'delete_inputs',changed:1}});
    if(JSON.parse(String(init?.body)).action==='delete_traces')
      return Response.json({...data,categories:{...data.categories,traces:empty},committed:{action:'delete_traces',changed:1}});
    if(++commits===1) throw Error('lost');
    return Response.json({...data,archived:2,committed:{action:'archive',changed:2}});
  },build);
  const preview={scope:'session',action:'preview',confirmation:null};
  const archive={scope:'session',action:'archive',confirmation};
  assert.ok((await client.listTasks('archived','')).ok);
  assert.equal((await client.taskDisposition(run,key,archive)).ok,false);
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.equal((await client.taskDisposition(run,key,{...archive,scope:'run'})).ok,false);
  assert.equal((await client.taskDisposition(run,revision,archive)).ok,false);
  assert.equal((await client.taskDisposition(run,key,{...archive,action:'delete'})).ok,false);
  assert.equal(calls,1);
  assert.equal((await client.taskDisposition(run,key,archive)).ok,false);
  assert.ok((await client.taskDisposition(run,key,archive)).ok);
  assert.equal(commits,2);
  const file={scope:'session',action:'delete_inputs',confirmation:'b'.repeat(64)};
  Object.assign(data,{inputs_confirmation:file.confirmation,artifacts_confirmation:'f'.repeat(64)});
  Object.assign(data.effective.days,{inputs:7,artifacts:7});
  Object.assign(data.categories,{inputs:{...empty,total:1,linked:1},artifacts:{...empty,total:1}});
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.equal((await client.taskDisposition(run,key,file)).ok,false);
  Object.assign(data.categories,{inputs:{...empty,total:1}});
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.equal((await client.taskDisposition(run,key,{...file,action:'delete_artifacts'})).ok,false);
  assert.ok((await client.taskDisposition(run,key,file)).ok);
  const trace={scope:'session',action:'delete_traces',confirmation:'d'.repeat(64)};
  Object.assign(data,{trace_confirmation:trace.confirmation});
  Object.assign(data.effective.days,{traces:1});
  data.categories.traces={...empty,total:1};
  data.unsettled_runs=1;
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.equal((await client.taskDisposition(run,key,trace)).ok,false);
  data.unsettled_runs=0;
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.equal((await client.taskDisposition(run,key,{...trace,confirmation})).ok,false);
  assert.ok((await client.taskDisposition(run,key,trace)).ok);
  assert.equal((await client.taskDisposition(run,key,trace)).ok,false);
  const reports={scope:'session',action:'delete_reports',confirmation:'0'.repeat(64)};
  Object.assign(data,{reports_confirmation:reports.confirmation});
  Object.assign(data.effective.days,{reports:7});
  data.categories.reports={...empty,total:1};
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.equal((await client.taskDisposition(run,key,reports)).ok,false);
  Object.assign(data,{report_selection:[{kind:'comparison',id:revision,runs:2,reviews:4}]});
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.ok((await client.taskDisposition(run,key,reports)).ok);
  data.categories.reports=empty;
  const history={scope:'session',action:'delete_history',confirmation:'e'.repeat(64)};
  const audit={scope:'session',action:'delete_audit',confirmation:'c'.repeat(64)};
  Object.assign(data,{history_confirmation:history.confirmation,audit_confirmation:audit.confirmation});
  Object.assign(data.effective.days,{audit:1});
  data.categories.audit={...empty,total:1};
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.equal((await client.taskDisposition(run,key,{...history,confirmation:audit.confirmation})).ok,false);
  assert.ok((await client.taskDisposition(run,key,history)).ok);
  assert.equal((await client.taskDisposition(run,key,audit)).ok,false);
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.ok((await client.taskDisposition(run,key,audit)).ok);
  data.session_id=otherSession;
  assert.deepEqual(await client.taskDisposition(run,key,preview),{ok:false,error:'invalid_workbench_response'});
  data.session_id=firstSession;
  data.uncertain_runs=1;
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  assert.equal((await client.taskDisposition(run,key,archive)).ok,false);
  data.uncertain_runs=0;
  assert.ok((await client.taskDisposition(run,key,preview)).ok);
  revoked=true;
  assert.deepEqual(await client.taskDisposition(run,key,archive),{ok:false,error:'access_denied'});
  revoked=false;
  assert.deepEqual(await client.taskDisposition(run,key,archive),{ok:false,error:'disposition_changed'});
  client.close();
});

test('team mutation requires a current directory, explicit confirmation and exact subject binding', async () => {
  let writes=0, denied=false;
  let pause:Promise<void>|undefined, started:(()=>void)|undefined;
  const workspace=new DesktopWorkbench(origin,'test-token',Date.now()+60000,async(url,init)=>{
    const u=new URL(String(url));
    if(u.pathname==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    assert.equal(u.pathname,'/v1/workbench/team');
    if(init?.method==='POST') {
      writes++;
      assert(new Headers(init.headers).has('idempotency-key'));
      assert.equal(JSON.parse(String(init.body)).target_id,key);
      return Response.json({revision:4,project_id:project,invitation_id:run});
    }
    if (u.searchParams.get('section')==='projects') return Response.json({
      name:'org',authority:'member',organization_id:org,principal_id:firstSession,revision:3,
      section:'projects',project_id:null,next:null,items:[{id:project,name:'Design',manage:true,roles:['maintainer']}],
    });
    assert.equal(u.searchParams.get('project_id'),project);
    if (denied) return new Response(null,{status:403});
    started?.();
    await pause;
    return Response.json({name:'org',authority:'member',organization_id:org,principal_id:firstSession,revision:3,
      section:'members',project_id:project,next:null,items:[{id:key,authority:'member',roles:[]}]});
  },build);
  const command={action:'invite_project',revision:3,organization_id:org,principal_id:firstSession,
    project_id:project,target_id:key,roles:['operator','approver']};
  assert.equal((await workspace.changeTeam(command,async()=>true)).ok,false);
  assert.equal((await workspace.readTeam({section:'members',project_id:project})).ok,true);
  const roster={section:'members',project_id:project};
  let confirmations=0;
  const submit=()=>workspace.changeTeam(command,async()=>{confirmations++;return true;});
  denied=true;
  assert.deepEqual(await workspace.readTeam(roster),{ok:false,error:'access_denied'});
  assert.deepEqual(await submit(),{ok:false,error:'team_changed'});
  denied=false;
  let release!:()=>void;
  pause=new Promise<void>(resolve=>{release=resolve;});
  const pending=new Promise<void>(resolve=>{started=resolve;});
  const older=workspace.readTeam(roster);
  await pending;
  denied=true;
  assert.deepEqual(await workspace.readTeam(roster),{ok:false,error:'access_denied'});
  release();
  assert.deepEqual(await older,{ok:false,error:'team_changed'});
  assert.deepEqual(await submit(),{ok:false,error:'team_changed'});
  assert.equal(confirmations,0);
  assert.equal(writes,0);
  denied=false;
  assert.equal((await workspace.readTeam(roster)).ok,true);
  assert.equal((await workspace.readTeam({section:'navigation'})).ok,true);
  assert.equal((await workspace.readTeam({section:'navigation',project_id:project})).ok,false);
  for(const change of [{organization_id:run},{target_id:run},{roles:['owner']},{principal_id:run},{revision:2}])
    assert.equal((await workspace.changeTeam({...command,...change},async()=>true)).ok,false);
  assert.deepEqual(await workspace.changeTeam(command,async()=>false),{ok:false,error:'cancelled'});
  assert.equal(writes,0);
  assert.equal((await workspace.changeTeam(command,async detail=>detail.includes(key)&&detail.includes(project))).ok,true);
  assert.equal((await workspace.changeTeam(command,async()=>true)).ok,false);
  assert.equal(writes,1);
  workspace.close();
});

test('delegated stop requires a current shared task grant and preserves the same reason on retry', async () => {
  const path='/v1/organizations/'+org+'/projects/'+project+'/runs/'+run;
  let allowed=false;
  const bodies:unknown[]=[];
  const client=new DesktopWorkbench(origin,'fixture',Date.now()+60000,async(input,init)=>{
    const url=new URL(String(input));
    if (url.pathname==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if (url.pathname==='/v1/workbench/tasks') return Response.json({items:[{
      id:run,shared_by:otherSession,revision:3,state:'running',accepted_at:'2026-12-19T22:11:11.100100Z',
      prompt_preview:'shared',unread:true,target:{id:deployment,name:'Hermes',harness:'hermes',can_submit:false,can_stop:allowed,
        organization_id:org,project_id:project,session_id:firstSession,configuration_revision_id:revision,
        deployment_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision}}],unread_count:1,alerts:[]});
    if (url.pathname===path) return Response.json({run:{id:run,state:'running',revision:3,session_id:firstSession,
      scope:{organization_id:org,project_id:project},deployment_revision_id:revision}});
    assert.equal(url.pathname,path+'/stop');
    assert.equal(new Headers(init?.headers).get('idempotency-key'),key);
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length===1) throw Error('lost receipt');
    return Response.json({run_id:run,command_id:revision,state:'stopping',stop_confirmed:false},{status:202});
  },build);
  const reason='工作区需要维护';
  const tasks=await client.listTasks('all','');
  assert.ok(tasks.ok && tasks.items[0]?.sharedBy===otherSession && tasks.items[0].mayStop===false);
  assert.ok((await client.read(run)).ok);
  assert.deepEqual(await client.stop(run,3,key,reason),{ok:false,error:'access_denied'});
  allowed=true;
  assert.ok((await client.listTasks('all','')).ok);
  assert.deepEqual(await client.stop(run,3,key),{ok:false,error:'access_denied'});
  assert.deepEqual(await client.stop(run,3,key,' '),{ok:false,error:'invalid_workbench_input'});
  assert.deepEqual(await client.stop(run,3,key,reason),{ok:false,error:'business_unavailable'});
  assert.deepEqual(await client.stop(run,3,key,'修改理由'),{ok:false,error:'idempotency_conflict'});
  allowed=false;
  assert.ok((await client.listTasks('all','')).ok);
  assert.deepEqual(await client.stop(run,3,key,reason),{ok:false,error:'access_denied'});
  allowed=true;
  assert.ok((await client.listTasks('all','')).ok);
  const retry=await client.stop(run,3,key,reason);
  assert.ok(retry.ok && !retry.receipt.stopConfirmed);
  assert.deepEqual(bodies,Array(2).fill({reason:'administrator_requested',administrator_reason:reason,expected_run_revision:3}));
});

test('audit is read only, binds the authenticated scope and rejects extra data', async () => {
  const requests:string[]=[];
  const log={id:run,actor_id:key,source:'member',kind:'project_access',target_id:key,
    recorded_at:'2026-12-22T10:00:00.000Z',before:{can_submit:false},after:{can_submit:true}};
  let content:object={};
  const transport:typeof fetch=async input=>{
    const url=new URL(String(input));
    if (url.pathname==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild, selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if (url.pathname==='/v1/workbench/team') return Response.json({
      name:'Test',authority:'admin',organization_id:org,principal_id:key,revision:1,
      section:'projects',project_id:null,next:null,items:[],
    });
    if (url.pathname==='/v1/workbench/evaluation-projects') return Response.json({items:[
      {organization_id:org,project_id:project,can_submit:true,can_publish:true}],next_cursor:null});
    if (url.pathname==='/v1/workbench/deployment-projects') return Response.json({
      projects:[{organization_id:org,project_id:project,can_manage:true}],next_cursor:null});
    assert.equal(url.pathname,'/v1/workbench/audit');
    requests.push(url.search);
    return Response.json({organization_id:org,principal_id:key,project_id:url.searchParams.get('project_id'),
      next:null,items:[],...content});
  };
  const client=new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,transport,build);
  assert.equal((await client.readAudit({project_id:null})).ok,false);
  assert.ok((await client.readTeam({section:'projects'})).ok);
  assert.ok((await client.readAudit({project_id:null})).ok);
  assert.ok((await client.listWorkbenchProjects(undefined)).ok);
  const selected=client.switchProject(org+'/'+project)!;
  assert.equal((await selected.readAudit({project_id:project})).ok,false);
  assert.ok((await selected.managementProjects(undefined)).ok);
  for (const query of [{project_id:key},{project_id:project,after:'wrong'},{project_id:project,organization_id:org}])
    assert.equal((await selected.readAudit(query)).ok,false);
  content={items:[log]};
  assert.ok((await selected.readAudit({project_id:project,after:deployment})).ok);
  assert.deepEqual(requests,['','?project_id='+project+'&after='+deployment]);
  for (content of [{organization_id:key},{project_id:key},{next:run},{items:[log,log]},
    {items:[{...log,after:{subject:'must never leave server'}}]},{items:[{...log,actor_id:null}]}]) {
    assert.deepEqual(await selected.readAudit({project_id:project}),{ok:false,error:'invalid_workbench_response'});
  }
  selected.close();
});

test('usage limits distinguish flagged drift from inconsistent holds and duplicate retry costs',async()=>{
  const money={currency:'CNY',amount_limit:'10',held:'2',settled:'8.000000000001',available:'-0.000000000001',
    revision_id:revision,per_run_hold:'1',per_verification_hold:'0.25',awaiting_bills:2,unpriced_runs:'0',
    unpriced_grades:'0',reserved:'1',pending_hold:'1',billed:'8.000000000001',settled_count:'3',corrected_count:'1',
    model:'6.000000000001',environment:'1',storage:null,grading:'1',retry_included:'0.25',
    held_delta:'0',settled_delta:'0',count_delta:'1',alerts:['pending_bills','account_mismatch','over_limit']};
  let statement=money;
  const transport:typeof fetch=async input=>{
    const path=new URL(String(input)).pathname;
    if(path==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(path==='/v1/workbench/deployments') return Response.json({deployments:[{id:deployment,name:'Hermes',harness:'hermes',
      organization_id:org,project_id:project,session_id:firstSession,configuration_revision_id:revision,
      deployment_revision_id:revision,input_snapshot_id:revision,budget_policy_id:revision}]});
    assert.equal(path,'/v1/organizations/'+org+'/projects/'+project+'/usage-limits');
    return Response.json({organization_id:org,project_id:project,observed_at:'2026-12-26T00:00:00.000Z',
      organization_funds_exhausted:false,organization_storage_exhausted:false,history:[],organization:null,
      project:{revision:1,storage_used:'100',storage_limit:null,run_limit:20,admitted_runs:5,concurrent_limit:2,
        active_reservations:1,money:statement}});
  };
  const client=new DesktopWorkbench(origin,'fixture-token',Date.now()+60_000,transport,build);
  try {
    assert.ok((await client.list()).ok);
    assert.ok((await client.usageLimits(deployment)).ok);
    for(const bad of [{count_delta:'3'},{pending_hold:'0'},{available:'0'},{model:'6.250000000001'},
      {retry_included:'7.000000000002'},{corrected_count:'4'},{alerts:['over_limit','pending_bills']}]) {
      statement={...money,...bad};
      assert.deepEqual(await client.usageLimits(deployment),{ok:false,error:'invalid_workbench_response'},Object.keys(bad)[0]);
    }
    statement={...money,model:'6',alerts:[...money.alerts,'charge_mismatch']};
    assert.ok((await client.usageLimits(deployment)).ok);
  } finally {client.close();}
});
