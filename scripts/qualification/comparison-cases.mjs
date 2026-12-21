import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { validComparisonDraft,validComparison,validComparisonReport } from '../../packages/client/runtime.ts';
import { manifestHash } from '../../apps/control-plane/workbench-store/execution-manifest.ts';

const json=file=>JSON.parse(readFileSync(file,'utf8'));
const base=new URL('../../examples/evaluation/comparison/',import.meta.url);
const {tasks}=json(new URL('tasks.json',base));
const [mode,...args]=process.argv.slice(2);
const check=mode==='check';
const preview=mode==='preview';
const match=mode==='match';
if(!((check && !args.length)||(preview && args.length===4)||(match && args.length===3)))
  throw Error('Expected check, preview SNAPSHOT ROOT1 ROOT2 ROOT3 or match TASK COMPARISON.json REPORT.json');

const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
assert.deepEqual(tasks.map(t=>t.id),['file','code','approval']);
for(const task of tasks) {
  assert.ok(task.success_condition.trim());
  assert.equal(task.require_approval,task.id==='approval');
  assert.deepEqual(task.files.map(f=>f.filename),task.id==='file'?['orders.txt']:[]);
  for(const file of task.files) {
    const bytes=readFileSync(new URL(file.filename,base));
    assert.equal(bytes.length,file.size_bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),file.sha256);
  }
}
function draft(task,snapshot,roots) {
  const value={mode:'configuration',prompt:task.prompt,session_ids:roots,
    input_snapshot_id:task.files.length?snapshot:null,concurrency:3,require_approval:task.require_approval};
  assert.ok(validComparisonDraft(value) && roots.length===3 && new Set(roots).size===3);
  return value;
}

if(match) {
  // The saved response is private. Never print the plan, prompt or raw report on failure.
  const task=tasks.find(t=>t.id===args[0]);
  assert.ok(task);
  const saved=json(args[1]),report=json(args[2]);
  assert.ok(validComparison(saved) && validComparisonReport(report));
  const {snapshot_sha256,...plan}=saved.plan;
  assert.ok(snapshot_sha256===manifestHash(plan) && snapshot_sha256===report.snapshot_sha256);
  assert.ok(saved.id===report.comparison_id && report.organization_id===plan.organization_id && report.project_id===plan.project_id);
  assert.ok(manifestHash(plan.files.map(({id,...f})=>f))===manifestHash(task.files));
  assert.ok(!!plan.draft.input_snapshot_id===!!task.files.length);
  assert.ok(manifestHash(saved.origin??null)===manifestHash(report.origin));
  assert.ok(manifestHash(plan.draft)===manifestHash(draft(task,plan.draft.input_snapshot_id,plan.draft.session_ids)));
  assert.ok(report.input_sha256===plan.input_sha256 && plan.input_sha256===manifestHash([task.prompt,plan.files]));
  assert.ok(!plan.blockers.length && plan.candidates.length===3 && report.items.length===3);
  assert.ok(new Set(plan.candidates.map(c=>c.harness)).size===3);
  assert.ok(new Set(plan.candidates.map(c=>c.deployment_id)).size===3);
  for(const [i,c] of plan.candidates.entries()) {
    const result=report.items[i];
    assert.ok(c.stage==='stable' && c.session_id===plan.draft.session_ids[i] && c.session_id===result.root_id);
    const harness=['hermes','openclaw','opencode','octop'].includes(c.harness)?c.harness:'other';
    assert.ok(harness===result.harness && c.integration_mode===result.integration_mode);
    assert.ok(c.deployment_id===result.deployment_id && c.deployment_revision_id===result.deployment_revision_id &&
      c.configuration_sha256===result.configuration_sha256 && c.release_id===result.release_id);
    assert.ok(['failed','cancelled','succeeded'].includes(result.state));
    if(result.state==='succeeded') assert.ok(result.run_id && result.attempt_id);
  }
  const runs=report.items.map(r=>r.run_id).filter(Boolean);
  assert.ok(runs.length===new Set(runs).size && report.items.some(r=>r.choices && r.run_id));
  console.log(JSON.stringify({matched:task.id,report_id:report.report_id,scope:'saved inputs and exported identities only'}));
} else {
  const [snapshot,...roots]=preview ? args : [uuid(0),uuid(1),uuid(2),uuid(3)];
  assert.ok(!roots.includes(snapshot));
  const bodies=tasks.map(task=>({id:task.id,body:draft(task,snapshot,roots)}));
  console.log(JSON.stringify(preview?bodies:{drafts:bodies.map(b=>b.id),scope:'offline inputs only'},null,2));
}
