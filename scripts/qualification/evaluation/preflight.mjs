import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {privateDirectory,privateJson} from '../../../deploy/workbench/managed-host.mjs';
import {manifestHash} from '../../../apps/control-plane/workbench-store/execution-manifest.ts';
import {planTrials} from '../../../apps/control-plane/workbench-store/experiments.ts';
import {exchangeManifest,validExperiment} from '../../../packages/client/runtime.ts';
import {reconcilePlanBudget} from '../../../packages/client/experiment-ledger.mjs';
import {ExecutionMismatch,reviewedSupport,supportedCandidate} from '../candidate-support.mjs';

// Check the saved, still idle experiment against the reviewed combinations.
// No model requests, reservations or changes to ordinary project admission.
export async function preflight(directory,expected) {
  let step='saved experiment';
  try {
    await privateDirectory(directory);
    const saved=await privateJson(join(directory,'experiment.json'),16*1024*1024);
    assert.ok(validExperiment(saved));
    const {sha256,...m}=saved.manifest;
    assert.ok(manifestHash(m)===sha256);
    const {draft,dataset,tasks,candidates,budget}=m;
    step='baseline matrix';
    assert.ok(draft.purpose==='baseline' && !draft.injections && !draft.rerun_of && !m.blockers.length &&
      dataset.id===draft.dataset_id && dataset.task_count===20 && tasks.length===20 &&
      tasks.every((t,i)=>t.position===i+1) && draft.repetitions===3 &&
      candidates.length===3 && draft.session_ids.length===3 && new Set(draft.session_ids).size===3 &&
      new Set(candidates.map(c=>c.deployment_id)).size===3 && m.trials.length===180);
    step='reviewed support matrix';
    const {source,combinations}=await reviewedSupport(directory,expected);
    const harnesses=[];
    for(const [i,c] of candidates.entries()) {
      step='candidate '+(i+1)+' deployment, release, model or configuration';
      const p=c.pin;
      assert.ok(p && p.session_id===draft.session_ids[i] && p.session_id===c.session_id &&
        p.deployment_id===c.deployment_id && !c.issues.length && !harnesses.includes(p.harness));
      const check=supportedCandidate(p,combinations);
      harnesses.push(p.harness);
      let runnable=false;
      for(const task of tasks) {
        const first=m.trials[((task.position-1)*3+i)*3];
        if(first.issues.length) continue; // Retain incompatible positions in the denominator.
        step='candidate '+(i+1)+' task '+task.position+' capabilities';
        check(!!task.files,draft.require_approval||task.require_approval,task.verifier);
        runnable=true;
      }
      step='candidate '+(i+1)+' has no runnable tasks';
      assert.ok(runnable);
    }
    step='trial coordinates or exclusions';
    const {trials,eligible}=planTrials(draft,tasks,candidates);
    assert.deepEqual(m.trials,trials);
    assert.equal(m.eligible,eligible);
    step='budget, grading holds or concurrency';
    assert.ok(budget.spend?.per_verification_hold && eligible<=Math.min(budget.project_remaining,budget.organization_remaining)
      && draft.concurrency<=budget.concurrent_limit);
    reconcilePlanBudget(m);
    const receipt={source,manifest_sha256:sha256,support_sha256:expected,harnesses,planned:trials.length,
      eligible,excluded:trials.length-eligible,structured_checks_only:true};
    // Only the receipt goes to stdout. Compare the entire exportable projection,
    // since the private manifest digest cannot be recomputed from a redacted file.
    const manifest=exchangeManifest(saved.manifest,value=>createHash('sha256').update(value).digest('hex'));
    return {receipt,manifest};
  } catch(error) {
    // Do not include assertions, model names, dataset contents or file paths in CLI errors.
    if(error instanceof ExecutionMismatch) step+=' ('+error.message+')';
    throw Error('Scale preflight failed at '+step+'.');
  }
}
