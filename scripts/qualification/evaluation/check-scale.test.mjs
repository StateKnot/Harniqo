import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID as uuid} from 'node:crypto';
import {experimentSummary,observeFaults,validExperimentExchange,verificationDocument} from '../../../packages/client/runtime.ts';
import {readLocalReport} from '../../../packages/client/experiment-reader.mjs';
import {reconcileLedger,reconcilePlanBudget,reconcileTrial,reconcileUsagePage} from '../../../packages/client/experiment-ledger.mjs';
import {inspect,read} from '../../contracts/read-exchange.mjs';
import {checkScale} from './check-scale.mjs';

const cases=(await read(new URL('../../../packages/contracts/fixtures/cases.json',import.meta.url))).cases;
const example=id=>structuredClone(cases.find(v=>v.id===id).instance);

test('cost correction, charge identity, unknown coverage and decimal sum cannot be changed independently',()=>{
  const doc=example('redacted-experiment-audit');
  inspect(doc);
  for(const change of [
    p=>p.items[0].previous_amount=null,
    p=>p.items[0].attempts[0].environment='0.021',
    p=>p.items[0].attempts[0].input_tokens=0,
    p=>p.items[0].attempts=[],
    p=>p.grading.items[0].verification_id=uuid(),
    p=>p.experiment_id=uuid(),
  ]) {
    const altered=structuredClone(doc);
    change(altered.report.ledger[0]);
    assert.throws(()=>inspect(altered));
  }
});

test('live charges use frozen holds and include pending grading in the spending limit',()=>{
  const {manifest,report}=example('redacted-experiment-audit');
  const page=report.ledger[0],grade=page.grading.items[0];
  manifest.budget.spend={currency:'USD',per_run_hold:'3',per_verification_hold:'0.25'};
  manifest.draft.max_spend='0.27';
  Object.assign(grade,{billing:'awaiting_bill',held:'0.25',amount:null,previous_amount:null,
    settlement_id:null,model:null,environment:null});
  Object.assign(page.grading,{settled:0,corrected:0,awaiting_bill:1,held:'0.25',combined_held:'0.25',
    model:null,environment:null,amount:null,combined_amount:'0.02'});
  page.billing.over_limit=false;
  const check=()=>reconcileUsagePage(manifest,page);
  check();
  manifest.draft.max_spend='0.269999999999';
  assert.throws(check);
  page.billing.over_limit=true;
  check();
  grade.held=page.grading.held=page.grading.combined_held='0.26';
  assert.throws(check);
});

test('a supplemental Judge bill cannot replace the primary grade, even at the same price',()=>{
  const {manifest,report}=example('redacted-experiment-audit');
  const status=report.execution[0],page=report.ledger[0];
  const primary=page.grading.items[0];
  const judge={...primary,judge:true,verification_id:uuid(),settlement_id:uuid()};
  const unused={...judge,billing:'released',amount:null,previous_amount:null,settlement_id:null,model:null,environment:null};
  const verify=fees=>reconcileTrial(manifest,report.items[0],status,page.items[0],fees);
  manifest.tasks[0].judge={profile_id:uuid()};
  status.judge={id:judge.verification_id,state:'failed'};
  verify([primary,judge]);
  assert.throws(()=>verify([primary,unused]),e=>e.ordinal===1&&e.reason==='grade_release');
  status.judge.state='verifier_error';
  verify([primary,unused]);
  status.judge.state='failed';
  assert.throws(()=>verify([primary]));
  assert.throws(()=>verify([{...primary,verification_id:judge.verification_id},
    {...judge,verification_id:primary.verification_id}]));
  manifest.tasks[0].verifier='judge';
  status.verification=status.judge;
  status.judge=null;
  verify([judge]);
  assert.throws(()=>verify([primary,judge]));
});

