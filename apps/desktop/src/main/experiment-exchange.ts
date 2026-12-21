import {createHash} from 'node:crypto';
import type {ExperimentManifest,ExperimentReport,TrialVerification} from '@harniqo/client/runtime';
import type {RunEvent} from '../shared/interface';

function digest(value:string) {
  return createHash('sha256').update(value,'utf8').digest('hex');
}

// Use only validated, closed fields. Never copy names, model identifiers, endpoint
// references, task text, reviewer comments or arbitrary status strings to disk.
export function exchangeDocument(plan:ExperimentManifest,report:ExperimentReport,ledger?:ExperimentReport['usage'][]) {
  const {draft,dataset,budget}=plan;
  const {progress,usage}=report;
  const {spend}=budget;
  const g=usage.grading;
  const grade=(v?:TrialVerification)=>v?{id:v.id,state:v.state}:null;
  return {
    format:'harniqo.exchange.v1',manifest_sha256:plan.sha256,
    manifest:{
      draft,platform_epoch:plan.platform_epoch,initial_memory:plan.initial_memory,
      dataset:{id:dataset.id,sha256:dataset.sha256,version:dataset.version,confidential:dataset.confidential},
      tasks:plan.tasks.map(t=>({
        position:t.position,input_sha256:t.input_sha256,files:t.files,require_approval:t.require_approval,
        verifier:t.verifier,verifier_sha256:t.verifier_sha256,version_id:t.version_id,version_sha256:t.version_sha256,
        judge:t.judge?{profile_id:t.judge.profile_id,model_sha256:digest(t.judge.model),criteria:t.judge.criteria,
          verifier_sha256:t.judge.verifier_sha256,version_id:t.judge.version_id,version_sha256:t.judge.version_sha256}:null,
      })),
      candidates:plan.candidates.map(({pin:p,deployment_id,issues,accepts_files,estimate})=>({
        deployment_id,issues,accepts_files,estimate,
        pin:p?{
          harness:['hermes','opencode','openclaw','octop'].includes(p.harness)?p.harness:'other',
          harness_release_id:p.harness_release_id,adapter_release_id:p.adapter_release_id,release_id:p.release_id,
          integration_mode:p.integration_mode,profile:p.profile,stage:p.stage,stop_guarantee:p.stop_guarantee,
          deployment_revision_id:p.deployment_revision_id,configuration_revision_id:p.configuration_revision_id,
          configuration_sha256:p.configuration_sha256,model_sha256:digest(p.model),image_digest:p.image_digest,
          parameters_sha256:p.parameters_sha256,network_sha256:p.network_sha256,environment_sha256:p.environment_sha256,
          limits:p.limits,approval_enabled:p.approval_enabled,tool_policy:p.tool_policy,memory_policy:p.memory_policy,
          skills:p.skills.map(s=>s.sha256),mcp:p.mcp?.map(m=>m.manifest_sha256)??null,
        }:null,
      })),
      budget:{budget_policy_id:budget.budget_policy_id,spend:spend?{
        revision_id:spend.revision_id,currency:spend.currency,planned_hold:spend.planned_hold,
        per_run_hold:spend.per_run_hold,per_verification_hold:spend.per_verification_hold??null,
        verification_count:spend.verification_count??null,
      }:null},
      eligible:plan.eligible,trials:plan.trials,
    },
    report:{
      ...(ledger&&{ledger}),
      ...(report.reliability&&{reliability:report.reliability}),
      as_of:usage.as_of,state:progress.state,revision:progress.revision,summary:report.summary,items:report.items,
      execution:progress.items.map(t=>({ordinal:t.ordinal,state:t.state,run_id:t.run_id,attempt_id:t.attempt_id,
        retry:t.retry??null,verification:grade(t.verification),judge:grade(t.judge),reviews:t.review_count??0})),
      // The first 30 itemized bills do not represent the full experiment.
      totals:{currency:usage.currency,admitted:usage.admitted,billing:usage.billing,usage:usage.usage,estimates:usage.estimates,
        grading:{reserved:g.reserved,awaiting_bill:g.awaiting_bill,released:g.released,unpriced:g.unpriced,
          settled:g.settled,corrected:g.corrected,held:g.held,amount:g.amount,model:g.model,environment:g.environment,
          combined_amount:g.combined_amount,combined_held:g.combined_held}},
    },
  };
}

const knownEvents=new Set(['run.status_changed','attempt.result_observed','text.delta','text.preview_delta',
  'tool.started','tool.completed','approval.requested','input.requested','artifact.ready','native.observed',
  'usage.recorded','subtask.updated']);

// Opaque, file-local numbers preserve tool/child relationships without leaking
// provider-controlled call IDs. Equal IDs in distinct attempts are unrelated.
export function traceProjection() {
  const links=new Map<string,number>();
  return (event:RunEvent)=>{
    const call=event.start?.callId??event.tool?.callId;
    const attempt=event.source?.attemptId??null;
    const ref=call?['tool',call]:event.child?['child',event.child.id]:null;
    const key=ref?JSON.stringify([attempt,...ref]):null;
    if(key && !links.has(key)) links.set(key,links.size+1);
    return {seq:event.seq,at:new Date(event.persistedAt).toISOString(),attempt_id:attempt,
      type:knownEvents.has(event.type)?event.type:'other',state:event.state??null,
      link:key?links.get(key)!:null,outcome:event.tool?.outcome??event.child?.status??null,
      elapsed_ms:event.tool?.elapsedMs??null,characters:event.characters??null};
  };
}
