import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {experimentSummary,observeFaults,trialOutcome,type ExperimentReport,type ReportTrial} from '@harniqo/client/runtime';
import {ObjectStoreError} from '../workbench-assets/object-store.ts';
import {checkDeliveryFile} from './experiment-report.ts';

test('only complete, digest-matched bytes establish file delivery',async()=>{
  const digest=createHash('sha256').update('abcd').digest('hex');
  const read=(source:string|ObjectStoreError,signal=new AbortController().signal)=>checkDeliveryFile({
    async get(){
      if(source instanceof ObjectStoreError) throw source;
      return (async function*(){for(const c of source) yield Buffer.from(c);})();
    }
  },'file',4,digest,signal);
  assert.equal(await read('abcd'),'verified');
  for(const invalid of ['abc','abcde','abdc',new ObjectStoreError('not_found')])
    assert.equal(await read(invalid),'unavailable');
  assert.equal(await read(new ObjectStoreError('unavailable')),'unknown');
  assert.equal(await read('',AbortSignal.abort()),'unknown');
});

const fixtures=JSON.parse(readFileSync(new URL('../../../packages/contracts/fixtures/cases.json',import.meta.url),'utf8'));
const seed:ExperimentReport=fixtures.cases.find((c:{id:string})=>c.id==='experiment-report-delivered').instance;
const status=seed.progress.items[0]!,row=seed.items[0]!;

test('a cancellation sample needs execution, including a measured zero milliseconds',()=>{
  const cancelled={...row,first:'cancelled' as const,final:'cancelled' as const};
  const sample=(execution_ms:number|null,run_id:string|null,events:Record<number,number>={})=>observeFaults({run_cancel:[1]},
    [{...cancelled,execution_ms}],{...seed.progress,items:[{...status,state:'cancelled',run_id}]},events)[0]!.observation;
  assert.equal(sample(null,null),'not_observed');
  assert.equal(sample(null,status.run_id),'not_observed');
  assert.equal(sample(10,status.run_id),'unavailable');
  assert.equal(sample(0,status.run_id,{1:4}),'observed');
  assert.equal(sample(10,status.run_id,{1:4}),'observed');
});

test('missing evidence and failed execution are distinct from a graded task failure',()=>{
  const {verification,...plain}=status;
  assert.equal(trialOutcome(plain,row),'missing');
  assert.equal(trialOutcome(status,{...row,archived:false}),'unknown');
  assert.equal(trialOutcome({...plain,state:'failed',run_id:null},row),'skipped');
  assert.equal(trialOutcome({...plain,state:'failed'},{...row,execution_ms:null}),'infrastructure_error');
  assert.equal(trialOutcome({...plain,state:'failed'},row),'execution_error');
  assert.equal(trialOutcome({...plain,state:'reconciling'},row),'unknown');
  for(const [state,expected] of [['pending','grading'],['verifier_error','verifier_error'],['failed','task_failed']] as const)
    assert.equal(trialOutcome({...status,verification:{...verification!,state}},row),expected);
});

test('preserve planned denominator, count repeats within a candidate and keep conflicting Judge advisory',()=>{
  const second={...status,ordinal:2,verification:{id:'objective',state:'failed' as const},judge:{id:'judge',state:'passed' as const}};
  const third={...status,ordinal:3,retry:{first_attempt_id:'first',attempt_id:status.attempt_id!,
    first_environment_ms:1,reason:'not_dispatched' as const}};
  const rows:ReportTrial[]=[row,
    {...row,ordinal:2,repetition:2,first:'task_failed',final:'task_failed',delivery:'not_passed'},
    {...row,ordinal:3,candidate:2,first:'infrastructure_error',delivery:'unknown'},
    {...row,ordinal:4,candidate:2,repetition:2,first:'cancelled',final:'cancelled',delivery:'not_passed'}];
  const result=experimentSummary(rows,{...seed.progress,items:[status,second,third,
    {ordinal:4,state:'cancelled',session_id:null,run_id:null,attempt_id:null,issue:null}]});
  assert.deepEqual(result.first,{planned:4,valid:2,passed:1,delivered:1,repeated:1,mixed:1});
  assert.deepEqual(result.final,{...result.first,valid:3,passed:2});
  assert.equal(result.candidates[1]!.final.repeated,0);
  assert.equal(result.retries,1);
  assert.equal(result.conflicts,1);
});
