import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import schema from '../../packages/contracts/schemas/contract.schema.json' with {type:'json'};
import { manageRuntime } from './runtime-catalog.mjs';
import { verifyRecordedRuns } from '../../scripts/qualification/runtime_runs.mjs';
import { releaseMatrix } from './runtime-matrix.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
function fixture() {
  const files=new Map(), rows=[];
  function add(harness,{stage='stable',delegated=false,missing='',suite='harniqo.native.v1',blocked=[],approval=false}={}) {
    const url='https://example.invalid/fixture';
    const subject={id:randomUUID(),harness,harness_release_id:randomUUID(),harness_version:'test',
      harness_source:url,adapter_release_id:randomUUID(),adapter_version:'test',adapter_source:url,
      image_digest:'sha256:'+hash(harness),image_source:url,license:'MIT',profile:delegated?'external':'dedicated',
      integration_mode:delegated?'delegated_composition':'managed_native',
      stop_guarantee:'logical_turn',configuration_schema:'ConfigurationOption'};
    const passed=['new_session','event_history','reliable_stop','artifacts','identity_attribution','model_configuration',
      ...(approval?['tool_approval']:[])];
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

test('release notes require three distinct pinned integrations and publish only the checked scope',async()=>{
  const {releaseNotes}=await import('../../scripts/release/support.mjs');
  const {default:pins}=await import('./runtime-support.json',{with:{type:'json'}});
  const f=fixture();
  for (const harness of ['hermes','hermes','opencode','openclaw']) {
    const pin=pins.find(p=>p.harness===harness);
    const id=f.add(harness);
    const doc=f.rows.at(-1).manifest;
    const r=JSON.parse(f.files.get(id));
    for (const name of ['harness_version','adapter_version','image_digest']) doc[name]=r.subject[name]=pin[name];
    r.support={source,model:'qwen3.8-flash',served_model:'qwen3.8-flash',configuration_sha256:hash('model'),
      adapter_sha256:pin.adapter_sha256};
    const text=JSON.stringify(r);
    doc.evidence[0].report_sha256=hash(text);
    f.files.set(id,text);
  }
  const result=await manageRuntime({query:async()=>({rows:f.rows})},['matrix','/reports',source],
    path=>f.files.get(path.slice(9,-5)));
  assert.equal(result.minimum_distinct_met,true);
  const text=releaseNotes(result,source);
  assert.match(text,/qwen3\.8-flash/);
  assert.ok(text.includes(hash('model')));
  assert.doesNotMatch(text,/example.invalid|trace_sha256|harness_release_id/);
  assert.throws(()=>releaseNotes(result,'c'.repeat(40)),/SOURCE/);
  const changed=structuredClone(result);
  changed.releases.at(-1).image_digest='sha256:'+hash('changed');
  assert.throws(()=>releaseNotes(changed,source),/UNPINNED/);
  result.releases.pop();
  assert.throws(()=>releaseNotes(result,source),/MINIMUM/);
});