test('reserve one primary grade per eligible run, plus only supplementary judges',()=>{
  const plan={
    draft:{max_runs:2,max_spend:'0.000000000007'},eligible:2,
    tasks:[{verifier:'judge',judge:{}},{verifier:'exact_text',judge:{}}],
    trials:[{task:1,issues:[]},{task:2,issues:[]},{task:2,issues:['files']}],
    budget:{spend:{per_run_hold:'0.000000000002',per_verification_hold:'0.000000000001',
      verification_count:3,planned_hold:'0.000000000007'}}
  };
  reconcilePlanBudget(plan);
  plan.draft.max_spend='0.000000000006';
  assert.throws(()=>reconcilePlanBudget(plan));
  plan.blockers=['spend'];
  reconcilePlanBudget(plan);
  Object.assign(plan.budget.spend,{verification_count:4,planned_hold:'0.000000000008'});
  assert.throws(()=>reconcilePlanBudget(plan));
});

test('archives carry the checks, failure reason and artifact of their own verifier',()=>{
  const archive=example('verification-archive-judge');
  const valid=()=>verificationDocument(JSON.stringify(archive))!==null;
  assert.ok(valid());
  delete archive.judge;
  archive.verifier='exact_text';
  assert.equal(valid(),false,'no rubric in an exact text failure');
  const {id}=archive.verification;
  archive.verification={id,state:'passed',reason:'matched'};
  archive.score=1;
  assert.ok(valid());
  archive.verifier='code';
  assert.equal(valid(),false);
  archive.verification.verdicts=['passed'];
  assert.equal(valid(),false,'no file');
  archive.artifact_sha256='f'.repeat(64);
  assert.ok(valid());
  archive.verifier='file';
  assert.equal(valid(),false,'code verdicts in a document');
  archive.verification={id,state:'failed',reason:'artifact_missing'};
  archive.score=0;
  assert.equal(valid(),false,'claiming missing despite artifact');
  archive.artifact_sha256=null;
  assert.ok(valid());
  archive.verifier='browser';
  assert.equal(valid(),false);
  archive.verification={id,state:'failed',reason:'state_mismatch',checks:[true,false]};
  assert.ok(valid());
  archive.verification={id,state:'verifier_error',reason:'JUDGE_INVALID_REPLY'};
  archive.score=null;
  assert.equal(valid(),false);
  archive.verification.reason='VERIFIER_UNAVAILABLE';
  assert.ok(valid());
});

test('even without a ledger, grading follows the frozen policy and the primary outcome',()=>{
  const report=example('redacted-experiment');
  const task=report.manifest.tasks[0],run=report.report.execution[0],row=report.report.items[0];
  const policy={profile_id:uuid(),criteria:2,model_sha256:'d'.repeat(64),version_id:uuid(),
    version_sha256:'b'.repeat(64),verifier_sha256:'c'.repeat(64)};
  function check(valid,label) {
    const r=report.report;
    r.summary=experimentSummary(r.items,{items:r.execution});
    assert.ok(validExperimentExchange(report),label+' must be well-formed');
    if(!valid) assert.throws(()=>inspect(report),label);
    else assert.deepEqual(inspect(report).final,r.summary.final,label);
  }
  check(true,'original');
  run.judge={id:uuid(),state:'failed'};
  check(false,'unplanned conflict');
  task.judge=policy;
  check(true,'planned conflict');
  run.judge=null;
  check(false,'missing supplement even without human review');
  run.judge={id:uuid(),state:'passed'};
  Object.assign(row,{first:'task_failed',final:'task_failed',delivery:'not_passed'});
  run.verification.state='failed';
  check(true,'supplement cannot reverse primary failure');
  assert.equal(report.report.summary.conflicts,1);
  assert.equal(report.report.summary.final.passed,0);
  run.verification.state='verifier_error';
  row.first=row.final='verifier_error';
  check(true,'primary error is excluded');
  assert.equal(report.report.summary.final.valid,0);
  assert.equal(report.report.summary.final.planned,1);
  run.verification.state='running';
  row.first=row.final='grading';
  check(false,'running grade cannot have an archive');
  row.archived=false;
  check(true,'primary still running');
  task.verifier='judge';
  check(false,'primary judge cannot have another judge');
  run.judge=null;
  check(false,'primary judge must use the planned rule and version');
  Object.assign(task,{version_id:policy.version_id,version_sha256:policy.version_sha256,verifier_sha256:policy.verifier_sha256});
  check(true,'primary judge');
  task.judge=null;
  check(false,'missing judge policy');
});

