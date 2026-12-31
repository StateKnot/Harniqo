import {createHash} from 'node:crypto';
import {lstat,open,opendir} from 'node:fs/promises';
import {basename,isAbsolute,join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {constants} from 'node:fs';
import {TrialBillingConflict,reconcileExecution,reconcileLedger,reconcilePlanBudget,reconcileTrace} from './experiment-ledger.mjs';
import {verificationDocument,validVerificationArchive,validFaultTargets,observeFaults,validExperimentExchange,validTrialTrace,experimentSummary,trialOutcome,matchesTrialGrading} from './runtime.ts';

// Each selected file is read once. Never follow paths inside an export.
const maxBytes=64*1024*1024;
export async function read(path) {
  return (await readFile(path)).value;
}

async function readFile(path,limit=maxBytes,fromFolder=false) {
  const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|(fromFolder?constants.O_NOFOLLOW:0));
  try {
    const stat=await file.stat();
    if(!stat.isFile() || stat.size>limit) throw Error();
    if(fromFolder) {
      const entry=await lstat(path);
      if(!entry.isFile()||entry.dev!==stat.dev||entry.ino!==stat.ino) throw Error();
    }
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
    const raw=bytes.subarray(0,size);
    return {size,raw,value:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))};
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
  if(trace!==undefined) checkTrace(doc,trace);
  return {purpose:m.draft.purpose,first:r.summary.first,final:r.summary.final,
    ...(trace&&{events:trace.events.length,pruned_through:trace.pruned_through})};
}

function checkTrace(doc,trace) {
  if(!validTrialTrace(trace)) throw Error();
  const {manifest:m,report:r}=doc;
  const t=r.items[trace.ordinal-1],v=r.execution[trace.ordinal-1];
  if(!t||trace.manifest_sha256!==doc.manifest_sha256||trace.experiment_id!==m.draft.experiment_id||
    trace.trial_id!==t.trial_id||trace.run_id!==v.run_id||trace.state!==v.state||
    trace.first_attempt_id!==t.first_attempt_id||trace.attempt_id!==v.attempt_id) throw Error();
  reconcileTrace(t,v,trace,r.reliability?.find(s=>s.ordinal===trace.ordinal));
}

// The report deliberately omits project IDs, reply text and model names.
// Match its frozen pins and final Attempt, and cross-check scope and output
// among the selected archives. A local digest alone cannot prove provenance.
const digest=value=>createHash('sha256').update(value).digest('hex');

function matchEvidence({manifest:m,report:r,manifest_sha256},files) {
  const grades=new Map(),outputs=new Map();
  const scope=files[0]?.e;
  for(const {e,sha256} of files) {
    const row=r.items[e.ordinal-1],run=r.execution[e.ordinal-1],v=e.verification;
    const task=m.tasks[e.task-1];
    const secondary=run?.judge?.id===v.id;
    const grade=secondary?run.judge:run?.verification;
    const pin=secondary?task?.judge:task;
    if(!row||!pin||!grade||grades.has(v.id)||grade.id!==v.id||grade.state!==v.state||
      e.organization_id!==scope.organization_id||e.project_id!==scope.project_id||
      e.manifest_sha256!==manifest_sha256||e.experiment_id!==m.draft.experiment_id||
      e.task!==row.task||e.candidate!==row.candidate||e.repetition!==row.repetition||
      e.trial_id!==row.trial_id||e.run_id!==run.run_id||e.agent_attempt_id!==run.attempt_id||
      e.input_sha256!==task.input_sha256||e.verifier!==(secondary?'judge':task.verifier)||
      e.verifier_revision_id!==pin.version_id||e.program_sha256!==pin.version_sha256||
      e.rule_sha256!==pin.verifier_sha256||(!secondary&&(!row.archived||!!e.artifact_sha256!==!!row.artifact_id))||
      (e.judge&&(e.judge.profile_id!==task.judge?.profile_id||e.judge.criteria!==task.judge.criteria||
        digest(e.judge.model)!==task.judge.model_sha256))||
      (outputs.has(e.ordinal)&&outputs.get(e.ordinal)!==e.output_sha256)) throw Error();
    if(r.ledger) {
      // inspect() has already bound one unique fee to each grading ID.
      const fee=r.ledger[Math.floor((e.ordinal-1)/30)].grading.items.find(f=>f.verification_id===v.id);
      if(!fee) throw Error();
      const unused=e.stop.method==='libvirt_absent_without_dispatch';
      if(fee.billing==='reserved'||(fee.billing!=='unpriced'&&unused!==(fee.billing==='released')))
        throw new TrialBillingConflict(e.ordinal,'grade_stop');
      if(e.judge&&(fee.input_tokens!==(e.judge.usage?.prompt_tokens??null)||
          fee.output_tokens!==(e.judge.usage?.completion_tokens??null)))
        throw new TrialBillingConflict(e.ordinal,'judge_usage');
    }
    outputs.set(e.ordinal,e.output_sha256);
    grades.set(v.id,{sha256,verification:v,score:e.score,program_sha256:e.program_sha256,
      rule_sha256:e.rule_sha256,output_sha256:e.output_sha256,stop:e.stop.method,
      ...(e.judge&&{model_sha256:task.judge.model_sha256})});
  }
  return grades;
}

