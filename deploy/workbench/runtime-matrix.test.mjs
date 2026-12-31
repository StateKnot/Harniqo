import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {manifestHash} from '../../apps/control-plane/workbench-store/execution-manifest.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import schema from '../../packages/contracts/schemas/contract.schema.json' with {type:'json'};
import { manageRuntime } from './runtime-catalog.mjs';
import { verifyRecordedRuns } from '../../scripts/qualification/runtime_runs.mjs';
import { releaseMatrix } from './runtime-matrix.mjs';

test('bootstrap CLI finishes comparison worker seed validation inside its own transaction',{skip:process.platform==='win32'},()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'harniqo-slot-')));
  const file=(name,contents)=>{
    const path=join(dir,name);
    writeFileSync(path,contents,{mode:0o600});
    return path;
  };
  try {
    // Exercise the main module, including its top-level await. Stub only
    // the database connection so the CLI must reject the seed before SQL.
    const preload=file('db.cjs',`
      const {createRequire}=require('node:module');
      const anchor=require('node:path').resolve(process.argv[1],'../../../apps/control-plane/package.json');
      const {Pool}=createRequire(anchor)('pg');
      Pool.prototype.connect=async()=>({
        query:async sql=>{
          if (sql.includes('add_comparison_worker')) throw Error('UNEXPECTED_REGISTRATION');
        },
        release(){}
      });
    `);
    file('migrator.database-url','postgresql://harniqo_migrator@127.0.0.1/harniqo');
    const profile=file('profile.json',JSON.stringify({
      model:'test',endpoint_ref:randomUUID(),environment_sha256:'a'.repeat(64),network_sha256:'b'.repeat(64),
      parameters_sha256:'c'.repeat(64),memory_policy:'disabled',
      limits:{vcpus:1,memory_mib:1024,disk_mib:4096,wall_time_seconds:60,max_output_bytes:2048},
      tool_policy:{read_inputs:true,write_output:'approval',clarify:false}
    }));
    const cli=fileURLToPath(new URL('./bootstrap.mjs',import.meta.url));
    const result=spawnSync(process.execPath,['--require',preload,cli,dir,'runtime','add-comparison-worker',
      randomUUID(),randomUUID(),profile,file('seed.json','{}')],{encoding:'utf8',timeout:10000});
    assert.equal(result.status,1,result.stderr);
    assert.deepEqual(JSON.parse(result.stderr),{ok:false,stage:'runtime',code:'INVALID_SEED'});
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

const hash=x=>createHash('sha256').update(x).digest('hex');
function fixture() {
  const files=new Map(), rows=[];
  function add(harness,{stage='stable',delegated=false,missing='',suite='harniqo.native.v1',blocked=[],approval=false,inputs=false}={}) {
    const url='https://example.invalid/fixture';
    const subject={id:randomUUID(),harness,harness_release_id:randomUUID(),harness_version:'test',
      harness_source:url,adapter_release_id:randomUUID(),adapter_version:'test',adapter_source:url,
      image_digest:'sha256:'+hash(harness),image_source:url,license:'MIT',profile:delegated?'external':'dedicated',
      integration_mode:delegated?'delegated_composition':'managed_native',
      stop_guarantee:'logical_turn',configuration_schema:'ConfigurationOption'};
    const passed=['new_session','event_history','reliable_stop','artifacts','identity_attribution','model_configuration',
      ...(approval?['tool_approval']:[]),...(inputs?['files']:[])];
    const cases=[...passed,'authorization_denied','wrong_model_rejected','foreign_session_denied',
      'disconnect_no_duplicate','restart_reconciled','fault_isolated','external_management_denied',
      ...(approval?['approval_denied','approval_expired','approval_revoked','approval_replay_denied']:['approval_required_blocked'])]
      .filter(name=>name!==missing).map(name=>({name,result:'passed',trace_sha256:hash(name)}));
    const entry={id:randomUUID(),suite,passed,tested_at:'2025-01-01T00:00:00Z'};
    const text=JSON.stringify({...entry,subject,environment:'native',cases,result:'passed'});
    files.set(entry.id,text);
    const features=Object.fromEntries(schema.$defs.RuntimeFeatures.required.map(name=>[name,{
      status:passed.includes(name)?'supported':'unknown',limitations:[],evidence_ids:passed.includes(name)?[entry.id]:[]}]));
    rows.push({manifest:{...subject,features,stage,evidence:[{...entry,report_sha256:hash(text)}]},blocked});
    return entry.id;
  }
  return {add,files,rows,run:()=>releaseMatrix(rows,id=>files.get(id))};
}

test('count distinct installed native releases, never previews, delegations or component checks',async()=>{
  const f=fixture();
  f.add('hermes');
  f.add('hermes');
  f.add('openclaw',{approval:true});
  f.add('octop',{stage:'preview'});
  f.add('opencode',{delegated:true});
  f.add('opencode',{suite:'fixture'});
  const result=await f.run();
  assert.deepEqual(result.qualified,['hermes','openclaw']);
  assert.equal(result.minimum_distinct_met,false);
  assert.equal(result.releases[0].capabilities.workspace_memory.status,'unknown');
  f.add('opencode');
  assert.equal((await f.run()).minimum_distinct_met,true);
});

test('missing core, policy rejection, approval and isolation failures are independent blockers',async()=>{
  const f=fixture();
  f.add('hermes',{missing:'event_history'});
  f.add('opencode',{blocked:['new_session']});
  f.add('octop',{missing:'approval_required_blocked'});
  f.add('openclaw',{approval:true,missing:'approval_replay_denied'});
  f.add('hermes',{missing:'fault_isolated'});
  f.add('openclaw',{approval:true,missing:'tool_approval'});
  const result=await f.run();
  assert.deepEqual(result.qualified,[]);
  assert.deepEqual(result.releases[0].missing_core,['event_history']);
  assert.deepEqual(result.releases[1].missing_core,['new_session']);
  assert.deepEqual(result.releases[2].missing_faults,['approval_required_blocked']);
  assert.deepEqual(result.releases[3].missing_faults,['approval_replay_denied']);
  assert.deepEqual(result.releases[4].missing_faults,['fault_isolated']);
  assert.deepEqual(result.releases[5].unverified_claims,['tool_approval']);
});

test('a corrupt report cannot mask another deployment or leak private evidence into output',async()=>{
  const f=fixture();
  f.add('hermes');
  const id=f.add('opencode');
  f.files.set(id,f.files.get(id)+' ');
  const result=await manageRuntime({query:async()=>({rows:f.rows})},['matrix','/private'],
    path=>f.files.get(path.slice('/private/'.length,-5)));
  assert.deepEqual(result.qualified,['hermes']);
  assert.equal(result.releases[1].evidence,'unavailable_or_invalid');
  assert.deepEqual(result.missing_targets,['openclaw','octop']);
  assert.doesNotMatch(JSON.stringify(result),/trace_sha256|example.invalid|\/private/);
});

test('the read-only run verifier binds the origin, never follows redirects and continues past a broken target',async()=>{
  const origin='http://127.0.0.1:10050';
  const runs=['hermes','openclaw'].map(harness=>({organizationId:randomUUID(),projectId:randomUUID(),
    runId:randomUUID(),releaseId:randomUUID(),sessionId:randomUUID(),harness,state:'succeeded'}));
  const plan={origin,bearer:'fixture-token',runs};
  const calls=[];
  const request=async(url,options)=>{
    calls.push({url,options});
    throw Error(plan.bearer);
  };
  await assert.rejects(verifyRecordedRuns('https://example.invalid',plan,request),/INVALID_PLAN/);
  await assert.rejects(verifyRecordedRuns(origin,{...plan,runs:[runs[0],runs[0]]},request),/INVALID_TARGET/);
  assert.equal(calls.length,0);
  const summary=await verifyRecordedRuns(origin,plan,request);
  assert.equal(summary.passed,false);
  assert.equal(calls.length,2);
  for (const [i,{url,options}] of calls.entries()) {
    assert.equal(new URL(url).origin,origin);
    assert.ok(url.endsWith('/sessions/'+runs[i].sessionId+'/capabilities'));
    assert.equal(options.method,'GET');
    assert.equal(options.redirect,'error');
  }
  assert.ok(!JSON.stringify(summary).includes(plan.bearer));
});

const source='a'.repeat(40);
function nativeFixture() {
  const f=fixture(), id=f.add('hermes');
  const {manifest}=f.rows[0];
  const support={source,model:'model-a',served_model:'model-a',configuration_sha256:hash('settings'),adapter_sha256:hash('adapter')};
  const report={...JSON.parse(f.files.get(id)),support};
  const pin={harness:'hermes',harness_version:'test',adapter_version:'test',adapter_sha256:support.adapter_sha256,
    image_digest:manifest.image_digest,models:['model-a','model-b']};
  function save(reports) {
    manifest.evidence=reports.map(r=>{
      const text=JSON.stringify(r);
      f.files.set(r.id,text);
      return {id:r.id,suite:r.suite,passed:r.passed,tested_at:r.tested_at,report_sha256:hash(text)};
    });
    for (const feature of Object.values(manifest.features))
      if (feature.status==='supported') feature.evidence_ids=reports.map(r=>r.id);
  }
  return {report,save,manifest,pin,legacy:f.run,run:()=>releaseMatrix(f.rows,key=>f.files.get(key),{source,pins:[pin]})};
}

test('release support cannot combine a model with another model’s fault evidence',async()=>{
  const f=nativeFixture();
  const a=structuredClone(f.report);
  const b={...structuredClone(f.report),id:randomUUID()};
  a.cases=a.cases.filter(c=>c.name!=='fault_isolated');
  b.cases=b.cases.filter(c=>c.name==='fault_isolated');
  b.support.model=b.support.served_model='model-b';
  f.save([a,b]);
  const split=await f.run();
  assert.deepEqual(split.qualified,[]);
  assert.deepEqual((await f.legacy()).qualified,[]);
  b.support.model=b.support.served_model='model-a';
  f.save([a,b]);
  const together=await f.run();
  assert.deepEqual(together.qualified,['hermes']);
  assert.equal(together.releases[0].model,'model-a');
  assert.equal(together.releases[0].report_sha256.length,2);
});

test('comparison support preserves both configuration digests only with a consistent platform binding',async()=>{
  const f=nativeFixture();
  const field='platform_configuration_sha256';
  const first=structuredClone(f.report);
  first.support[field]=hash('deployed option');
  const second={...structuredClone(first),id:randomUUID()};
  f.save([first,second]);
  const [verified]=(await f.run()).releases;
  assert.equal(verified.configuration_sha256,hash('settings'));
  assert.equal(verified[field],hash('deployed option'));
  for(const value of [hash('other option'),undefined,'bad']) {
    second.support[field]=value;
    f.save([first,second]);
    const [row]=(await f.run()).releases;
    assert.equal(row[field],undefined);
  }
  f.save([f.report]);
  const [legacy]=(await f.run()).releases;
  assert.equal(legacy.eligible,true);
  assert.equal(legacy[field],undefined);
});

test('a passing report cannot hide contradictory native observations in its own support scope',async()=>{
  const f=nativeFixture();
  for (const corrupt of [
    r=>{r.cases[0].result='failed';},
    r=>{r.cases.push(r.cases[0]);},
    r=>{r.cases[0].trace_sha256='unknown';},
    r=>{r.cases=[];},
    r=>{r.support.served_model='different';},
    r=>{delete r.support.served_model;},
  ]) {
    const bad=structuredClone(f.report);
    bad.id=randomUUID();
    corrupt(bad);
    f.save([f.report,bad]);
    const result=await f.run();
    assert.deepEqual(result.qualified,[]);
    assert.equal(result.releases[0].evidence,'unavailable_or_invalid');
    assert.equal(result.releases[0].capabilities.new_session.verified,false);
    assert.ok(!JSON.stringify(result).includes('trace_sha256'));
  }
});

test('a bad configuration stays isolated and fixture digests never appear in native release notes',async()=>{
  const f=nativeFixture();
  const other=structuredClone(f.report);
  other.id=randomUUID();
  other.support.configuration_sha256=hash('isolated');
  other.cases[0].result='failed';
  const fixtureReport={...structuredClone(f.report),id:randomUUID(),environment:'component'};
  f.save([f.report,other,fixtureReport]);
  const result=await f.run();
  assert.deepEqual(result.qualified,['hermes']);
  assert.deepEqual(result.releases.map(r=>r.eligible),[true,false]);
  assert.deepEqual(result.releases[0].report_sha256,[hash(JSON.stringify(f.report))]);
  assert.equal(result.releases[1].evidence,'unavailable_or_invalid');
  const legacy=[f.report,other].map(r=>{const {support,...record}=r;return record;});
  f.save(legacy);
  assert.deepEqual((await f.legacy()).qualified,[]);
});

test('the operator must name an exact build to evaluate model support against the shipped pins',async()=>{
  const f=fixture();
  f.add('hermes');
  const client={query:async()=>({rows:f.rows})};
  const run=revision=>manageRuntime(client,['matrix','/reports',revision],path=>f.files.get(path.slice(9,-5)));
  await assert.rejects(run('main'),/INVALID_SUPPORT_SOURCE/);
  const value=await run(source);
  assert.equal(value.schema,'harniqo.runtime-support.v1');
  assert.equal(value.releases[0].evidence,'unpinned_release');
  assert.deepEqual(value.qualified,[]);
});

test('separate configurations, stale builds, unknown models and unconfirmed served models fail closed',async()=>{
  const f=nativeFixture();
  for (const mismatch of [{model:'model-b'},{served_model:'other'},{source:'0'.repeat(40)},
    {adapter_sha256:hash('new adapter')},{configuration_sha256:'test'},{model:'new',served_model:'new'}]) {
    f.save([{...f.report,support:{...f.report.support,...mismatch}}]);
    assert.deepEqual((await f.run()).qualified,[]);
  }
  const other=structuredClone(f.report);
  other.id=randomUUID();
  other.support.configuration_sha256=hash('another configuration');
  other.cases=other.cases.filter(c=>c.name!=='wrong_model_rejected');
  f.save([f.report,other]);
  const {releases}=await f.run();
  assert.deepEqual(releases.map(r=>r.eligible),[true,false]);
  assert.equal(releases[0].configuration_sha256,hash('settings'));
  f.pin.image_digest='sha256:'+hash('upstream change');
  assert.deepEqual((await f.run()).qualified,[]);
});

function observeModel(report,endpoint_ref) {
  const effective_parameters_sha256=hash('resolved parameters');
  const calls=['first','second'].map(id=>({endpoint_ref,served_model:report.support.model,
    effective_parameters_sha256,trace_sha256:hash(endpoint_ref+id)}));
  const execution={endpoint_ref,parameters_sha256:hash('args'),effective_parameters_sha256,calls};
  report.cases.find(c=>c.name==='model_configuration').execution=execution;
  return execution;
}

test('all native model cases must agree with the frozen endpoint, resolved parameters and every served model',async()=>{
  const f=nativeFixture(),endpoint=randomUUID();
  const first=structuredClone(f.report);
  first.support.platform_configuration_sha256=hash('published');
  const x=observeModel(first,endpoint);
  const second={...structuredClone(f.report),id:randomUUID(),support:first.support};
  const row=async()=>{
    f.save([first,second]);
    const result=await f.run();
    assert.ok(!JSON.stringify(result).includes(endpoint));
    return result.releases[0];
  };
  const legacy=await row();
  assert.ok(legacy.eligible);
  assert.equal(legacy.execution,undefined);
  const y=observeModel(second,endpoint);
  assert.deepEqual((await row()).execution,{endpoint_sha256:hash(endpoint),parameters_sha256:x.parameters_sha256,
    effective_parameters_sha256:x.effective_parameters_sha256});
  const split=structuredClone(second);
  split.cases=split.cases.filter(c=>c.name!=='model_configuration');
  f.save([first,split]);
  assert.equal((await f.run()).releases[0].execution.endpoint_sha256,hash(endpoint));
  const original=structuredClone(y);
  for(const update of [
    v=>v.calls=[],
    v=>v.calls[1].served_model='other',
    v=>v.calls[1].endpoint_ref=randomUUID(),
    v=>v.calls[1].effective_parameters_sha256=v.parameters_sha256,
    v=>v.calls[1].trace_sha256=v.calls[0].trace_sha256,
    v=>v.calls[1].trace_sha256='bad',
    v=>v.parameters_sha256=hash('other'),
    v=>{v.endpoint_ref=randomUUID();for(const c of v.calls) c.endpoint_ref=v.endpoint_ref;},
    v=>{v.effective_parameters_sha256=hash('other');for(const c of v.calls) c.effective_parameters_sha256=v.effective_parameters_sha256;},
  ]) {
    Object.assign(y,structuredClone(original));
    update(y);
    const invalid=await row();
    assert.equal(invalid.eligible,false);
    assert.equal(invalid.execution,undefined);
  }
});

async function pinnedMatrix(source,endpoints=new Map()) {
  const {default:pins}=await import('./runtime-support.json',{with:{type:'json'}});
  const f=fixture();
  for (const harness of ['hermes','hermes','opencode','openclaw']) {
    const pin=pins.find(p=>p.harness===harness);
    const id=f.add(harness,{approval:true,inputs:true});
    const doc=f.rows.at(-1).manifest;
    const r=JSON.parse(f.files.get(id));
    for (const name of ['harness_version','adapter_version','image_digest']) doc[name]=r.subject[name]=pin[name];
    r.support={source,model:'qwen3.8-flash',served_model:'qwen3.8-flash',configuration_sha256:hash('model'),
      adapter_sha256:pin.adapter_sha256,platform_configuration_sha256:hash(doc.id)};
    endpoints.set(doc.id,randomUUID());
    observeModel(r,endpoints.get(doc.id));
    const text=JSON.stringify(r);
    doc.evidence[0].report_sha256=hash(text);
    f.files.set(id,text);
  }
  return manageRuntime({query:async()=>({rows:f.rows})},['matrix','/reports',source],
    path=>f.files.get(path.slice(9,-5)));
}

test('release notes require three distinct pinned integrations and publish only the checked scope',async()=>{
  const {releaseNotes}=await import('../../scripts/release/support.mjs');
  const result=await pinnedMatrix(source);
  assert.equal(result.minimum_distinct_met,true);
  const text=releaseNotes(result,source);
  assert.match(text,/qwen3\.8-flash/);
  assert.ok(text.includes(hash('model')));
  assert.ok(!text.includes(result.releases[0].platform_configuration_sha256));
  for(const value of Object.values(result.releases[0].execution)) assert.ok(!text.includes(value));
  assert.doesNotMatch(text,/example.invalid|trace_sha256|harness_release_id/);
  assert.throws(()=>releaseNotes(result,'c'.repeat(40)),/SOURCE/);
  const changed=structuredClone(result);
  changed.releases.at(-1).image_digest='sha256:'+hash('changed');
  assert.throws(()=>releaseNotes(changed,source),/UNPINNED/);
  result.releases.pop();
  assert.throws(()=>releaseNotes(result,source),/MINIMUM/);
});

async function comparisonFiles(t,name='approval') {
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'harniqo-comparison-')));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const root=fileURLToPath(new URL('../../',import.meta.url));
  const source=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  const endpoints=new Map();
  const support=await pinnedMatrix(source,endpoints);
  const candidates=support.releases.slice(1).map(row=>{
    const pin={};
    for(const key of ['harness','harness_version','adapter_version','harness_release_id','adapter_release_id',
      'integration_mode','image_digest','model','profile','stage','stop_guarantee']) pin[key]=row[key];
    return {...pin,name:'private-fixture',release_id:row.id,configuration_sha256:row.platform_configuration_sha256,
      session_id:randomUUID(),deployment_id:randomUUID(),configuration_revision_id:randomUUID(),deployment_revision_id:randomUUID(),
      execution_target_id:randomUUID(),endpoint_ref:endpoints.get(row.id),limits:{vcpus:1,memory_mib:1024,disk_mib:4096,
        wall_time_seconds:60,max_output_bytes:2000},tool_policy:{write_output:'approval',read_inputs:true,clarify:false},
      skills:[],mcp:null,memory_policy:'disabled',rate_version:null,environment_sha256:hash('env'),
      parameters_sha256:hash('args'),network_sha256:hash('net'),approval_enabled:true,required_capabilities:[],
      capabilities:['new_session','files','tool_approval'],disabled_by_policy:[]};
  });
  const {default:{tasks}}=await import('../../examples/evaluation/comparison/tasks.json',{with:{type:'json'}});
  const task=tasks.find(v=>v.id===name);
  const files=task.files.map(f=>({...f,id:randomUUID()}));
  const draft={mode:'configuration',session_ids:candidates.map(c=>c.session_id),prompt:task.prompt,input_snapshot_id:files.length?randomUUID():null,
    concurrency:3,require_approval:task.require_approval};
  const plan={draft,candidates,organization_id:randomUUID(),project_id:randomUUID(),platform_epoch:randomUUID(),
    input_sha256:manifestHash([task.prompt,files]),initial_memory:'empty',files,differences:[],blockers:[],
    budget:{budget_policy_id:randomUUID(),run_limit:3,concurrent_limit:3,planned_runs:3,spend:null}};
  const id=randomUUID(),at='2026-10-01T00:00:00.000Z';
  const write=(file,doc)=>writeFileSync(join(directory,file+'.json'),JSON.stringify(doc),{mode:0o600});
  const run=(mode='preflight',digest=hash(JSON.stringify(support)))=>{
    write('support',support);
    write('comparison',{id,created_at:at,plan:{...plan,snapshot_sha256:manifestHash(plan)}});
    const args=mode==='match'?[join(directory,'comparison.json'),join(directory,'report.json')]:[directory,digest];
    const result=spawnSync(process.execPath,['scripts/qualification/comparison-cases.mjs',mode,name,...args],
      {cwd:root,encoding:'utf8'});
    assert.doesNotMatch(result.stdout+result.stderr,/private-fixture|receipt\.txt|qwen3/);
    return result;
  };
  return {plan,support,run,write,id,at,directory};
}

