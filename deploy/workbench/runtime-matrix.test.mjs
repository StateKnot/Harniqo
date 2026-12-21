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