test('an automatic pass requires a version and the right kind of artifact',()=>{
  for(const verifier of ['code','artifact_sha256','file','exact_text','browser','human']) {
    const doc=example('redacted-experiment');
    const task=doc.manifest.tasks[0],row=doc.report.items[0];
    task.verifier=verifier;
    const needsFile=['code','artifact_sha256','file'].includes(verifier);
    if(verifier==='human'||needsFile) assert.throws(()=>inspect(doc),verifier);
    else inspect(doc);
    row.artifact_id=uuid();
    if(needsFile) inspect(doc);
    else assert.throws(()=>inspect(doc),verifier);
  }
  const doc=example('redacted-experiment');
  Object.assign(doc.manifest.tasks[0],{version_id:null,version_sha256:null});
  assert.ok(validExperimentExchange(doc));
  assert.throws(()=>inspect(doc));
});

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

test('selected grade files bind to the correct execution and frozen rule, independently of selection order',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harniqo-evidence-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  async function put(name,value) {
    const path=join(dir,name+'.json');
    await writeFile(path,JSON.stringify(value,null,2)+'\n');
    return path;
  }
  const doc=example('redacted-experiment-audit'),{manifest:m,report:r}=doc;
  const task=m.tasks[0],run=r.execution[0],row=r.items[0];
  const base=example('verification-archive-judge');
  const primary={...base,experiment_id:m.draft.experiment_id,manifest_sha256:doc.manifest_sha256,
    trial_id:row.trial_id,run_id:run.run_id,agent_attempt_id:run.attempt_id,input_sha256:task.input_sha256,
    verifier:task.verifier,verifier_revision_id:task.version_id,rule_sha256:task.verifier_sha256,
    program_sha256:task.version_sha256,verification:{...run.verification,reason:'matched'},score:1};
  delete primary.judge;
  const audit=await put('audit',doc),trace=await put('trace',example('retained-trial-events'));
  const proof=await put('proof',primary);
  assert.ok(verificationDocument(JSON.stringify(primary)));
  const local=await readLocalReport([proof,audit,trace]);
  const evidence=local.rows[0].evidence;
  assert.equal(evidence.sha256,hash(JSON.stringify(primary,null,2)+'\n'));
  assert.equal(evidence.score,1);
  assert.deepEqual(evidence.verification,primary.verification);
  assert.equal(local.rows[0].trace.events.length,1);
  assert.deepEqual(local.accounting,(await readLocalReport(audit)).accounting);
  assert.doesNotMatch(JSON.stringify(evidence),/agent_attempt_id|project_id|organization_id|trial_id|run_id|document/);
  await assert.rejects(readLocalReport([proof,proof,audit]));
  await assert.rejects(readLocalReport([proof]));
  for(const field of ['experiment_id','trial_id','run_id','agent_attempt_id',
    'verifier_revision_id','manifest_sha256','program_sha256','rule_sha256','input_sha256','ordinal','task','candidate','repetition']) {
    const value=field.endsWith('_id')?uuid():field.endsWith('_sha256')?hash(field):2;
    await assert.rejects(readLocalReport([audit,await put('wrong',{...primary,[field]:value})]),field);
  }
  for(const change of [{score:0},{verification:{...primary.verification,id:uuid()}},{verifier:'browser'},
    {score:0,verification:{...run.verification,state:'failed',reason:'text_mismatch'}},{hidden:'no'}])
    await assert.rejects(readLocalReport([await put('wrong',{...primary,...change}),audit]));

  delete r.ledger;
  task.judge={profile_id:base.judge.profile_id,criteria:2,model_sha256:hash(base.judge.model),
    version_id:uuid(),version_sha256:hash('judge'),verifier_sha256:hash('rubric')};
  const judge={...primary,verifier:'judge',judge:base.judge,verification:base.verification,score:0,
    verifier_revision_id:task.judge.version_id,program_sha256:task.judge.version_sha256,rule_sha256:task.judge.verifier_sha256};
  run.judge={id:judge.verification.id,state:'failed'};
  r.summary=experimentSummary(r.items,{items:r.execution});
  const report=await put('report',doc),second=await put('judge',judge);
  const both=await readLocalReport([second,proof,report]);
  assert.equal(both.summary.conflicts,1);
  assert.equal(both.rows[0].final,'passed');
  assert.deepEqual(both.rows[0].judgeEvidence.verification.checks,[true,false]);
  assert.equal(both.rows[0].judgeEvidence.model_sha256,task.judge.model_sha256);
  assert.doesNotMatch(JSON.stringify(both),/synthetic|profile_id/);
  assert.equal((await readLocalReport([report,second])).rows[0].evidence,undefined);
  for(const change of [{organization_id:uuid()},{project_id:uuid()},{output_sha256:hash('another reply')},
    {judge:{...judge.judge,profile_id:uuid()}},{judge:{...judge.judge,model:'other'}},
    {program_sha256:task.version_sha256},{verification:{...judge.verification,id:run.verification.id}}])
    await assert.rejects(readLocalReport([proof,report,await put('wrong',{...judge,...change})]));

  // A Judge can also be the only primary verifier.
  task.verifier='judge';
  Object.assign(task,{version_id:task.judge.version_id,version_sha256:task.judge.version_sha256,
    verifier_sha256:task.judge.verifier_sha256});
  run.verification=run.judge;
  run.judge=null;
  Object.assign(row,{first:'task_failed',final:'task_failed',delivery:'not_passed'});
  r.summary=experimentSummary(r.items,{items:r.execution});
  const judged=await readLocalReport([second,await put('report',doc)]);
  assert.equal(judged.rows[0].evidence.score,0);
  assert.equal(judged.rows[0].judgeEvidence,undefined);

  // The evidence and itemized bill originate from the same score result.
  r.ledger=example('redacted-experiment-audit').report.ledger;
  const fee=r.ledger[0].grading.items[0];
  Object.assign(fee,{judge:true,verification_id:run.verification.id,input_tokens:21,output_tokens:0});
  const billed=await put('billed',doc);
  await assert.rejects(readLocalReport([billed,second]),e=>e.reason==='judge_usage');
  judge.judge.usage={prompt_tokens:21,completion_tokens:0};
  await readLocalReport([billed,await put('record',judge)]);
  judge.judge.usage.prompt_tokens=22;
  await assert.rejects(readLocalReport([billed,await put('record',judge)]),e=>e.reason==='judge_usage');
  judge.judge.usage=null;
  fee.input_tokens=fee.output_tokens=null;
  run.verification.state='verifier_error';
  judge.verification={...run.verification,reason:'VERIFIER_UNAVAILABLE'};
  judge.score=null;
  row.first=row.final='verifier_error';
  r.summary=experimentSummary(r.items,{items:r.execution});
  const failed=await put('failed',doc);
  await readLocalReport([failed,await put('record',judge)]);
  judge.stop.method='libvirt_absent_without_dispatch';
  const stopped=await put('record',judge);
  await assert.rejects(readLocalReport([failed,stopped]),e=>e.reason==='grade_stop');
  Object.assign(fee,{billing:'released',settlement_id:null,model:null,environment:null,amount:null,previous_amount:null});
  for(const page of [r.totals,...r.ledger]) Object.assign(page.grading,{settled:0,corrected:0,released:1,
    model:null,environment:null,amount:null,combined_amount:page.billing.amount});
  const released=await put('released',doc);
  await readLocalReport([released,stopped]);
  judge.stop.method='libvirt_absent_after_confirmed_start';
  await assert.rejects(readLocalReport([released,await put('record',judge)]),e=>e.reason==='grade_stop');
});