test('scale preflight binds the saved 180 positions to reviewed native combinations before dispatch',async t=>{
  const {planTrials}=await import('../../apps/control-plane/workbench-store/experiments.ts');
  const {plan,support,write,directory,at}=await comparisonFiles(t);
  const author_id=randomUUID(),dataset_id=randomUUID();
  const draft={purpose:'baseline',experiment_id:randomUUID(),dataset_id,session_ids:plan.draft.session_ids,
    repetitions:3,require_approval:false,max_runs:180,max_spend:null,estimate:null,concurrency:3};
  const candidates=plan.candidates.map(pin=>({pin,session_id:pin.session_id,deployment_id:pin.deployment_id,
    accepts_files:true,issues:[],estimate:null}));
  const tasks=Array.from({length:20},(_,i)=>({id:'task-'+i,position:i+1,files:i===0?1:0,require_approval:i===1,
    verifier:'exact_text',version_id:randomUUID(),version_sha256:hash('version'),input_sha256:hash('input'+i),
    verifier_sha256:hash('verifier')}));
  const {trials,eligible}=planTrials(draft,tasks,candidates);
  const m={format:'harniqo.experiment.v1',platform_epoch:plan.platform_epoch,initial_memory:'empty',
    dataset:{id:dataset_id,organization_id:plan.organization_id,project_id:plan.project_id,author_id,
      created_at:at,name:'Starter',license:'MIT',confidential:false,version:1,previous_id:null,task_count:20,sha256:hash('data')},
    draft,candidates,tasks,trials,eligible,blockers:[],
    budget:{budget_policy_id:randomUUID(),project_remaining:200,organization_remaining:300,concurrent_limit:4}};
  const saved={author_id,created_at:at,manifest:m};
  m.budget.spend={revision_id:randomUUID(),currency:'USD',remaining:'500',planned_hold:'360',per_run_hold:'1',
    per_verification_hold:'1',verification_count:180};
  const run=(expected=hash(JSON.stringify(support)),rehash=true)=>{
    const {sha256,...body}=m;
    if(rehash) m.sha256=manifestHash(body);
    write('experiment',saved);
    write('support',support);
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('../../scripts/qualification/evaluation/check-scale.mjs',import.meta.url)),
      'preflight',directory,expected],{encoding:'utf8'});
    assert.doesNotMatch(result.stdout+result.stderr,/private-fixture|qwen3|Starter|task-1/);
    return result;
  };
  const ok=run();
  assert.equal(ok.status,0,ok.stderr);
  assert.equal(JSON.parse(ok.stdout).manifest_sha256,m.sha256);
  assert.equal(JSON.parse(ok.stdout).eligible,180);
  assert.equal(run(hash('unreviewed')).status,1);
  const row=support.releases[2],proof=row.execution;
  delete row.execution;
  assert.match(run().stderr,/candidate 2 .*missing model execution evidence/);
  row.execution=proof;
  m.tasks[0].input_sha256=hash('changed');
  assert.equal(run(undefined,false).status,1);
  const original=m.candidates[1].pin;
  for(const change of [{parameters_sha256:hash('changed')},{endpoint_ref:randomUUID()},
    {stage:'preview'},{model:'other'},{configuration_sha256:hash('model')},{memory_policy:'workspace'},
    {image_digest:'sha256:'+hash('other')},{disabled_by_policy:['files']},{approval_enabled:false}]) {
    m.candidates[1].pin={...original,...change};
    const rejected=run();
    assert.equal(rejected.status,1);
    assert.match(rejected.stderr,/candidate 2/);
    if(change.endpoint_ref) assert.match(rejected.stderr,/endpoint mismatch/);
    if(change.parameters_sha256) assert.match(rejected.stderr,/parameter pin mismatch/);
    assert.ok(!(rejected.stderr+rejected.stdout).includes(m.candidates[1].pin.endpoint_ref));
  }
  m.candidates[1].pin=original;
  m.trials[1].repetition=1;
  assert.equal(run().status,1);
  m.trials[1].repetition=2;
  support.releases[2].capabilities.files.verified=false;
  assert.equal(run().status,1);
  // A file task correctly excluded by the planner remains in the denominator.
  m.candidates[1].accepts_files=false;
  const partial=planTrials(draft,tasks,candidates);
  m.trials=partial.trials;
  m.eligible=partial.eligible;
  assert.equal(run().status,1,'stale grading hold');
  Object.assign(m.budget.spend,{verification_count:177,planned_hold:'354'});
  const excluded=run();
  assert.equal(excluded.status,0,excluded.stderr);
  const summary=JSON.parse(excluded.stdout);
  assert.deepEqual([summary.planned,summary.eligible,summary.excluded],[180,177,3]);
});

