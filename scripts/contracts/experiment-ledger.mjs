import {isDeepStrictEqual} from 'node:util';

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
function total(expected,values) {
  const known=values.filter(v=>v!==null);
  check(known.length?expected!==null&&units(expected)===known.reduce((n,v)=>n+units(v),0n):expected===null);
}
function charges(summary,rows,parts) {
  for(const state of ['reserved','awaiting_bill','released','settled','unpriced'])
    check(summary[state]===rows.filter(t=>t.billing===state).length);
  check(summary.corrected===rows.filter(t=>t.previous_amount!==null).length);
  for(const t of rows) {
    check((t.billing==='settled')===(t.amount!==null)&&(t.amount!==null)===(t.settlement_id!==null)&&
      (t.previous_amount===null||t.amount!==null)&&(['reserved','awaiting_bill'].includes(t.billing)===(t.held!==null)));
    const components=t.attempts??[t];
    total(t.amount,components.flatMap(a=>[a.model,a.environment]));
    check(components.every(a=>t.amount===null?a.model===null&&a.environment===null:!a.estimate));
  }
  for(const key of ['amount','held']) total(summary[key],rows.map(t=>t[key]));
  for(const key of ['model','environment']) total(summary[key],parts.map(t=>t[key]));
}
function unique(values) {
  const ids=values.filter(v=>v!==null);
  check(ids.length===new Set(ids).size);
}

export function reconcileLedger({manifest:m,manifest_sha256,report:r}) {
  const n=r.items.length,pages=r.ledger;
  check(['finished','cancelled'].includes(r.state)&&pages?.length===Math.ceil(n/30));
  const {billing:b,usage:u,grading:g,estimates,currency}=r.totals;
  const runs=[],grades=[],seen=new Set();
  for(const [i,page] of pages.entries()) {
    const {experiment_id,sha256,as_of,planned,items,grading:{items:fees,...grading},...rest}=page;
    check(experiment_id===m.draft.experiment_id&&sha256===manifest_sha256&&planned===n&&
      items.length===Math.min(30,n-i*30)&&isDeepStrictEqual({...rest,grading},r.totals));
    for(const t of items) {
      const row=r.items[runs.length],v=r.execution[runs.length];
      const ids=[row.first_attempt_id,v.retry?.attempt_id].filter(Boolean);
      check(t.ordinal===row.ordinal&&t.run_id===v.run_id&&(t.billing==='no_run')===(v.run_id===null)&&
        (v.run_id||!ids.length)&&(!v.attempt_id||ids.at(-1)===v.attempt_id)&&
        isDeepStrictEqual(ids,t.attempts.map(a=>a.attempt_id))&&t.attempts.every((a,j)=>a.retry===(j>0)));
      runs.push(t);
    }
    for(const fee of fees) {
      const v=r.execution[fee.ordinal-1],key=fee.ordinal+'-'+fee.judge;
      check(fee.ordinal>i*30&&fee.ordinal<=runs.length&&v?.run_id&&!seen.has(key));
      const task=m.tasks[r.items[fee.ordinal-1].task-1];
      const verification=fee.judge&&task.verifier!=='judge'?v.judge:v.verification;
      check((!fee.judge||task.judge||task.verifier==='judge')&&(fee.judge||task.verifier!=='judge')&&
        (verification?.id??null)===fee.verification_id&&(fee.verification_id||fee.billing!=='settled'));
      seen.add(key);
      grades.push(fee);
    }
  }
  for(const v of r.execution) {
    const task=m.tasks[r.items[v.ordinal-1].task-1];
    const priced=v.run_id&&m.budget.spend?.per_verification_hold!=null;
    if(v.verification||priced) check(seen.has(v.ordinal+'-'+(task.verifier==='judge')));
    if(v.judge||(priced&&task.judge)) check(seen.has(v.ordinal+'-true'));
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
  const cap=m.draft.max_spend;
  check(b.over_limit===(cap===null?null:units(g.combined_amount??0)+units(g.combined_held??0)>units(cap)));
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
  const spend=m.budget.spend;
  if(spend?.per_verification_hold!=null) {
    check(currency===spend.currency&&units(spend.planned_hold)===BigInt(m.eligible)*units(spend.per_run_hold)+
      BigInt(spend.verification_count)*units(spend.per_verification_hold));
    for(const t of runs) if(t.held!==null) check(units(t.held)===units(spend.per_run_hold));
    for(const t of grades) if(t.held!==null) check(units(t.held)===units(spend.per_verification_hold));
  }
}
