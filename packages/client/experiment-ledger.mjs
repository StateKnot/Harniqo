import {isDeepStrictEqual} from 'node:util';

// Only the validated position and a fixed reason cross the local file boundary.
export class TrialBillingConflict extends Error {
  constructor(ordinal,reason) {
    super('Inconsistent experiment ledger');
    this.ordinal=ordinal;
    this.reason=reason;
  }
}

function check(ok) {
  if(!ok) throw Error('Inconsistent experiment ledger');
}

// The contract bounds decimal precision. Keep SQL SUM(NULL,...) semantics:
// an entirely unknown measurement must stay null.
function units(value) {
  const [whole,fraction='']=String(value).split('.');
  check(fraction.length<=24);
  return BigInt(whole+fraction.padEnd(24,'0'));
}
// Derive reservations from the frozen matrix. Counting stated fees alone
// would let a missing grade and an equally understated total agree.
export function reconcilePlanBudget(m) {
  const {draft,budget:{spend},eligible}=m;
  const runnable=m.trials.filter(t=>!t.issues.length);
  check(runnable.length===eligible);
  const blocked=!!m.blockers?.length;
  if(!blocked) check(eligible<=draft.max_runs&&(draft.max_spend===null||spend));
  if(!spend) return;
  let hold=BigInt(eligible)*units(spend.per_run_hold);
  if(spend.per_verification_hold!=null) {
    const supplemental=runnable.filter(t=>{
      const task=m.tasks[t.task-1];
      return task.verifier!=='judge'&&task.judge;
    }).length;
    const grades=eligible+supplemental;
    check(spend.verification_count===grades);
    hold+=BigInt(grades)*units(spend.per_verification_hold);
  } else check(spend.verification_count==null);
  check(units(spend.planned_hold)===hold);
  // A blocked preview remains readable so the operator can correct it.
  if(!blocked) check((spend.remaining==null||hold<=units(spend.remaining))&&
    (draft.max_spend===null||hold<=units(draft.max_spend)));
}

function total(expected,values) {
  const known=values.filter(v=>v!==null);
  check(known.length?expected!==null&&units(expected)===known.reduce((n,v)=>n+units(v),0n):expected===null);
}
function charges(summary,rows,parts) {
  for(const state of ['reserved','awaiting_bill','released','settled','unpriced'])
    check(summary[state]===rows.filter(t=>t.billing===state).length);
  check(summary.corrected===rows.filter(t=>t.previous_amount!==null).length);
  for(const key of ['amount','held']) total(summary[key],rows.map(t=>t[key]));
  for(const key of ['model','environment']) total(summary[key],parts.map(t=>t[key]));
}
function unique(values) {
  const ids=values.filter(v=>v!==null);
  check(ids.length===new Set(ids).size);
}

// A finished Run may have released its active Attempt. The report retains
// the first Attempt and, for a retry, both the original and replacement IDs.
function executionAttempts(row,status) {
  const first=row ? row.first_attempt_id : (status.retry?.first_attempt_id??status.attempt_id);
  const ids=[first,status.retry?.attempt_id].filter(Boolean);
  const waiting=status.state==='waiting_approval'||status.state==='waiting_input';
  // Human review opens only after every assigned automatic grade has finished.
  // A verifier error is reviewable, but a queued or absent result is not.
  if(status.review_count || status.reviews) {
    const finished=v=>['passed','failed','verifier_error'].includes(v?.state);
    check(finished(status.verification)&&(!status.judge||finished(status.judge)));
  }
  check((status.run_id||!ids.length)&&(!status.attempt_id||ids.at(-1)===status.attempt_id)&&
    (!waiting||status.attempt_id)&&
    (!status.verification||(status.state==='succeeded'&&status.attempt_id))&&(!status.judge||status.verification)&&
    (!status.retry||(first&&status.retry.first_attempt_id===first&&first!==status.retry.attempt_id)));
  return ids;
}

// A start may have expired before its completion. Still bind every retained
// link to exactly one attempt and one kind of activity.
export function reconcileTrace(row,status,trace,sample) {
  const attempts=executionAttempts(row,status);
  const links=new Map();
  check(trace.events.length===trace.last_seq-trace.pruned_through);
  let seq=trace.pruned_through,firstRunning,previousState;
  for(const event of trace.events) {
    const {attempt_id:attempt,type,state,link}=event;
    check(event.seq===++seq);
    if(type==='run.status_changed') {
      check(attempt===null&&state!==null&&link===null);
      if(sample?.started_seq!=null) {
        check(previousState!=='cancelled');
        if(state==='running') firstRunning??=seq;
        previousState=state;
      }
      if(['succeeded','failed','cancelled'].includes(state)) check(state===trace.state);
      continue;
    }
    // retry_trial_prestart requires zero native events on the first Attempt.
    // Only platform transitions can precede the actual dispatch in this case.
    check(attempt===attempts.at(-1)&&attempt!=null&&state===null);
    const kind=type==='subtask.updated'?'child':type==='tool.started'||type==='tool.completed'?'tool':null;
    check((kind===null)===(link===null));
    if(kind) {
      const owner=links.get(link);
      if(owner) check(owner.attempt===attempt&&owner.kind===kind);
      else links.set(link,{attempt,kind});
    }
  }
  if(sample?.started_seq!=null) {
    check(sample.ordinal===row.ordinal&&sample.started_seq===firstRunning&&previousState==='cancelled');
  }
  if(sample?.reconciliation_seq!=null) {
    const event=trace.events[sample.reconciliation_seq-trace.pruned_through-1];
    check(event?.type==='run.status_changed'&&event.state==='reconciling');
  }
}