// Use the archive contract's text bound before decoding a standalone sample.
const maxGradeBytes=4*16384;
function addGrade(batch,raw,expectedId) {
  batch.bytes+=raw.length;
  if(batch.bytes>maxBytes||batch.files.length>=8192||raw.length>maxGradeBytes) throw Error();
  const document=raw.toString('utf8'),sha256=digest(raw);
  const e=validVerificationArchive({document,sha256})&&verificationDocument(document);
  if(!e||(expectedId!==undefined&&e.verification.id!==expectedId)) throw Error();
  batch.files.push({e,sha256});
}

// The scale audit supplies files by the original desktop export name.
export async function inspectGradeFiles(doc,paths) {
  const batch={bytes:0,files:[]};
  for(const [id,path] of paths) addGrade(batch,(await readFile(path,maxGradeBytes)).raw,id);
  return matchEvidence(doc,batch.files).size;
}

// An exchange is redacted. Compare the exported conditions in addition to
// the declared parent ID and digest. Neither establishes file provenance.
function fixedPair(a,b) {
  const [source,rerun]=a.manifest.draft.rerun_of?.experiment_id===b.manifest.draft.experiment_id?[b,a]:[a,b];
  const parent=source.manifest.draft,child=rerun.manifest.draft;
  if(child.experiment_id===parent.experiment_id||source.manifest_sha256===rerun.manifest_sha256||
    child.rerun_of?.experiment_id!==parent.experiment_id||child.rerun_of.sha256!==source.manifest_sha256||
    [child.experiment_id,parent.experiment_id].includes(parent.rerun_of?.experiment_id)||
    [rerun.manifest_sha256,source.manifest_sha256].includes(parent.rerun_of?.sha256)||
    !isDeepStrictEqual(rerun.manifest,{...source.manifest,draft:{
      ...parent,experiment_id:child.experiment_id,rerun_of:child.rerun_of,
    }})) throw Error();

  // A new experiment must not reuse execution, grading or billing records.
  const identities=({report:r})=>[
    ...r.items.flatMap(t=>[t.trial_id,t.first_attempt_id]),
    ...r.execution.flatMap(v=>[v.run_id,v.attempt_id,v.verification?.id,v.judge?.id]),
    ...(r.ledger??[]).flatMap(p=>[...p.items,...p.grading.items].map(f=>f.settlement_id)),
  ].filter(Boolean);
  const used=new Set(identities(source));
  if(identities(rerun).some(id=>used.has(id))) throw Error();
  return [rerun,source];
}

