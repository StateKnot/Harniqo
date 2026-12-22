import {open} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {pathToFileURL} from 'node:url';
import {reconcileLedger} from '../../packages/client/experiment-ledger.mjs';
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
  if(m.dataset.id!==m.draft.dataset_id||m.draft.session_ids.length!==m.candidates.length||
    m.tasks.length*width!==n||m.tasks.some((t,i)=>t.position!==i+1)||n!==r.items.length||n!==rows.length||
    new Set(r.items.map(t=>t.trial_id)).size!==n||m.eligible!==m.trials.filter(t=>!t.issues.length).length||
    r.totals.admitted!==rows.filter(t=>t.run_id).length||
    !isDeepStrictEqual(r.summary,experimentSummary(r.items,{items:rows}))) throw Error();
  for(const [i,t] of m.trials.entries()) {
    const v=rows[i],item=r.items[i];
    if(t.ordinal!==i+1||item.ordinal!==t.ordinal||v.ordinal!==t.ordinal||
      t.task!==Math.floor(i/width)+1||t.candidate!==Math.floor((i%width)/m.draft.repetitions)+1||
      t.repetition!==i%m.draft.repetitions+1||item.task!==t.task||item.candidate!==t.candidate||
      item.repetition!==t.repetition||!!t.issues.length!==(v.state==='incompatible')||
      item.final!==trialOutcome(v,item)||item.first!==(v.retry?'infrastructure_error':item.final)||
      (v.retry&&(v.retry.first_attempt_id!==item.first_attempt_id||!m.draft.retry_undispatched||
        (v.attempt_id&&v.retry.attempt_id!==v.attempt_id)))||
      (item.delivery==='verified'&&item.final!=='passed')) throw Error();
  }
  if(m.draft.injections||r.reliability?.length) {
    const transitions={};
    for(const sample of r.reliability??[]) if(sample.reconciliation_seq!==null) {
      if(!rows[sample.ordinal-1]?.run_id) throw Error();
      transitions[sample.ordinal]=sample.reconciliation_seq;
    }
    if(!validFaultTargets(m.draft,m.trials)||!isDeepStrictEqual(r.reliability,
        observeFaults(m.draft.injections,r.items,{items:rows},transitions))) throw Error();
  } else if(m.draft.purpose!=='reliability'&&r.reliability) throw Error();
  if(r.ledger) reconcileLedger(doc);
  if(trace!==undefined) {
    if(!validTrialTrace(trace)) throw Error();
    const t=r.items[trace.ordinal-1],v=rows[trace.ordinal-1];
    if(!t||trace.manifest_sha256!==doc.manifest_sha256||trace.experiment_id!==m.draft.experiment_id||
      trace.trial_id!==t.trial_id||trace.run_id!==v.run_id||trace.state!==v.state||
      trace.first_attempt_id!==t.first_attempt_id||trace.attempt_id!==v.attempt_id||
      trace.events.length!==trace.last_seq-trace.pruned_through||trace.events.some((e,i)=>
        e.seq!==trace.pruned_through+i+1||(e.attempt_id!==null&&e.attempt_id!==(v.attempt_id??v.retry?.attempt_id)&&e.attempt_id!==t.first_attempt_id))) throw Error();
    const seq=r.reliability?.find(s=>s.ordinal===trace.ordinal)?.reconciliation_seq;
    if(seq!=null&&!trace.events.some(e=>e.seq===seq&&e.type==='run.status_changed'&&e.state==='reconciling')) throw Error();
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
