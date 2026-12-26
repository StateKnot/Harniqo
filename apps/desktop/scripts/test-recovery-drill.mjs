import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {writeFileSync,mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {declare,verify} from './recovery-drill.mjs';
import {experimentFixture,executionFixture,archiveFixture} from '../.test-build/tests/comparison-fixture.js';
import fixtures from '../../../packages/contracts/fixtures/cases.json' with {type:'json'};

const sha=s=>createHash('sha256').update(s).digest('hex');
const sample=name=>structuredClone(fixtures.cases.find(c=>c.valid && c.schema===name).instance);
const base=Date.parse('2026-12-20T23:00:00Z');
const at=n=>new Date(base+n).toISOString();
function scenario(ctx,mode='',age=900000) {
  const root=mkdtempSync(join(tmpdir(),'harniqo-drill-'));
  ctx.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'check');
  const receipt={format:'harniqo-site-v1',platform:randomUUID(),epoch:randomUUID(),point:randomUUID(),
    snapshot:sha('snapshot'),database:sha('db'),content:sha('site'),manifest:sha('point'),revision:'b'.repeat(40),
    started:at(-age).replace('Z','000+00:00')};
  const seal=declare(dir,receipt,at(0),base);
  const a={activated:true,platform:receipt.platform,prior:receipt.epoch,snapshot:receipt.snapshot,
    epoch:randomUUID(),generation:2,preparedAt:at(1000)};
  const impact={point:receipt.point,fault:at(0),inventorySha256:sha('inventory'),affected:[],firstMissing:null,lastMissing:null};
  const history=sample('RunSnapshot'),artifact=sample('Artifact'),discovery=sample('AuthenticationDiscovery');
  Object.assign(history.run,{state:'succeeded',ended_at:history.snapshot_at,active_attempt_id:null});
  history.output={through_seq:history.last_seq,text:'private reply'};
  Object.assign(artifact.file,{size_bytes:4,sha256:sha('file')});
  const inputs=sample('RunInputs');
  inputs.run_id=history.run.id;
  inputs.snapshot.id=history.run.input_snapshot_id;
  const artifacts=[artifact];
  const extra=new Map();
  const input=inputs.snapshot.files[0];
  Object.assign(input,{sha256:sha('input'),size_bytes:5});
  const t={api:'https://drill.example.invalid:10051',epoch:a.epoch,issuer:discovery.issuer,clientId:discovery.client_id,
    organization:history.run.scope.organization_id,project:history.run.scope.project_id,run:history.run.id,
    session:history.run.session_id,artifact:artifact.id,bytes:4,replySha256:sha(history.output.text),fileSha256:sha('file'),
    dataset:randomUUID(),datasetSha256:'a'.repeat(64),root:randomUUID(),deployment:randomUUID(),
    configurationSha256:'a'.repeat(64),subjectSha256:sha('test-user'),maxSpend:null};
  t.filesSha256=sha(JSON.stringify([t.organization,t.project,t.run,inputs.snapshot.id,
    [[input.file_object_id,5,sha('input'),input.media_type,input.filename]],
    [[artifact.id,artifact.owner.attempt_id,artifact.file.file_object_id,4,sha('file'),artifact.file.media_type,artifact.display_name]]]));
  const meta={...sample('PlatformMetadata'),platform_epoch:a.epoch,platform_id:a.platform,build_id:receipt.revision};
  if(mode==='old') meta.platform_epoch=receipt.epoch;
  if(mode==='foreign') artifact.owner.run_id=randomUUID();
  if(mode==='wrong-history') history.output.text='changed';
  const project='/v1/organizations/'+t.organization+'/projects/'+t.project;
  const path=project+'/experiments';
  let time=base+(mode==='late'?14400000:3600000),experiment,attempt,starts=0,reads=0;
  const keys=new Map();
  const login=async metadata=>{
    assert.deepEqual(metadata,discovery);
    return {account:{issuer:t.issuer,subject:'test-user'},accessToken:'opaque-secret',expiresAt:time+60000};
  };
  const request=async(url,options)=>{
    const {headers,body}=options;
    assert.equal(options.redirect,'error');
    assert.equal(new URL(url).origin,t.api);
    if(url===t.api+'/v1/auth/discovery') {
      assert.equal(headers.authorization,undefined);
      return Response.json(discovery);
    }
    assert.equal(headers.authorization,'Bearer opaque-secret');
    if(body) {
      const key=headers['idempotency-key'];
      assert.ok(key);
      if(keys.has(url)) assert.deepEqual(keys.get(url),{key,body});
      else keys.set(url,{key,body});
    }
    const m=experiment?.manifest;
    const route=path+'/'+m?.draft.experiment_id;
    if(extra.has(url.slice(t.api.length))) return new Response(extra.get(url.slice(t.api.length)));
    switch(url.slice(t.api.length)) {
      case '/v1/meta': return Response.json(meta);
      case project+'/runs/'+t.run+'?include_output=true':return Response.json(history);
      case project+'/runs/'+t.run+'/inputs':return Response.json(inputs);
      case project+'/runs/'+t.run+'/inputs/'+input.file_object_id+'/content':return new Response(inputBytes);
      case project+'/runs/'+t.run+'/artifacts':return Response.json({artifacts});
      case project+'/artifacts/'+t.artifact+'/content':return new Response(mode==='corrupt'?'f1le':'file');
      case path+'/preview': {
        const draft=JSON.parse(body);
        assert.equal(draft.max_runs,1);
        experiment=experimentFixture(t.organization,t.project,t.dataset,draft.experiment_id,[t.root],[t.deployment]);
        const plan=experiment.manifest;
        Object.assign(plan,{draft,platform_epoch:a.epoch,eligible:1});
        plan.dataset.task_count=1;
        plan.tasks.length=plan.trials.length=1;
        Object.assign(plan.tasks[0],{version_id:randomUUID(),version_sha256:sha('program')});
        if(mode==='wrong-deployment') plan.candidates[0].deployment_id=randomUUID();
        return Response.json(plan);
      }
      case path:
        assert.deepEqual(JSON.parse(body),{draft:m.draft,sha256:m.sha256});
        return Response.json(experiment);
      case route+'/execution': {
        if(!attempt && !body) return Response.json(executionFixture(m,'planned',0));
        if(body) {
          assert.deepEqual(JSON.parse(body),{action:'start',sha256:m.sha256,revision:0});
          if(mode==='before-dispatch' && !reads++) throw Error('lost');
          if(!attempt) {
            starts++;
            attempt={session_id:randomUUID(),run_id:randomUUID(),attempt_id:randomUUID(),ordinal:1,
              state:'succeeded',issue:null,verification:{id:randomUUID(),state:'running'}};
            if(mode==='disconnect') throw Error('opaque-secret');
          }
          return Response.json(executionFixture(m,'running',2));
        }
        // The execution can finish before the grade is archived.
        if(++reads>1 && mode!=='timeout') Object.assign(attempt.verification,{state:'passed',reason:'matched'});
        return Response.json({...executionFixture(m,'finished',2),items:[attempt]});
      }
      case route+'/evidence/'+attempt?.verification.id: {
        const e=archiveFixture(m,attempt);
        if(mode==='stale') e.run_id=randomUUID();
        if(mode==='predated') e.requested_at=at(-1000);
        if(mode==='wrong-rule') e.rule_sha256=sha('other');
        const document=JSON.stringify(e);
        return Response.json({document,sha256:mode==='bad-digest'?sha('bad'):sha(document)});
      }
      default: throw Error();
    }
  };
  let inputBytes='input';
  const verifyWithSeal=key=>verify(dir,key,a,t,impact,{login,request,now:()=>time,wait:async ms=>{time+=ms;}});
  const capture=async()=>{
    const {capture}=await import('./recovery-drill.mjs');
    return capture({...t,platform:receipt.platform,epoch:receipt.epoch,revision:receipt.revision},
      {login,now:()=>time,request:async(url,options)=>{
        assert.equal(options.body,undefined);
        if(url===t.api+'/v1/meta') return Response.json({...meta,platform_epoch:receipt.epoch});
        return request(url,options);
      }});
  };
  return {run:()=>verifyWithSeal(seal),t,a,impact,dir,verifyWithSeal,starts:()=>starts,reads:()=>reads,keys,
    capture,inputs,artifact,artifacts,extra,project,changeInput:value=>{inputBytes=value;}};

}

