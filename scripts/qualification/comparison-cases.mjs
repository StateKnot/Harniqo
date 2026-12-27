import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validComparisonDraft,validComparison,validComparisonReport,validComparisonRun } from '../../packages/client/runtime.ts';
import { executionRequirements } from '../../packages/client/execution-requirements.ts';
import { manifestHash } from '../../apps/control-plane/workbench-store/execution-manifest.ts';
import { privateDirectory,privateJson,privateBytes } from '../../deploy/workbench/managed-host.mjs';
import { verifiedSupport } from '../release/support.mjs';

const json=file=>JSON.parse(readFileSync(file,'utf8'));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const base=new URL('../../examples/evaluation/comparison/',import.meta.url);
const {tasks}=json(new URL('tasks.json',base));
const [mode,...args]=process.argv.slice(2);
const check=mode==='check';
const preview=mode==='preview';
const match=mode==='match';
const formal=mode==='preflight'||mode==='verify';
if(!((check && !args.length)||(preview && args.length===4)||((match||formal) && args.length===3)))
  throw Error('Expected check, preview SNAPSHOT ROOT1 ROOT2 ROOT3, match TASK COMPARISON.json REPORT.json or preflight|verify TASK DIRECTORY SUPPORT_SHA256');

const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
assert.deepEqual(tasks.map(t=>t.id),['file','code','approval']);
for(const task of tasks) {
  assert.ok(task.success_condition.trim());
  assert.equal(task.require_approval,task.id==='approval');
  assert.deepEqual(task.files.map(f=>f.filename),task.id==='file'?['orders.txt']:[]);
  for(const file of task.files) {
    const bytes=readFileSync(new URL(file.filename,base));
    assert.equal(bytes.length,file.size_bytes);
    assert.equal(hash(bytes),file.sha256);
  }
}
function draft(task,snapshot,roots) {
  const value={mode:'configuration',prompt:task.prompt,session_ids:roots,
    input_snapshot_id:task.files.length?snapshot:null,concurrency:3,require_approval:task.require_approval};
  assert.ok(validComparisonDraft(value) && roots.length===3 && new Set(roots).size===3);
  return value;
}

function savedPlan(task,saved) {
  assert.ok(task && validComparison(saved));
  const {snapshot_sha256,...plan}=saved.plan;
  assert.ok(snapshot_sha256===manifestHash(plan));
  assert.ok(manifestHash(plan.files.map(({id,...f})=>f))===manifestHash(task.files));
  assert.ok(!!plan.draft.input_snapshot_id===!!task.files.length);
  assert.ok(manifestHash(plan.draft)===manifestHash(draft(task,plan.draft.input_snapshot_id,plan.draft.session_ids)));
  assert.ok(plan.input_sha256===manifestHash([task.prompt,plan.files]));
  assert.ok(!plan.blockers.length && plan.candidates.length===3);
  assert.ok(new Set(plan.candidates.map(c=>c.harness)).size===3);
  assert.ok(new Set(plan.candidates.map(c=>c.deployment_id)).size===3);
  assert.ok(plan.candidates.every((c,i)=>c.stage==='stable' && c.session_id===plan.draft.session_ids[i]));
  return saved.plan;
}

function matchReport(saved,report) {
  const {plan}=saved;
  assert.ok(validComparisonReport(report) && report.items.length===3);
  assert.ok(plan.snapshot_sha256===report.snapshot_sha256 && report.input_sha256===plan.input_sha256);
  assert.ok(saved.id===report.comparison_id && report.organization_id===plan.organization_id && report.project_id===plan.project_id);
  assert.ok(manifestHash(saved.origin??null)===manifestHash(report.origin));
  for(const [i,c] of plan.candidates.entries()) {
    const result=report.items[i];
    assert.ok(c.session_id===result.root_id);
    const harness=['hermes','openclaw','opencode','octop'].includes(c.harness)?c.harness:'other';
    assert.ok(harness===result.harness && c.integration_mode===result.integration_mode);
    assert.ok(c.deployment_id===result.deployment_id && c.deployment_revision_id===result.deployment_revision_id &&
      c.configuration_sha256===result.configuration_sha256 && c.release_id===result.release_id);
    assert.ok(['failed','cancelled','succeeded'].includes(result.state));
    if(result.state==='succeeded') assert.ok(result.run_id && result.attempt_id);
    const m=result.metrics;
    assert.ok(!m || (m.root_id===result.root_id && m.run_id===result.run_id && m.attempt_id===result.attempt_id));
  }
  for(const field of ['run_id','attempt_id']) {
    const ids=report.items.map(r=>r[field]).filter(Boolean);
    assert.ok(ids.length===new Set(ids).size);
  }
  assert.ok(report.items.some(r=>r.choices && r.run_id));
}

