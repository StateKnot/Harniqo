import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gradingDemand,workspaceDemand,workspaceShortfall} from '../src/shared/workspace-demand';
import {experimentFixture,comparisonPlan} from './comparison-fixture';

test('one-use grading demand groups by revision, counts secondary judges and skips incompatible trials',()=>{
  const plan=experimentFixture('o','p','r','id',['a','b','c'],['d','e','f']).manifest;
  assert.equal(gradingDemand(plan),undefined);
  for(const task of plan.tasks) task.version_id='builtin';
  const judge={profile_id:'profile',model:'model',criteria:2,verifier_sha256:'v',version_id:'judge',version_sha256:'j'};
  plan.tasks[0]!.judge=judge;
  Object.assign(plan.tasks[1]!,{verifier:'judge',version_id:'judge',judge});
  plan.tasks[2]!.verifier='artifact_sha256';
  plan.trials[0]!.issues=['verifier'];
  assert.deepEqual(gradingDemand(plan),[
    {version:'builtin',kinds:new Set(['exact_text','artifact_sha256']),total:113},
    {version:'judge',kinds:new Set(['judge']),total:11},
  ]);
});

test('count isolated workspaces by eligible executions including repetitions and pinned file requirements',()=>{
  const sessions=['a','b','c'],deployments=['d','e','f'];
  const plan=experimentFixture('o','p','r','id',sessions,deployments).manifest;
  plan.tasks[0]!.verifier='code';
  plan.tasks[1]!.files=1;
  plan.tasks[2]!.verifier='artifact_sha256';
  plan.trials[0]!.issues=['files'];
  plan.candidates[1]!.pin!.required_capabilities=['files'];
  const counts=workspaceDemand(plan);
  assert.deepEqual(counts.map(({pin,total,files})=>[pin.session_id,total,files]),[['a',59,8],['b',60,60]]);
  const need=counts[0]!;
  const ready=(ready:number,files_ready:number)=>workspaceShortfall(need,{mode:'dedicated',session_id:'a',ready,files_ready});
  assert.deepEqual(ready(60,5),{minimum:3,files:3});
  assert.deepEqual(ready(55,5),{minimum:4,files:3});
  assert.deepEqual(ready(59,8),{minimum:0,files:0});
  const comparison=comparisonPlan({prompt:'text',session_ids:sessions,mode:'configuration',
    concurrency:1,require_approval:false,input_snapshot_id:null},'o','p','r',deployments);
  comparison.candidates[0]!.required_capabilities=['files'];
  assert.deepEqual(workspaceDemand(comparison).map(x=>[x.total,x.files]),[[1,1],[1,0],[1,0]]);
  comparison.files.push({filename:'a',id:'f',sha256:'a'.repeat(64),size_bytes:2});
  assert.ok(workspaceDemand(comparison).every(x=>x.files===1));
});
