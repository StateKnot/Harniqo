import {open} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {constants} from 'node:fs';
import {reconcileExecution,reconcileLedger,reconcilePlanBudget,reconcileTrace} from './experiment-ledger.mjs';
import {validFaultTargets,observeFaults,validExperimentExchange,validTrialTrace,experimentSummary,trialOutcome,matchesTrialGrading} from './runtime.ts';

// Offline reader. Report only aggregate numbers, never print the input or
// execute anything referenced by a file.
export async function read(path) {
  const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK);
  try {
    const stat=await file.stat();
    if(!stat.isFile() || stat.size>64*1024*1024) throw Error();
    // Pin the read to the selected file and its initial size, including if
    // another application is still writing a report.
    const bytes=Buffer.alloc(stat.size+1);
    let size=0;
    while(size<bytes.length) {
      const {bytesRead}=await file.read(bytes,size,bytes.length-size);
      if(!bytesRead) break;
      size+=bytesRead;
    }
    if(size!==stat.size) throw Error();
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size)));
  } finally {await file.close();}
}

export function inspect(doc,trace) {
  if(!validExperimentExchange(doc)) throw Error();
  const {manifest:m,report:r}=doc;
  const n=m.trials.length;
  const width=m.candidates.length*m.draft.repetitions;
  const rows=r.execution.map(v=>({...v,review_count:v.reviews}));
  reconcileExecution(r.items,rows,r.totals);
  if(m.dataset.id!==m.draft.dataset_id||m.draft.session_ids.length!==m.candidates.length||
    new Set(m.candidates.map(c=>c.deployment_id)).size!==m.candidates.length||
    m.candidates.some(c=>!c.pin&&!c.issues.length)||
    m.tasks.length*width!==n||m.tasks.some((t,i)=>t.position!==i+1)||n!==r.items.length||n!==rows.length||
    !isDeepStrictEqual(r.summary,experimentSummary(r.items,{items:rows}))) throw Error();
  for(const [i,t] of m.trials.entries()) {
    const v=rows[i],item=r.items[i],task=m.tasks[t.task-1];
    // Redaction drops capability details, but retains the frozen exclusions.
    // A candidate restriction applies to every repetition, before admission.
    const candidate=m.candidates[t.candidate-1];
    if(!candidate||candidate.issues.some(issue=>!t.issues.includes(issue))||
      (t.repetition>1&&!isDeepStrictEqual(t.issues,m.trials[i-1]?.issues))||
      (t.issues.length&&v.run_id!==null)) throw Error();
    if(!matchesTrialGrading(task,v,item)) throw Error();
    if(t.ordinal!==i+1||item.ordinal!==t.ordinal||v.ordinal!==t.ordinal||
      t.task!==Math.floor(i/width)+1||t.candidate!==Math.floor((i%width)/m.draft.repetitions)+1||
      t.repetition!==i%m.draft.repetitions+1||item.task!==t.task||item.candidate!==t.candidate||
      item.repetition!==t.repetition||!!t.issues.length!==(v.state==='incompatible')||
      item.final!==trialOutcome(v,item)||item.first!==(v.retry?'infrastructure_error':item.final)||
      (v.retry&&!m.draft.retry_undispatched)||
      (item.delivery==='verified'&&item.final!=='passed')) throw Error();
  }
  if(m.draft.injections||r.reliability?.length) {
    const transitions={};
    for(const sample of r.reliability??[]) {
      const seq=sample.started_seq??sample.reconciliation_seq;
      if(seq===null) continue;
      if(!rows[sample.ordinal-1]?.run_id||r.items[sample.ordinal-1]?.execution_ms===null) throw Error();
      transitions[sample.ordinal]=seq;
    }
    if(!validFaultTargets(m.draft,m.trials)||!isDeepStrictEqual(r.reliability,
        observeFaults(m.draft.injections,r.items,{items:rows},transitions))) throw Error();
  } else if(m.draft.purpose!=='reliability'&&r.reliability) throw Error();
  if(r.ledger) reconcileLedger(doc);
  else reconcilePlanBudget(m);
  if(trace!==undefined) {
    if(!validTrialTrace(trace)) throw Error();
    const t=r.items[trace.ordinal-1],v=rows[trace.ordinal-1];
    if(!t||trace.manifest_sha256!==doc.manifest_sha256||trace.experiment_id!==m.draft.experiment_id||
      trace.trial_id!==t.trial_id||trace.run_id!==v.run_id||trace.state!==v.state||
      trace.first_attempt_id!==t.first_attempt_id||trace.attempt_id!==v.attempt_id) throw Error();
    reconcileTrace(t,v,trace,r.reliability?.find(s=>s.ordinal===trace.ordinal));
  }
  return {purpose:m.draft.purpose,first:r.summary.first,final:r.summary.final,
    ...(trace&&{events:trace.events.length,pruned_through:trace.pruned_through})};
}

// The renderer gets a read-only projection, never the file, local path,
// experiment draft, underlying deployment identities or executable actions.
export async function readLocalReport(path) {
  const doc=await read(path);
  inspect(doc);
  const {manifest:m,report:r}=doc;
  return {
    purpose:m.draft.purpose,asOf:r.as_of,manifest:doc.manifest_sha256,
    hasLedger:!!r.ledger,summary:r.summary,usage:r.totals.usage,
    // inspect() reconciles every page, attempt, grading ID and amount first.
    // Join within the original ledger page before the UI filters or paginates.
    accounting:r.ledger?{
      totals:{...r.totals,as_of:r.as_of,planned:r.items.length},
      maxSpend:m.draft.max_spend,
      bills:r.ledger.flatMap(page=>page.items.map(item=>({
        item,grades:page.grading.items.filter(fee=>fee.ordinal===item.ordinal),
      }))),
    }:null,
    tasks:m.tasks.length,repetitions:m.draft.repetitions,
    candidates:m.candidates.map(({pin:p})=>p&&({
      harness:p.harness,stage:p.stage,model_sha256:p.model_sha256,
      parameters_sha256:p.parameters_sha256,environment_sha256:p.environment_sha256,
    })),
    rows:r.items.map(({ordinal,task,candidate,repetition,first,final,delivery,archived,wait_ms,startup_ms,execution_ms,human_ms,grading_ms},index)=>{
      const {verification,judge}=r.execution[index];
      return {ordinal,task,candidate,repetition,first,final,delivery,archived,wait_ms,startup_ms,execution_ms,human_ms,grading_ms,
        verifier:m.tasks[task-1].verifier,verification:verification?.id??null,grade:verification?.state??null,
        judge:judge?.state??null};
    }),
  };
}
