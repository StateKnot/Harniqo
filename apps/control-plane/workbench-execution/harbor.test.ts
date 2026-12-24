import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {ExperimentManifest} from '@harniqo/client/runtime';
import {manifestHash} from '../workbench-store/execution-manifest.ts';
import {executeHarborTrial,type NativeTerminal} from './harbor.ts';

function fixture(){
  const id=randomUUID;
  const prompt='  原文\r\n<!-- canary -->\r\n📦  ';
  const file={filename:'输入.txt',size_bytes:10,sha256:'b'.repeat(64)};
  // Only fields consumed by the worker boundary. The store owns plan validation.
  const body={draft:{experiment_id:id()},tasks:[{input_sha256:manifestHash([prompt,[file]])}],
    candidates:[{pin:{harness:'hermes',harness_version:'1.0',limits:{wall_time_seconds:30}}}],
    trials:[{ordinal:1,task:1,candidate:1,issues:[]}],eligible:1};
  const plan={...body,sha256:manifestHash(body)} as unknown as ExperimentManifest;
  const runId=id(),attemptId=id();
  const assignment={plan,ordinal:1,runId,attemptId,prompt,files:[{...file,id:id()}]};
  const terminal:NativeTerminal={runId,attemptId,state:'succeeded',output:'  答案\n📦\r\n',lastSeq:5};
  return {assignment,terminal};
}

test('refuse altered input, manifest or cancelled assignment before starting any worker',async()=>{
  const {assignment}=fixture();
  const config={scratch:tmpdir(),python:'/missing'};
  let calls=0;
  const native=async()=>{calls++;throw Error('unexpected dispatch');};
  for(const a of [{...assignment,prompt:assignment.prompt.trim()},
    {...assignment,files:[]},{...assignment,ordinal:0},{...assignment,plan:{...assignment.plan,eligible:0}}])
    await assert.rejects(executeHarborTrial(config,a,new AbortController().signal,native),/invalid_evaluation_assignment/);
  await assert.rejects(executeHarborTrial(config,assignment,AbortSignal.abort(),native),{name:'AbortError'});
  assert.equal(calls,0);
});

const python=process.env.HARNIQO_TEST_HARBOR_PYTHON;
test('one Harbor Trial exchanges native results and never replays uncertain work',{skip:!python,timeout:30000},async t=>{
  const scratch=await mkdtemp(join(tmpdir(),'harniqo-test-'));
  t.after(()=>rm(scratch,{recursive:true,force:true}));
  const config={scratch,python:python!};
  for(const mode of ['succeeded','failed','cancelled','wrong_attempt','lost','abort'] as const){
    await t.test(mode,async()=>{
      const {assignment,terminal}=fixture();
      const controller=new AbortController();
      let calls=0;
      const run=executeHarborTrial(config,assignment,controller.signal,async signal=>{
        calls++;
        assert.equal(signal.aborted,false);
        if(mode==='lost') throw Error('receipt lost');
        if(mode==='abort') {controller.abort();return new Promise<never>(()=>{});}
        if(mode==='wrong_attempt') return {...terminal,attemptId:randomUUID()};
        return {...terminal,state:mode,output:mode==='cancelled'?'':terminal.output};
      });
      if(mode==='wrong_attempt'||mode==='lost'||mode==='abort')
        await assert.rejects(run,mode==='wrong_attempt'?/evaluation_receipt_unconfirmed/:mode==='lost'?/receipt lost/:{name:'AbortError'});
      else {
        const result=await run;
        assert.equal(result.terminal.state,mode);
        assert.equal(result.trace.trajectory_id,assignment.attemptId);
        assert.equal(result.trace.session_id,assignment.runId);
      }
      assert.equal(calls,1);
      assert.deepEqual(await readdir(scratch),[]);
    });
  }
});