// The live matrix already routes approvals. Check the same ownership rules
// there as in a report, where released first attempts are also available.
export function reconcileProgress(execution,items) {
  unique(execution.map(status=>status.session_id??null));
  const runs=execution.map(status=>status.run_id).filter(Boolean);
  const attempts=execution.flatMap((status,i)=>executionAttempts(items?.[i],status));
  const grades=execution.flatMap(status=>[status.verification?.id,status.judge?.id]).filter(Boolean);
  unique(runs);
  unique(attempts);
  unique(grades);
  return {runs:runs.length,attempts:attempts.length};
}

// Check all planned rows even when only the first page (or no ledger) is
// available. Repeating an Attempt must not produce a second observation.
export function reconcileExecution(items,execution,totals) {
  check(items.length===execution.length);
  unique(items.map(row=>row.trial_id));
  const {runs,attempts}=reconcileProgress(execution,items);
  check(runs===totals.admitted && attempts===totals.usage.attempts &&
    execution.filter(status=>status.retry).length===totals.usage.retries);
}

// Trial retries require proof that the original was never dispatched. The
// first environment can still cost money, but even zero tokens would invent
// a measurement. Apply this to live billing pages without a report as well.
export function validAttemptUsage(attempts) {
  if(attempts.length>2||attempts.some((a,i)=>a.retry!==(i===1))) return false;
  if(attempts.length<2) return true;
  const [first,retry]=attempts;
  return first.attempt_id!==retry.attempt_id&&first.input_tokens===null&&first.output_tokens===null&&
    first.total_tokens===null&&first.estimate?.model==null;
}

// A live page can arrive before a report exists. Each invoice must already
// account for all its parts, including explicit zeroes on a billed retry.
function reconcileCharge(t,hold) {
  const settled=t.billing==='settled';
  const reserved=t.billing==='reserved'||t.billing==='awaiting_bill';
  check(settled===(t.amount!==null)&&settled===(t.settlement_id!==null)&&
    (settled||t.previous_amount===null)&&reserved===(t.held!==null));
  if(reserved) check(hold!=null&&units(t.held)===units(hold));
  const parts=t.attempts??[t];
  check(parts.every(a=>settled ? a.model!==null&&a.environment!==null&&!a.estimate
    : a.model===null&&a.environment===null));
  total(t.amount,parts.flatMap(a=>[a.model,a.environment]));
}

export function reconcileUsagePage(manifest,page) {
  const {items,billing:b,grading:g,currency}=page;
  const spend=manifest.budget.spend,cap=manifest.draft.max_spend;
  if(spend) check(currency===spend.currency);
  check(b.over_limit===(cap===null?null:units(g.combined_amount??0)+units(g.combined_held??0)>units(cap)));
  unique(items.map(t=>t.run_id));
  unique(items.map(t=>t.settlement_id));
  unique(g.items.map(t=>t.settlement_id));
  for(const t of items) {
    // The platform releases a Run hold only when no Attempt existed.
    // Failed attempts and undispatched retries can still incur VM charges.
    if(t.billing==='released'&&t.attempts.length) throw new TrialBillingConflict(t.ordinal,'run_release');
    reconcileCharge(t,spend?.per_run_hold);
  }
  for(const fee of g.items) {
    if(fee.billing==='released'&&(fee.input_tokens!==null||fee.output_tokens!==null))
      throw new TrialBillingConflict(fee.ordinal,'grade_release');
    check((fee.input_tokens===null)===(fee.output_tokens===null));
    reconcileCharge(fee,spend?.per_verification_hold);
    if(fee.billing!=='reserved'&&fee.billing!=='released') check(fee.verification_id);
  }
}

// Compare the selected trial against its report even for later ledger pages.
export function reconcileTrial(manifest,row,status,bill,fees) {
  const ids=executionAttempts(row,status);
  check(bill.ordinal===row.ordinal&&status.ordinal===row.ordinal&&bill.run_id===status.run_id&&
    (bill.billing==='no_run')===(status.run_id===null)&&
    isDeepStrictEqual(ids,bill.attempts.map(a=>a.attempt_id))&&validAttemptUsage(bill.attempts));
  // The retry receipt and the ledger use the same released allocation.
  // The total alone cannot detect moving time to the replacement Attempt.
  if(status.retry) check(bill.attempts[0].environment_ms===status.retry.first_environment_ms);
  const task=manifest.tasks[row.task-1];
  const seen=new Set();
  for(const fee of fees) {
    check(fee.ordinal===row.ordinal&&status.run_id&&!seen.has(fee.judge));
    const grade=fee.judge&&task.verifier!=='judge'?status.judge:status.verification;
    check((!fee.judge||task.judge||task.verifier==='judge')&&(fee.judge||task.verifier!=='judge')&&
      (grade?.id??null)===fee.verification_id&&(fee.verification_id||fee.billing!=='settled'));
    // A bound grading hold can only be released on a verified stop
    // without dispatch, which cannot yield a pass or a task failure.
    if(fee.billing==='released'&&grade&&grade.state!=='verifier_error')
      throw new TrialBillingConflict(row.ordinal,'grade_release');
    seen.add(fee.judge);
  }
  const priced=status.run_id&&manifest.budget.spend?.per_verification_hold!=null;
  if(status.verification||priced) check(seen.has(task.verifier==='judge'));
  if(status.judge||(priced&&task.judge)) check(seen.has(true));
}