test('recovery checks actual file bytes and waits for a linked score after execution',async ctx=>{
  const f=scenario(ctx),report=await f.run();
  assert.equal(report.businessVerified,true);
  assert.equal(report.score,1);
  assert.equal(report.timeTargetsMet,true);
  assert.equal(report.rpoMs,900000);
  assert.equal(report.rtoMs,3604000);
  assert.equal(f.reads(),2);
  assert.deepEqual(Object.keys(report.stages),['login','history','file','submit','run','score']);
  await assert.rejects(f.run(),/authority/);
  assert.equal(f.starts(),1);
});
for(const mode of ['before-dispatch','disconnect']) test('recover without duplicate execution: '+mode,async ctx=>{
  const f=scenario(ctx,mode);
  await assert.rejects(f.run(),/submit/);
  assert.equal((await f.run()).businessVerified,true);
  assert.equal(f.starts(),1);
  assert.equal(f.keys.size,3);
  for(const file of readdirSync(f.dir)) assert.doesNotMatch(readFileSync(join(f.dir,file),'utf8'),/opaque-secret|private reply|test-user/);
});
for(const [mode,stage] of Object.entries({old:'login',foreign:'file','wrong-history':'history',corrupt:'file',
  'wrong-deployment':'plan',timeout:'score',stale:'score',predated:'score','wrong-rule':'score','bad-digest':'score'})) {
  test('rejects '+mode+' at '+stage,async ctx=>{
    const f=scenario(ctx,mode);
    await assert.rejects(f.run(),new RegExp(stage));
    assert.equal(f.starts(),stage==='score'?1:0);
    assert.ok(!readdirSync(f.dir).includes('report.json'));
  });
}
test('a successful business probe cannot erase a missed time target',async ctx=>{
  for(const [mode,age] of [['late',1],['',900001]]) {
    const report=await scenario(ctx,mode,age).run();
    assert.equal(report.businessVerified,true);
    assert.equal(report.timeTargetsMet,false);
  }
});
test('rejects unrelated activated site and missing loss window before login',async ctx=>{
  const f=scenario(ctx);
  f.a.activated=false;
  await assert.rejects(f.run(),/authority/);
  f.a.activated=true;
  f.impact.affected=['object/1'];
  await assert.rejects(f.run(),/authority/);
  assert.equal(f.starts(),0);
});