function matrix(kind) {
  const fault=kind==='reliability';
  const doc=example('redacted-experiment-audit');
  const {manifest:m,report:r}=doc;
  const n=fault?5:180;
  m.tasks=Array.from({length:fault?5:20},(_,i)=>({...m.tasks[0],position:i+1}));
  m.candidates=Array.from({length:fault?1:3},()=>({...m.candidates[0],deployment_id:uuid(),
    pin:{...m.candidates[0].pin,stage:'stable'}}));
  Object.assign(m.draft,{purpose:kind,max_runs:n,repetitions:fault?1:3,session_ids:m.candidates.map(()=>uuid()),retry_undispatched:true});
  m.eligible=n;
  m.budget.spend={revision_id:uuid(),currency:'USD',planned_hold:String(n*2),per_run_hold:'1',per_verification_hold:'1',verification_count:n};
  if(fault) m.draft.injections={agent_execution:[1],runner_pre_dispatch:[2],runner_after_start:[3],verifier_execution:[4],run_cancel:[5]};
  return m;
}

async function generate(dir,name,manifest,parent) {
  const doc=example('redacted-experiment-audit');
  const {report:r}=doc;
  const m=doc.manifest=structuredClone(manifest);
  const id=m.draft.experiment_id=uuid();
  if(parent) m.draft.rerun_of={experiment_id:parent.manifest.draft.experiment_id,sha256:parent.manifest_sha256};
  const sha=doc.manifest_sha256=uuid().replaceAll('-','').repeat(2);
  const n=m.eligible,fault=!!m.draft.injections;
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
    const pos={ordinal,task:fault?ordinal:1+Math.floor(i/9),candidate:fault?1:1+Math.floor(i%9/3),repetition:fault?1:1+i%3};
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

test('scale reconciliation rejects impossible charges even when all six pages balance',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harniqo-invoices-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const m=matrix('baseline'),original=await generate(dir,'baseline.json',m);
  await generate(dir,'rerun.json',m,original);
  await generate(dir,'reliability-1.json',matrix('reliability'));
  assert.equal((await checkScale(dir)).baseline.final.delivered,180);
  const released={billing:'released',amount:null,previous_amount:null,settlement_id:null,model:null,environment:null};
  const cases=[
    ['released pass',fee=>Object.assign(fee,released),
      ({grading:g})=>Object.assign(g,{settled:179,corrected:179,released:1,amount:'5.37',environment:'5.37',combined_amount:'8.97'})],
    ['released execution',(_,bill)=>{
      Object.assign(bill,{billing:'released',settlement_id:null,amount:null,previous_amount:null});
      Object.assign(bill.attempts[0],{model:null,environment:null});
    },({billing:b,grading:g})=>{
      Object.assign(b,{settled:179,corrected:179,released:1,amount:'3.58',environment:'3.58'});
      g.combined_amount='8.98';
    }],
  ];
  for(const [label,edit,totals] of cases) await t.test(label,async()=>{
    const doc=structuredClone(original),r=doc.report;
    edit(r.ledger[5].grading.items[29],r.ledger[5].items[29]);
    for(const page of [r.totals,...r.ledger]) totals(page);
    assert.ok(validExperimentExchange(doc));
    const path=join(dir,'baseline.json');
    await writeFile(path,JSON.stringify(doc));
    await assert.rejects(checkScale(dir),/baseline.*180/);
    await assert.rejects(readLocalReport(path),error=>error.ordinal===180&&
      error.reason===(label==='released pass'?'grade_release':'run_release'));
  });
});

