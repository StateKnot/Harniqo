import {open} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {pathToFileURL} from 'node:url';
import {reconcileExecution,reconcileLedger,reconcilePlanBudget,reconcileTrace} from '../../packages/client/experiment-ledger.mjs';
import {validFaultTargets,observeFaults,validExperimentExchange,validTrialTrace,experimentSummary,trialOutcome} from '../../packages/client/runtime.ts';

// Offline reader. Report only aggregate numbers, never print the input or
// execute anything referenced by a file.
export async function read(path) {
  const file=await open(path,'r');
  try {
    const stat=await file.stat();
    if(!stat.isFile() || stat.size>64*1024*1024) throw Error();
    return JSON.parse(await file.readFile('utf8'));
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
    if(v.reviews && !!v.judge!==(task.verifier!=='judge'&&!!task.judge)) throw Error();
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

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) try {
  if(process.argv.length!==3&&process.argv.length!==4) throw Error();
  console.log(JSON.stringify(inspect(await read(process.argv[2]),process.argv[3]===undefined?undefined:await read(process.argv[3]))));
} catch {
  console.error('Cannot read or reconcile the supplied files. Usage: node scripts/contracts/read-exchange.mjs REPORT.json [TRACE.json]');
  process.exitCode=1;
}