test('only the attachment case requires input access',async t=>{
  for(const name of ['file','code']) {
    const {plan,run}=await comparisonFiles(t,name);
    const ok=run();
    assert.equal(ok.status,0,ok.stderr);
    plan.candidates[0].tool_policy.read_inputs=false;
    assert.equal(run().status,name==='file'?1:0);
  }
});

test('comparison preflight requires the reviewed build and exactly the selected native configurations',async t=>{
  const {plan,run,support}=await comparisonFiles(t);
  const ok=run();
  assert.equal(ok.status,0,ok.stderr);
  assert.equal(run('preflight',hash('other')).status,1);
  const peer=plan.candidates[1];
  const proof=support.releases[2].execution;
  const actual=proof.effective_parameters_sha256;
  delete proof.effective_parameters_sha256;
  assert.match(run().stderr,/candidate 2 .*missing model execution evidence/);
  proof.effective_parameters_sha256=actual;
  for(const change of [{parameters_sha256:hash('changed')},{endpoint_ref:randomUUID()},
    {integration_mode:'delegated_composition'},{model:'other'},{release_id:randomUUID()},
    {configuration_sha256:hash('model')},{adapter_release_id:randomUUID()},{approval_enabled:false},
    {disabled_by_policy:['files']},{tool_policy:{...peer.tool_policy,write_output:'disabled'}}]) {
    plan.candidates[1]={...peer,...change};
    const rejected=run();
    assert.equal(rejected.status,1,JSON.stringify(change));
    if(change.endpoint_ref) assert.match(rejected.stderr,/candidate 2 .*endpoint mismatch/);
    if(change.parameters_sha256) assert.match(rejected.stderr,/candidate 2 .*parameter pin mismatch/);
    assert.ok(!(rejected.stderr+rejected.stdout).includes(plan.candidates[1].endpoint_ref));
  }
  plan.candidates[1]=peer;
  const original=support.source;
  support.source='0'.repeat(40);
  assert.equal(run().status,1);
  support.source=original;
  delete support.releases[2].platform_configuration_sha256;
  assert.equal(run().status,1);
});