test('release of unused reservations is distinct from a zero invoice or an unpriced run',()=>{
  const {manifest,report:r}=example('redacted-experiment-audit');
  const bill=r.ledger[0].items[0],fee=r.ledger[0].grading.items[0];
  const unused={billing:'released',settlement_id:null,amount:null,previous_amount:null};
  const verify=()=>reconcileUsagePage(manifest,r.ledger[0]);
  Object.assign(fee,unused,{verification_id:null,model:null,environment:null});
  Object.assign(bill,unused);
  const [attempt]=bill.attempts;
  Object.assign(attempt,{model:null,environment:null});
  assert.throws(verify,e=>e.ordinal===1&&e.reason==='run_release');
  bill.billing='unpriced';
  verify();
  bill.attempts=[];
  bill.billing='released';
  verify();
  fee.judge=true;
  Object.assign(fee,{input_tokens:0,output_tokens:0});
  assert.throws(verify,e=>e.ordinal===1&&e.reason==='grade_release');
});

test('the scale audit accounts for exported grading samples across all reports',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harniqo-samples-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const m=matrix('baseline'),original=await generate(dir,'baseline.json',m);
  await generate(dir,'rerun.json',m,original);
  const fault=await generate(dir,'reliability-1.json',matrix('reliability'));
  const receipt=(doc,i)=>{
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
  const last=receipt(original,179),failed=receipt(fault,3);
  const save=(value,id=value.verification.id)=>writeFile(join(dir,'harniqo-verification-'+id+'.json'),JSON.stringify(value));
  await save(last);await save(failed);
  const audit=await checkScale(dir);
  assert.deepEqual(audit.baseline.grade_files,{matched:1,recorded:180});
  assert.deepEqual(audit.rerun.grade_files,{matched:0,recorded:180});
  assert.deepEqual(audit.reliability[0].grade_files,{matched:1,recorded:3});
  assert.ok(!JSON.stringify(audit).includes(last.verification.id));
  await save({...last,rule_sha256:hash('wrong')});
  await assert.rejects(checkScale(dir),/baseline scoring files/);
  await save(last);
  await save({...failed,stop:{...failed.stop,method:'libvirt_absent_without_dispatch'}});
  await assert.rejects(checkScale(dir),/reliability trial #4 grade_stop/);
  await save(failed);await save(last,uuid());
  await assert.rejects(checkScale(dir),/unmatched scoring file/);
});

test('candidate totals follow frozen ordinals through the last page, without adding pending bills or old amounts',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harniqo-costs-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const doc=await generate(dir,'baseline.json',matrix('baseline'));
  const {totals,ledger}=doc.report;
  const fees=ledger[5].grading.items;
  // Trial 176 belongs to candidate 2, Trial 180 to candidate 3.
  Object.assign(fees[25],{billing:'awaiting_bill',settlement_id:null,held:'1',amount:null,previous_amount:null,
    model:null,environment:null});
  Object.assign(fees[29],{environment:'0.030000000001',amount:'0.030000000001'});
  for(const page of [totals,...ledger]) Object.assign(page.grading,{awaiting_bill:1,settled:179,corrected:179,
    held:'1',combined_held:'1',amount:'5.370000000001',environment:'5.370000000001',combined_amount:'8.970000000001'});
  inspect(doc);
  const first={admitted:60,model:'0',environment:'1.2',grading:'1.8',retry:null,amount:'3',held:null,
    settled:120,pending:0,unpriced:0,released:0};
  assert.deepEqual(reconcileLedger(doc),[first,
    {...first,grading:'1.77',amount:'2.97',held:'1',pending:1,settled:119},
    {...first,grading:'1.800000000001',amount:'3.000000000001'}]);
  // The local reader pages 20 results at a time, whereas billing pages contain 30.
  const file=join(dir,'audit.json');
  await writeFile(file,JSON.stringify(doc));
  const {accounting}=await readLocalReport(file);
  assert.equal(accounting.totals.grading.combined_amount,'8.970000000001');
  assert.equal(accounting.bills.length,180);
  assert.deepEqual(accounting.bills[175].grades,[fees[25]]);
  assert.deepEqual(accounting.bills[179],{item:ledger[5].items[29],grades:[fees[29]]});
  assert.ok(!JSON.stringify(accounting).includes(doc.manifest.draft.experiment_id));
  fees[29].verification_id=fees[25].verification_id;
  await writeFile(file,JSON.stringify(doc));
  await assert.rejects(readLocalReport(file));
});