// Keep the ledger's decimal precision and distinguish an explicit zero from
// no invoices. Retry costs are a subset of execution, never an extra charge.
function subtotal(values) {
  const known=values.filter(v=>v!==null);
  if(!known.length) return null;
  const digits=known.reduce((n,v)=>n+units(v),0n).toString().padStart(25,'0');
  return (digits.slice(0,-24)+'.'+digits.slice(-24)).replace(/\.?0+$/,'');
}
function candidateCosts({runs,grades}) {
  const bills=[...runs,...grades];
  const attempts=runs.flatMap(t=>t.attempts);
  const count=state=>bills.filter(t=>t.billing===state).length;
  return {
    admitted:runs.length,settled:count('settled'),pending:count('reserved')+count('awaiting_bill'),
    unpriced:count('unpriced'),released:count('released'),
    model:subtotal(attempts.map(a=>a.model)),environment:subtotal(attempts.map(a=>a.environment)),
    retry:subtotal(attempts.filter(a=>a.retry).flatMap(a=>[a.model,a.environment])),
    grading:subtotal(grades.map(t=>t.amount)),amount:subtotal(bills.map(t=>t.amount)),held:subtotal(bills.map(t=>t.held)),
  };
}

export function reconcileLedger({manifest:m,manifest_sha256,report:r}) {
  const n=r.items.length,pages=r.ledger;
  check(['finished','cancelled'].includes(r.state)&&pages?.length===Math.ceil(n/30));
  const {billing:b,usage:u,grading:g,estimates}=r.totals;
  const runs=[],grades=[];
  for(const [i,page] of pages.entries()) {
    reconcileUsagePage(m,page);
    const {experiment_id,sha256,as_of,planned,items,grading:{items:fees,...grading},...rest}=page;
    check(experiment_id===m.draft.experiment_id&&sha256===manifest_sha256&&planned===n&&
      items.length===Math.min(30,n-i*30)&&isDeepStrictEqual({...rest,grading},r.totals));
    check(fees.every(f=>f.ordinal>i*30&&f.ordinal<=i*30+items.length));
    for(const t of items) {
      const index=runs.length;
      reconcileTrial(m,r.items[index],r.execution[index],t,fees.filter(f=>f.ordinal===t.ordinal));
      runs.push(t);
    }
    grades.push(...fees);
  }
  const attempts=runs.flatMap(t=>t.attempts);
  unique(runs.map(t=>t.run_id));
  unique(attempts.map(a=>a.attempt_id));
  unique(grades.map(t=>t.verification_id));
  // Run and verification statements use independent primary keys.
  unique(runs.map(t=>t.settlement_id));
  unique(grades.map(t=>t.settlement_id));
  charges(b,runs,attempts);
  charges(g,grades,grades);
  total(b.pending_hold,runs.filter(t=>t.billing==='awaiting_bill').map(t=>t.held));
  total(g.combined_held,[b.held,g.held]);
  total(g.combined_amount,[b.amount,g.amount]);
  check(u.attempts===attempts.length&&u.retries===attempts.filter(t=>t.retry).length);
  for(const [key,count] of Object.entries({input_tokens:'inputs_known',output_tokens:'outputs_known',
      total_tokens:'tokens_known',environment_ms:'duration_known'})) {
    const values=attempts.map(a=>a[key]);
    check(u[count]===values.filter(v=>v!==null).length);
    total(u[key],values);
  }
  const prices=attempts.map(a=>a.estimate).filter(Boolean);
  unique(estimates.map(e=>e.currency));
  check(new Set(prices.map(e=>e.currency)).size===estimates.length);
  for(const e of estimates) {
    const entries=prices.filter(p=>p.currency===e.currency);
    check(entries.length);
    for(const key of ['model','environment']) {
      check(e[key+'s']===entries.filter(p=>p[key]!==null).length);
      total(e[key],entries.map(p=>p[key]));
    }
  }
  reconcilePlanBudget(m);
  const buckets=m.candidates.map(()=>({runs:[],grades:[]}));
  const candidate=t=>buckets[m.trials[t.ordinal-1].candidate-1];
  for(const run of runs) if(run.run_id) candidate(run).runs.push(run);
  for(const grade of grades) candidate(grade).grades.push(grade);
  return buckets.map(candidateCosts);
}
