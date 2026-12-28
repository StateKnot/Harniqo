import {createHash} from 'node:crypto';
import {exchangeManifest,type ExperimentManifest,type ExperimentReport,type TrialVerification} from '@harniqo/client/runtime';
import type {RunEvent} from '../shared/interface';

function digest(value:string) {
  return createHash('sha256').update(value,'utf8').digest('hex');
}

// Use only validated, closed fields. Never copy names, model identifiers, endpoint
// references, task text, reviewer comments or arbitrary status strings to disk.
export function exchangeDocument(plan:ExperimentManifest,report:ExperimentReport,ledger?:ExperimentReport['usage'][]) {
  const {progress,usage}=report;
  const g=usage.grading;
  const grade=(v?:TrialVerification)=>v?{id:v.id,state:v.state}:null;
  return {
    format:'harniqo.exchange.v1',manifest_sha256:plan.sha256,
    manifest:exchangeManifest(plan,digest),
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
