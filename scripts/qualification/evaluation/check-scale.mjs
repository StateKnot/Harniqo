import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {inspectGradeFiles} from '../../../packages/client/experiment-reader.mjs';
import {TrialBillingConflict} from '../../../packages/client/experiment-ledger.mjs';
import {inspect,read} from '../../contracts/read-exchange.mjs';

const points=['agent_execution','runner_pre_dispatch','runner_after_start','verifier_execution','run_cancel'];
class EvidenceError extends Error {}
function requireEvidence(ok,reason) {
  if(!ok) throw new EvidenceError(reason);
}

export async function checkScale(directory,reviewed) {
  const names=await readdir(directory);
  const faults=names.filter(n=>/^reliability-[a-zA-Z0-9_-]+\.json$/.test(n)).sort();
  const identities=new Set(),observed=new Set();
  const archives=new Set(names.filter(n=>/^harniqo-verification-.*\.json$/i.test(n)));
  function claim(kind,id) {
    if(!id) return;
    const key=kind+id;
    requireEvidence(!identities.has(key),'duplicate '+kind);
    identities.add(key);
  }
  let baseline;
  async function verify(name,kind) {
    let doc,summary,stage='report, matrix or ledger';
    const grade_files={matched:0,recorded:0};
    try {
      doc=await read(join(directory,name));
      summary=inspect(doc);
      stage='scoring files';
      const selected=new Map();
      for(const row of doc.report.execution) {
        for(const grade of [row.verification,row.judge]) {
          if(!grade) continue;
          grade_files.recorded++;
          const file='harniqo-verification-'+grade.id+'.json';
          if(archives.delete(file)) selected.set(grade.id,join(directory,file));
        }
      }
      grade_files.matched=await inspectGradeFiles(doc,selected);
    } catch(error) {
      if(error instanceof TrialBillingConflict)
        throw new EvidenceError(kind+' trial #'+error.ordinal+' '+error.reason);
      throw new EvidenceError(kind+' '+stage);
    }
    const {manifest:m,report:r,manifest_sha256:sha}=doc;
    const {experiment_id:id,rerun_of:parent,...settings}=m.draft;
    const fault=kind==='reliability';
    requireEvidence(summary.purpose===(fault?'reliability':'baseline')&&r.ledger&&
      !r.items.some(t=>['pending','grading','unknown','missing'].includes(t.final)),'purpose, final status or ledger');
    claim('experiment',id);
    claim('manifest',sha);
    const {grading:g,billing:b,usage:u,currency,admitted}=r.totals;
    const spend=m.budget.spend;
    requireEvidence(spend?.per_verification_hold!=null&&currency&&
      ![b,g].some(v=>v.unpriced||v.reserved||v.awaiting_bill),'unresolved charges');
    const charges=t=>1+Number(!!t.judge&&t.verifier!=='judge');
    const count=trials=>trials.reduce((sum,t)=>sum+charges(m.tasks[t.task-1]),0);
    requireEvidence(spend.verification_count===count(m.trials.filter(t=>!t.issues.length))&&
      g.settled+g.released===count(r.items.filter(t=>r.execution[t.ordinal-1].run_id)),'grading holds');
    for(const row of r.items) claim('trial',row.trial_id);
    for(const page of r.ledger) {
      for(const t of page.items) {
        claim('run',t.run_id);
        claim('execution settlement',t.settlement_id);
        for(const a of t.attempts) claim('attempt',a.attempt_id);
      }
      for(const v of page.grading.items) {
        claim('verification',v.verification_id);
        claim('grading settlement',v.settlement_id);
      }
    }
    const samples=new Set();
    if(fault) {
      requireEvidence(r.reliability?.length,'unmarked reliability report');
      for(const s of r.reliability) {
        requireEvidence(s.observation==='observed','unconfirmed '+s.point);
        observed.add(s.point);
        samples.add(s.ordinal);
      }
    } else {
      requireEvidence(m.tasks.length===20&&m.candidates.length===3&&settings.repetitions===3&&m.trials.length===180&&
        new Set(settings.session_ids).size===3&&m.candidates.every(c=>c.pin?.stage==='stable')&&
        !settings.injections&&!r.reliability&&r.state==='finished','baseline matrix');
      const frozen={...m,draft:settings};
      if(kind==='baseline') {
        requireEvidence(!parent,'expected original baseline');
        if(reviewed) requireEvidence(sha===reviewed.receipt.manifest_sha256 &&
          isDeepStrictEqual(m,reviewed.manifest),'reviewed baseline mismatch');
        baseline={frozen,id,sha};
      } else requireEvidence(parent?.experiment_id===baseline.id&&parent.sha256===baseline.sha&&
          isDeepStrictEqual(frozen,baseline.frozen),'rerun lineage or frozen conditions');
      for(const index of [1,2,3]) {
        const sample=r.items.find(t=>t.candidate===index&&r.execution[t.ordinal-1].run_id&&!t.pruned);
        requireEvidence(sample,'missing candidate trace');
        samples.add(sample.ordinal);
      }
    }
    for(const ordinal of samples) {
      let trace;
      try {
        trace=await read(join(directory,`harniqo-trace-${id}-${ordinal}.json`));
        requireEvidence(trace.ordinal===ordinal&&trace.pruned_through===0&&trace.events?.length,'incomplete trace');
        inspect(doc,trace);
      } catch {throw new EvidenceError(kind+' trace #'+ordinal);}
      const seq=r.reliability?.find(s=>s.ordinal===ordinal)?.reconciliation_seq;
      if(seq) requireEvidence(trace.events.some(e=>e.type==='run.status_changed'&&e.seq<seq&&e.state==='running'),
        'no start before reconciliation');
    }
    const outcomes={};
    for(const t of r.items) outcomes[t.final]=(outcomes[t.final]??0)+1;
    return {...summary,outcomes,admitted,initial_attempts:u.attempts-u.retries,retries:u.retries,
      traces:[...samples],grade_files,currency,planned_hold:spend.planned_hold,execution:b,grading:g};
  }
  const original=await verify('baseline.json','baseline');
  const rerun=await verify('rerun.json','rerun');
  const reliability=[];
  for(const name of faults) reliability.push(await verify(name,'reliability'));
  requireEvidence(!archives.size,'unmatched scoring file');
  requireEvidence(points.every(p=>observed.has(p)),'missing reliability coverage');
  return {structured_checks_only:true,...(reviewed&&{reviewed:reviewed.receipt}),baseline:original,rerun,reliability};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) try {
  const [mode,directory,digest,...extra]=process.argv.slice(2);
  let reviewed;
  if(directory) {
    if(!['preflight','verify'].includes(mode)||!digest||extra.length) throw Error();
    const {preflight}=await import('./preflight.mjs');
    try { reviewed=await preflight(directory,digest); }
    catch(error) { throw new EvidenceError(error.message); }
  } else if(!mode) throw Error();
  const result=reviewed && mode==='preflight'?reviewed.receipt:await checkScale(directory??mode,reviewed);
  console.log(JSON.stringify(result,null,2));
} catch (error) {
  if(error instanceof EvidenceError) console.error(error.message);
  console.error('Cannot reconcile scale evidence. Check reports, ledgers, traces and fault coverage per evaluation/README.md.');
  process.exitCode=1;
}
