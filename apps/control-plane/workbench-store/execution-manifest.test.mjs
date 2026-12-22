import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { manifestHash,runFromManifest } from './execution-manifest.ts';
import { planTrials } from './experiments.ts';

const epoch=randomUUID();
const candidate={session_id:randomUUID(),deployment_revision_id:randomUUID(),configuration_revision_id:randomUUID(),
  stage:'stable',capabilities:['new_session','files','tool_approval'],disabled_by_policy:[],required_capabilities:[],
  approval_enabled:true,tool_policy:{read_inputs:false,write_output:'approval',clarify:false}};
const file={id:randomUUID(),filename:'orders.txt',size_bytes:1,sha256:'a'.repeat(64)};
function entry(verifier,pin=candidate,files=[]) {
  return {platform_epoch:epoch,initial_memory:'empty',prompt:'task',files,input_snapshot_id:randomUUID(),
    input_sha256:manifestHash(['task',files]),candidate:pin,budget_policy_id:randomUUID(),require_approval:false,verifier};
}
function plan(manifest,accepts_files=true) {
  const {verifier,candidate:pin,files}=manifest;
  const task={position:1,verifier,version_id:verifier==='code'?'53432448-8d75-4b38-a9e3-06ac5f749857':randomUUID(),
    version_sha256:'a'.repeat(64),files:files.length,require_approval:manifest.require_approval};
  return planTrials({repetitions:2,require_approval:false},[task],[{pin,accepts_files,issues:[]}]);
}

for(const verifier of ['artifact_sha256','file','code']) {
  test(verifier+' requires a writable artifact even without an input attachment',()=>{
    for(const change of [{tool_policy:{...candidate.tool_policy,write_output:'disabled'}},
      {capabilities:['new_session','tool_approval']},{disabled_by_policy:['files']}]) {
      const blocked=entry(verifier,{...candidate,...change});
      const {trials,eligible}=plan(blocked);
      assert.equal(eligible,0);
      assert.deepEqual(trials.map(t=>t.issues),[['files'],['files']]);
      assert.throws(()=>runFromManifest(blocked,epoch,[]),{code:'CAPABILITY_UNSUPPORTED'});
    }
    const approved=entry(verifier);
    assert.equal(plan(approved).eligible,2);
    assert.equal(plan(approved,false).eligible,0);
    assert.deepEqual(runFromManifest(approved,epoch,[]).required_capabilities,['new_session','files','tool_approval']);
    const denied=entry(verifier,{...candidate,approval_enabled:false});
    assert.deepEqual(plan(denied).trials[0].issues,['approval']);
    assert.throws(()=>runFromManifest(denied,epoch,[]),{code:'CAPABILITY_UNSUPPORTED'});
  });
}

test('ordinary comparisons and text grading retain their independent input and approval policies',()=>{
  const reader={...candidate,tool_policy:{...candidate.tool_policy,read_inputs:true,write_output:'disabled'}};
  for(const kind of [undefined,'exact_text']) {
    assert.deepEqual(runFromManifest(entry(kind,reader),epoch,[]).required_capabilities,['new_session']);
    const read=entry(kind,reader,[file]);
    assert.deepEqual(runFromManifest(read,epoch,[file]).required_capabilities,['new_session','files']);
    assert.throws(()=>runFromManifest(read,epoch,[{...file,id:randomUUID()}]),{code:'REVISION_CONFLICT'});
    assert.throws(()=>runFromManifest(entry(kind,candidate,[file]),epoch,[file]),{code:'CAPABILITY_UNSUPPORTED'});
    assert.throws(()=>runFromManifest({...read,require_approval:true,candidate:{...reader,approval_enabled:false}},
      epoch,[file]),{code:'CAPABILITY_UNSUPPORTED'});
  }
});