// The picker may return files in any order. Group by experiment before
// checking trial ordinals, which start at one in both reports.
async function selection(paths,folder=false) {
  if(!paths.length||paths.length>1+3*4096) throw Error();
  let events=0,bytes=0,reportBytes=0;
  const reports=[],traces=[],batch={bytes:0,files:[]};
  for(const path of paths) {
    const name=folder?basename(path):'';
    const {value,size,raw}=await readFile(path,name.startsWith('harniqo-verification-')?maxGradeBytes:maxBytes,folder);
    if(value?.format==='harniqo.exchange.v1') {
      reportBytes+=size;
      if(reports.length>=(folder?1:2)||reportBytes>maxBytes) throw Error();
      inspect(value);
      if(folder&&name!=='harniqo-audit-'+value.manifest.draft.experiment_id+'.json') throw Error();
      reports.push(value);
    } else if(value?.format==='harniqo.verification.v1') {
      if(folder&&name!=='harniqo-verification-'+value.verification?.id+'.json') throw Error();
      addGrade(batch,raw);
    } else {
      if(folder||value?.format!=='harniqo.trace.v1'||!Array.isArray(value.events)) throw Error();
      events+=value.events.length;
      bytes+=size;
      if(events>250000||bytes>maxBytes) throw Error();
      traces.push(value);
    }
  }
  if(!reports.length) throw Error();
  const [doc,source]=reports.length===2?fixedPair(...reports):reports;
  const groups=new Map(reports.map(report=>[report.manifest.draft.experiment_id,{doc:report,traces:new Map(),files:[]}]));
  for(const trace of traces) {
    const group=groups.get(trace.experiment_id);
    if(!group||group.traces.has(trace.ordinal)) throw Error();
    checkTrace(group.doc,trace);
    group.traces.set(trace.ordinal,trace);
  }
  const scope=batch.files[0]?.e;
  for(const file of batch.files) {
    const group=groups.get(file.e.experiment_id);
    if(!group||file.e.organization_id!==scope.organization_id||file.e.project_id!==scope.project_id) throw Error();
    group.files.push(file);
  }
  const bundle=report=>{
    const {traces,files}=groups.get(report.manifest.draft.experiment_id);
    return {doc:report,traces,grades:matchEvidence(report,files)};
  };
  return {...bundle(doc),...(source&&{source:bundle(source)})};
}

function timeline(trace) {
  return {pruned:trace.pruned_through,events:trace.events.map(
    ({seq,at,attempt_id,type,state,link,outcome,elapsed_ms,characters})=>({
      seq,at,type,state,link,outcome,elapsed_ms,characters,
      origin:attempt_id===null?'platform':attempt_id===trace.first_attempt_id?'first':'retry',
    }))};
}

// The renderer gets a read-only projection, never the file, local path,
// experiment draft, underlying deployment identities or executable actions.
export async function readLocalReport(paths) {
  return snapshot(await selection(Array.isArray(paths)?paths:[paths]));
}

// A directory selection promises a complete desktop export. A manual file
// selection may intentionally include only part of the grading evidence.
export async function readAuditFolder(directory) {
  if(!isAbsolute(directory)) throw Error();
  const before=await lstat(directory);
  if(!before.isDirectory()) throw Error();
  const paths=[];
  for await(const entry of await opendir(directory)) {
    if(!/\.json$/iu.test(entry.name)) continue;
    if(paths.length>=1+2*4096||!entry.isFile()||
      !/^harniqo-(?:audit|verification)-[0-9a-f-]{36}\.json$/iu.test(entry.name)) throw Error();
    paths.push(join(directory,entry.name));
  }
  const result=snapshot(await selection(paths,true));
  const after=await lstat(directory);
  if(!after.isDirectory()||after.ino!==before.ino||after.dev!==before.dev||after.mtimeMs!==before.mtimeMs||
    !result.hasLedger||paths.length<2||result.rows.some(row=>
      !!row.grade!==!!row.evidence||!!row.judge!==!!row.judgeEvidence)) throw Error();
  return result;
}

function snapshot({doc,traces,grades,source}) {
  const {manifest:m,report:r}=doc;
  return {
    purpose:m.draft.purpose,asOf:r.as_of,manifest:doc.manifest_sha256,
    ...(m.draft.rerun_of&&{sourceManifest:m.draft.rerun_of.sha256}),
    ...(source&&{source:snapshot(source)}),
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
      parameters_sha256:p.parameters_sha256,environment_sha256:p.environment_sha256,network_sha256:p.network_sha256,
    })),
    rows:r.items.map(({ordinal,task,candidate,repetition,first,final,delivery,archived,wait_ms,startup_ms,execution_ms,human_ms,grading_ms},index)=>{
      const {verification,judge}=r.execution[index];
      return {ordinal,task,candidate,repetition,first,final,delivery,archived,wait_ms,startup_ms,execution_ms,human_ms,grading_ms,
        verifier:m.tasks[task-1].verifier,verification:verification?.id??null,grade:verification?.state??null,
        judge:judge?.state??null,
        ...(grades.has(verification?.id)&&{evidence:grades.get(verification.id)}),
        ...(grades.has(judge?.id)&&{judgeEvidence:grades.get(judge.id)}),
        ...(traces.has(ordinal)&&{trace:timeline(traces.get(ordinal))})};
    }),
  };
}