test('formal comparison binds the three independent executions to actual models, inputs and exported results',async t=>{
  const {plan,run,write,id,at}=await comparisonFiles(t);
  const snapshot_sha256=manifestHash(plan);
  const details=plan.candidates.map(c=>{
    const attempt_id=randomUUID();
    return {comparison_id:id,root_id:c.session_id,session_id:randomUUID(),workspace_id:randomUUID(),run_id:randomUUID(),
      deployment_revision_id:c.deployment_revision_id,configuration_revision_id:c.configuration_revision_id,snapshot_sha256,
      input_snapshot_id:randomUUID(),input_sha256:plan.input_sha256,input_matches:true,is_owner:false,state:'succeeded',
      revision:3,accepted_at:at,started_at:at,ended_at:at,attempt_id,served_model:c.model,output_text:'sent',
      preview:null,error:null,events:[],pruned_through:0,next_before:null,more_artifacts:false,
      artifacts:[{id:randomUUID(),attempt_id,filename:'receipt.txt',size_bytes:6,sha256:hash('READY\n')}]};
  });
  const items=details.map((d,i)=>{
    const c=plan.candidates[i];
    const {root_id,run_id,attempt_id,state}=d;
    return {root_id,run_id,attempt_id,state,deployment_id:c.deployment_id,deployment_revision_id:c.deployment_revision_id,
      configuration_sha256:c.configuration_sha256,release_id:c.release_id,harness:c.harness,integration_mode:c.integration_mode,
      output_sha256:hash(d.output_text),artifact_count:1,artifacts_sha256:hash(d.artifacts[0].sha256),choices:i?0:1,notes:0,
      metrics:{root_id,run_id,attempt_id,wait_ms:0,startup_ms:0,execution_ms:0,active_phase:null,tool_starts:1,
        tool_completions:1,tool_failures:0,events_pruned:false,decisions:1,answers:0,input_tokens:2,output_tokens:2,
        environment_ms:1,model_cost:{precision:'unknown'},environment_cost:{precision:'unknown'},billing:'released'}};
  });
  const report={format:'harniqo.comparison.v1',comparison_id:id,report_id:randomUUID(),created_at:at,origin:null,
    organization_id:plan.organization_id,project_id:plan.project_id,input_sha256:plan.input_sha256,snapshot_sha256,items};
  write('report',report);
  details.forEach((d,i)=>write('run-'+(i+1),d));
  assert.equal(run('match').status,0);
  const ok=run('verify');
  assert.equal(ok.status,0,ok.stderr);
  const first=details[0],peer=details[1];
  for(const change of [{session_id:first.session_id},{workspace_id:first.workspace_id},{served_model:null},
      {served_model:'other'},{input_matches:false},{attempt_id:first.attempt_id},{output_text:'changed'},
      {artifacts:[{...peer.artifacts[0],sha256:hash('other')}]},{more_artifacts:true}]) {
    write('run-2',{...peer,...change});
    assert.equal(run('verify').status,1,JSON.stringify(change));
  }
  write('run-2',peer);
  items[1].metrics.attempt_id=first.attempt_id;
  write('report',report);
  assert.equal(run('verify').status,1);
});