const identity=['harness','harness_release_id','adapter_release_id','harness_version','adapter_version',
  'image_digest','integration_mode','profile','stop_guarantee','model'];
function checkCandidate(task,c,combinations) {
  const matches=combinations.filter(({row})=>row.id===c.release_id &&
    row.platform_configuration_sha256===c.configuration_sha256 && identity.every(k=>row[k]===c[k]));
  assert.ok(matches.length===1);
  // The approval task must actually be able to write receipt.txt. It has no input attachment.
  const check=executionRequirements(c,!!task.files.length,task.require_approval,task.require_approval?'file':undefined);
  assert.ok(!check.issues.size);
  for(const capability of check.requirements)
    assert.ok(matches[0].verified.includes(capability==='strong_stop'?'reliable_stop':capability));
}

function checkRun(saved,item,i,detail) {
  const {plan}=saved;
  const candidate=plan.candidates[i];
  assert.ok(validComparisonRun(detail) && detail.comparison_id===saved.id && detail.snapshot_sha256===plan.snapshot_sha256);
  assert.ok(detail.started_at && detail.ended_at && detail.attempt_id && detail.served_model===candidate.model);
  assert.ok(detail.input_matches && detail.input_sha256===plan.input_sha256 &&
    (!plan.draft.input_snapshot_id || detail.input_snapshot_id===plan.draft.input_snapshot_id));
  assert.ok(detail.configuration_revision_id===candidate.configuration_revision_id &&
    detail.deployment_revision_id===candidate.deployment_revision_id);
  assert.ok(['root_id','run_id','attempt_id','state'].every(key=>detail[key]===item[key]));
  assert.ok(item.metrics && item.metrics.active_phase===null);
  assert.ok(item.output_sha256===(detail.output_text===null?null:hash(detail.output_text)));
  assert.ok(!detail.more_artifacts && detail.artifacts.length===item.artifact_count &&
    detail.artifacts.every(file=>file.attempt_id===detail.attempt_id));
  const hashes=detail.artifacts.map(file=>file.sha256).sort();
  assert.ok(item.artifacts_sha256===(hashes.length?hash(hashes.join('')):null));
}

if(formal||match) {
  let step='saved comparison';
  try {
    const [name,dir,expected]=args;
    const task=tasks.find(t=>t.id===name);
    if(formal) await privateDirectory(dir);
    const read=file=>privateJson(join(dir,file+'.json'),16*1024*1024);
    const saved=match?json(dir):await read('comparison');
    const plan=savedPlan(task,saved);
    if(match) {
      step='report identities';
      const report=json(expected);
      matchReport(saved,report);
      console.log(JSON.stringify({matched:task.id,report_id:report.report_id,scope:'saved inputs and exported identities only'}));
    } else {
      step='reviewed support matrix';
      const source=execFileSync('git',['rev-parse','HEAD'],{cwd:new URL('../../',import.meta.url),encoding:'utf8'}).trim();
      const bytes=await privateBytes(join(dir,'support.json'),16*1024*1024);
      assert.ok(hash(bytes)===expected);
      const {combinations}=verifiedSupport(JSON.parse(bytes),source);
      for(const [i,c] of plan.candidates.entries()) {
        step='candidate '+(i+1)+' release, model, configuration or capability';
        checkCandidate(task,c,combinations);
      }
      if(mode==='verify') {
        step='exported report';
        const report=await read('report');
        matchReport(saved,report);
        const sessions=new Set(plan.draft.session_ids),workspaces=new Set();
        for(const [i,item] of report.items.entries()) {
          step='candidate '+(i+1)+' execution or output';
          const detail=await read('run-'+(i+1));
          checkRun(saved,item,i,detail);
          assert.ok(!sessions.has(detail.session_id) && !workspaces.has(detail.workspace_id));
          sessions.add(detail.session_id);
          workspaces.add(detail.workspace_id);
        }
      }
      console.log(JSON.stringify({mode,task:name,source,snapshot_sha256:plan.snapshot_sha256,
        support_sha256:expected,harnesses:plan.candidates.map(c=>c.harness),structured_checks_only:true}));
    }
  } catch {
    console.error('Comparison check failed at '+step+'.');
    process.exitCode=1;
  }
} else {
  const [snapshot,...roots]=preview ? args : [uuid(0),uuid(1),uuid(2),uuid(3)];
  assert.ok(!roots.includes(snapshot));
  const bodies=tasks.map(task=>({id:task.id,body:draft(task,snapshot,roots)}));
  console.log(JSON.stringify(preview?bodies:{drafts:bodies.map(b=>b.id),scope:'offline inputs only'},null,2));
}
