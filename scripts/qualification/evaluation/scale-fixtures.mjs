// Synthetic contract data for the scale checker and the installed desktop reader.
import assert from 'node:assert/strict';
import {randomUUID as uuid} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {experimentSummary,observeFaults,validExperimentExchange} from '../../../packages/client/runtime.ts';
import {inspect,read} from '../../contracts/read-exchange.mjs';

const cases=(await read(new URL('../../../packages/contracts/fixtures/cases.json',import.meta.url))).cases;
const example=id=>structuredClone(cases.find(v=>v.id===id).instance);

export function matrix(kind,{tasks=20,candidates=3,repetitions=3}={}) {
  const fault=kind==='reliability';
  const doc=example('redacted-experiment-audit');
  const {manifest:m}=doc;
  if(fault) {tasks=5;candidates=1;repetitions=1;}
  const n=tasks*candidates*repetitions;
  m.tasks=Array.from({length:tasks},(_,i)=>({...m.tasks[0],position:i+1}));
  m.candidates=Array.from({length:candidates},()=>({...m.candidates[0],deployment_id:uuid(),
    pin:{...m.candidates[0].pin,stage:'stable'}}));
  Object.assign(m.draft,{purpose:kind,max_runs:n,repetitions,session_ids:m.candidates.map(()=>uuid()),retry_undispatched:true});
  m.eligible=n;
  m.budget.spend={revision_id:uuid(),currency:'USD',planned_hold:String(n*2),per_run_hold:'1',per_verification_hold:'1',verification_count:n};
  if(fault) m.draft.injections={agent_execution:[1],runner_pre_dispatch:[2],runner_after_start:[3],verifier_execution:[4],run_cancel:[5]};
  return m;
}

export async function generate(dir,name,manifest,parent) {
  const doc=example('redacted-experiment-audit');
  const {report:r}=doc;
  const m=doc.manifest=structuredClone(manifest);
  const id=m.draft.experiment_id=uuid();
  if(parent) m.draft.rerun_of={experiment_id:parent.manifest.draft.experiment_id,sha256:parent.manifest_sha256};
  const sha=doc.manifest_sha256=uuid().replaceAll('-','').repeat(2);
  const n=m.eligible,fault=!!m.draft.injections;
  const {repetitions}=m.draft,width=m.candidates.length*repetitions;
  const [page]=r.ledger,[row]=r.items,[execution]=r.execution;
  r.items=[];r.execution=[];m.trials=[];r.ledger=[];
  const {billing:b,grading:g,usage:u}=r.totals;
  r.totals.admitted=n;
  const settled=fault?3:n;
  Object.assign(b,{settled:n,corrected:n,amount:String(n*2/100),environment:String(n*2/100)});
  Object.assign(g,{settled,corrected:settled,released:n-settled,amount:String(settled*3/100),
    environment:String(settled*3/100),combined_amount:String((settled*3+n*2)/100)});
  Object.assign(u,{attempts:n+Number(fault),retries:Number(fault),environment_ms:String(23*n+Number(fault)),duration_known:n+Number(fault)});
  for(let i=0;i<n;i++) {
    const ordinal=i+1,run_id=uuid(),attempt_id=uuid(),trial_id=uuid();
    const pos={ordinal,task:1+Math.floor(i/width),candidate:1+Math.floor(i%width/repetitions),repetition:1+i%repetitions};
    m.trials.push({...pos,issues:[]});
    if(i%30===0) r.ledger.push({...r.totals,grading:{...g,items:[]},planned:n,experiment_id:id,sha256:sha,as_of:r.as_of,items:[]});
    const p=r.ledger.at(-1);
    const final=fault?['execution_error','passed','passed','verifier_error','cancelled'][i]:'passed';
    const state=final==='execution_error'?'failed':final==='cancelled'?'cancelled':'succeeded';
    const verification=state==='succeeded'?{id:uuid(),state:final}:null;
    const retry=fault&&ordinal===2?{first_attempt_id:uuid(),attempt_id,reason:'not_dispatched',first_environment_ms:1}:null;
    const first_attempt_id=retry?.first_attempt_id??attempt_id;
    r.execution.push({...execution,ordinal,run_id,attempt_id,state,verification,retry});
    r.items.push({...row,...pos,trial_id,first_attempt_id,archived:!!verification,delivery:final==='passed'?'verified':'not_passed',
      first:retry?'infrastructure_error':final,final});
    const attempts=[{...page.items[0].attempts[0],attempt_id,retry:!!retry}];
    if(retry) attempts.unshift({...attempts[0],attempt_id:first_attempt_id,environment_ms:1,retry:false,environment:'0'});
    p.items.push({...page.items[0],ordinal,run_id,settlement_id:uuid(),attempts});
    p.grading.items.push({...page.grading.items[0],ordinal,...(verification?{settlement_id:uuid(),verification_id:verification.id}:
      {billing:'released',verification_id:null,settlement_id:null,model:null,environment:null,previous_amount:null,amount:null})});
    if(fault||[1,4,7].includes(ordinal)) {
      const trace=example('retained-trial-events');
      Object.assign(trace,{ordinal,manifest_sha256:sha,experiment_id:id,run_id,trial_id,first_attempt_id,attempt_id,state,pruned_through:0});
      trace.events=['running',...(fault&&ordinal===3?['reconciling']:[]),state].map((s,j)=>({...trace.events[0],seq:j+1,
        type:'run.status_changed',attempt_id:null,state:s,characters:null}));
      trace.last_seq=trace.events.length;
      await writeFile(join(dir,`harniqo-trace-${id}-${ordinal}.json`),JSON.stringify(trace));
    }
  }
  const progress={items:r.execution};
  r.summary=experimentSummary(r.items,progress);
  if(fault) r.reliability=observeFaults(m.draft.injections,r.items,progress,{3:2,5:1});
  assert.ok(validExperimentExchange(doc),JSON.stringify(validExperimentExchange.errors));
  inspect(doc);
  await writeFile(join(dir,name),JSON.stringify(doc));
  return doc;
}

export const receipt=(doc,i)=>{
  const row=doc.report.items[i],run=doc.report.execution[i],task=doc.manifest.tasks[row.task-1];
  const file=example('verification-archive-judge');
  delete file.judge;
  return {...file,ordinal:row.ordinal,candidate:row.candidate,repetition:row.repetition,task:row.task,
    trial_id:row.trial_id,run_id:run.run_id,agent_attempt_id:run.attempt_id,manifest_sha256:doc.manifest_sha256,
    experiment_id:doc.manifest.draft.experiment_id,input_sha256:task.input_sha256,verifier:task.verifier,
    verifier_revision_id:task.version_id,rule_sha256:task.verifier_sha256,program_sha256:task.version_sha256,
    verification:{...run.verification,reason:run.verification.state==='passed'?'matched':'VERIFIER_UNAVAILABLE'},
    score:run.verification.state==='passed'?1:null};
};