test('monthly operator handoff verifies the exact ledger file bytes, including whitespace',async ctx=>{
  const f=scenario(ctx);
  const path=join(f.dir,'declaration.json');
  const original=JSON.parse(readFileSync(path,'utf8'));
  const serialized=JSON.stringify(original,null,2)+'\n';
  writeFileSync(path,serialized);
  await assert.rejects(f.run(),/authority/);
  assert.equal(f.starts(),0);
  assert.equal((await f.verifyWithSeal(sha(serialized))).rtoMs,3604000);
});

test('a missing original attachment cannot be hidden by intact reply and output',async ctx=>{
  const f=scenario(ctx);
  f.inputs.snapshot.files=[];
  await assert.rejects(f.run(),/file/);
  assert.equal(f.starts(),0);
});

test('read-only pre-disaster capture pins the same files without recording names or content',async ctx=>{
  const f=scenario(ctx);
  const proof=await f.capture();
  assert.equal(f.starts(),0);
  assert.equal(proof.filesSha256,f.t.filesSha256);
  assert.doesNotMatch(JSON.stringify(proof),/private reply|input.txt|result.txt|opaque-secret|test-user/);
  const report=await f.run();
  assert.equal(report.filesSha256,proof.filesSha256);
  assert.equal(report.inputs,1);
  assert.equal(report.artifacts,1);
});

for(const [name,damage] of Object.entries({
  'other snapshot':f=>f.inputs.snapshot.id=randomUUID(),
  'other project':f=>f.inputs.scope.project_id=randomUUID(),
  'other run':f=>f.inputs.run_id=randomUUID(),
  'truncated input':f=>f.changeInput('inpu'),
  'oversized input':f=>f.changeInput('inputs'),
  'corrupt input':f=>f.changeInput('inpUt'),
  'renamed input':f=>f.inputs.snapshot.files[0].filename='other.txt',
  'substituted upload':f=>f.inputs.snapshot.files[0].file_object_id=randomUUID(),
  'different producing attempt':f=>f.artifact.owner.attempt_id=randomUUID(),
  'replaced file and metadata':f=>{f.changeInput('other');f.inputs.snapshot.files[0].sha256=sha('other');},
})) test('blocks replay before spending for '+name,async ctx=>{
  const f=scenario(ctx);
  const baseline=await f.capture();
  Object.assign(f.t,baseline);
  damage(f);
  await assert.rejects(f.run(),/file/);
  assert.equal(f.keys.size,0);
  assert.equal(f.starts(),0);
  assert.ok(!readdirSync(f.dir).includes('report.json'));
});

test('checks the remaining attachments and secondary output as well as the selected probe',async ctx=>{
  const f=scenario(ctx);
  const secondInput={...f.inputs.snapshot.files[0],file_object_id:randomUUID(),filename:'second.bin'};
  f.inputs.snapshot.files.push(secondInput);
  const second=structuredClone(f.artifact);
  second.file.file_object_id=second.id=randomUUID();
  second.display_name='second.dat';
  f.artifacts.push(second);
  f.extra.set(f.project+'/runs/'+f.t.run+'/inputs/'+secondInput.file_object_id+'/content','input');
  const path=f.project+'/artifacts/'+second.id+'/content';
  f.extra.set(path,'file');
  const baseline=await f.capture();
  assert.equal(baseline.inputs,2);
  assert.equal(baseline.artifacts,2);
  Object.assign(f.t,baseline);
  f.extra.set(path,'bad!');
  await assert.rejects(f.run(),/file/);
  f.extra.set(path,'file');
  f.inputs.snapshot.files.reverse();
  await assert.rejects(f.run(),/file/);
  assert.equal(f.keys.size,0);
  f.inputs.snapshot.files.reverse();
  assert.equal((await f.run()).filesSha256,baseline.filesSha256);
});

test('a manual single-file checksum cannot replace a missing pre-disaster inventory',async ctx=>{
  const f=scenario(ctx);
  delete f.t.filesSha256;
  await assert.rejects(f.run(),/authority/);
  assert.equal(f.starts(),0);
});