test('synthetic matrix, isolated rerun and all five fault traces reconcile independently',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harniqo-scale-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const m=matrix('baseline');
  assert.equal(validExperimentExchange(null),false);
  assert.ok(validExperimentExchange.errors?.length);
  const original=await generate(dir,'baseline.json',m);
  assert.equal(validExperimentExchange.errors,null);
  const replay=await generate(dir,'rerun.json',m,original);
  const faults=await generate(dir,'reliability-1.json',matrix('reliability'));
  const result=await checkScale(dir);
  assert.equal(result.baseline.final.planned,180);
  const receipt={manifest_sha256:original.manifest_sha256};
  const reviewed={receipt,manifest:structuredClone(original.manifest)};
  const checked=await checkScale(dir,reviewed);
  assert.deepEqual(checked.reviewed,receipt);
  assert.ok(!JSON.stringify(checked).includes(original.manifest.candidates[0].deployment_id));
  await assert.rejects(checkScale(dir,{...reviewed,receipt:{manifest_sha256:replay.manifest_sha256}}),
    /reviewed baseline mismatch/);
  reviewed.manifest.candidates[0].pin.model_sha256='e'.repeat(64);
  await assert.rejects(checkScale(dir,reviewed),/reviewed baseline mismatch/);
  // Even matching manifests, totals and bills cannot turn a blocked
  // deployment into 60 valid observations.
  for(const [name,source] of [['baseline.json',original],['rerun.json',replay]]) {
    const blocked=structuredClone(source);
    blocked.manifest.candidates[2].issues=['draining'];
    assert.ok(validExperimentExchange(blocked));
    await writeFile(join(dir,name),JSON.stringify(blocked));
  }
  await assert.rejects(checkScale(dir),/baseline report, matrix or ledger/);
  await writeFile(join(dir,'baseline.json'),JSON.stringify(original));
  await writeFile(join(dir,'rerun.json'),JSON.stringify(replay));
  const summaryOnly=structuredClone(original);
  delete summaryOnly.report.ledger;
  inspect(summaryOnly);
  for(const document of [summaryOnly,original]) {
    const altered=structuredClone(document);
    Object.assign(altered.manifest.budget.spend,{verification_count:179,planned_hold:'359'});
    assert.ok(validExperimentExchange(altered));
    assert.throws(()=>inspect(altered),'a consistent sum cannot hide a missing verification');
  }
  for(const mutate of [
    r=>r.execution[144].run_id=r.execution[0].run_id,
    r=>r.items[144].first_attempt_id=r.execution[144].attempt_id=r.items[0].first_attempt_id,
    r=>r.execution[144].verification.id=r.execution[0].verification.id,
    r=>r.totals.usage.attempts--,
    r=>{
      r.execution[144].attempt_id=null;
      r.items[144].first_attempt_id=null;
      r.totals.usage.attempts--;
    },
  ]) {
    const bad=structuredClone(summaryOnly);
    mutate(bad.report);
    assert.ok(validExperimentExchange(bad));
    assert.throws(()=>inspect(bad));
  }
  const duplicate=structuredClone(summaryOnly);
  duplicate.manifest.candidates[1].deployment_id=duplicate.manifest.candidates[0].deployment_id;
  assert.ok(validExperimentExchange(duplicate));
  assert.throws(()=>inspect(duplicate),'independent candidates must be different deployments');
  assert.equal(result.rerun.final.passed,180);
  assert.equal(result.reliability[0].retries,1);
  assert.equal(result.reliability[0].grading.released,2);
  const metered=structuredClone(faults);
  const usage={inputs_known:1,outputs_known:1,tokens_known:1,input_tokens:'4',output_tokens:'2',total_tokens:'6'};
  Object.assign(metered.report.totals.usage,usage);
  Object.assign(metered.report.ledger[0].usage,usage);
  const entries=metered.report.ledger[0].items[1].attempts;
  Object.assign(entries[1],{input_tokens:4,output_tokens:2,total_tokens:6});
  inspect(metered);
  for(const k of ['input_tokens','output_tokens','total_tokens']) [entries[0][k],entries[1][k]]=[entries[1][k],entries[0][k]];
  assert.ok(validExperimentExchange(metered));
  assert.throws(()=>inspect(metered),'matching totals cannot attribute tokens to an undispatched attempt');
  const swapped=structuredClone(faults);
  const [first,retry]=swapped.report.ledger[0].items[1].attempts;
  [first.environment_ms,retry.environment_ms]=[retry.environment_ms,first.environment_ms];
  assert.ok(validExperimentExchange(swapped));
  assert.throws(()=>inspect(swapped),'a matching total cannot move time between attempts');
  const shifted=structuredClone(faults);
  shifted.report.ledger[0].items[1].settlement_id=original.report.ledger[4].items[9].settlement_id;
  inspect(shifted);
  await writeFile(join(dir,'reliability-1.json'),JSON.stringify(shifted));
  await assert.rejects(checkScale(dir),/duplicate execution settlement/);
  await writeFile(join(dir,'reliability-1.json'),JSON.stringify(faults));
  for(const mutate of [
    v=>v.report.ledger.splice(1,1),
    v=>v.report.ledger[1].items[0].run_id=uuid(),
    v=>v.report.items[0].trial_id=original.report.items[0].trial_id,
    v=>v.manifest.draft.rerun_of.sha256='0'.repeat(64),
    v=>v.manifest.candidates[0].pin.model_sha256='0'.repeat(64),
    v=>v.report.reliability=faults.report.reliability,
  ]) {
    const bad=structuredClone(replay);
    mutate(bad);
    await writeFile(join(dir,'rerun.json'),JSON.stringify(bad));
    await assert.rejects(checkScale(dir));
  }
  await writeFile(join(dir,'rerun.json'),JSON.stringify(replay));
  const cancellation=join(dir,'harniqo-trace-'+faults.manifest.draft.experiment_id+'-5.json');
  const trace=await read(cancellation);
  const wrongEvent=structuredClone(faults);
  wrongEvent.report.reliability[4].started_seq=2;
  assert.throws(()=>inspect(wrongEvent,trace),'a terminal event cannot stand in for the start');
  const noEvent=structuredClone(faults);
  delete noEvent.report.reliability[4].started_seq;
  assert.throws(()=>inspect(noEvent),'the presence of elapsed time cannot substitute for the running event');
  for(const states of [['cancelled'],['running'],['cancelled','running'],['running','cancelled','running','cancelled']]) {
    const events=states.map((state,i)=>({...trace.events[0],seq:i+1,state}));
    await writeFile(cancellation,JSON.stringify({...trace,events,last_seq:events.length}));
    await assert.rejects(checkScale(dir),/reliability trace #5/,states.join(' -> '));
  }
  await writeFile(cancellation,JSON.stringify(trace));
  const neverStarted=structuredClone(faults);
  neverStarted.report.items[4].execution_ms=null;
  assert.throws(()=>inspect(neverStarted),'admission without start cannot establish a running cancellation');
  faults.report.reliability[2].reconciliation_seq=1;
  await writeFile(join(dir,'reliability-1.json'),JSON.stringify(faults));
  await assert.rejects(checkScale(dir));
});
