import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {contractValidator} from '../../../packages/contracts/validation.ts';
import {judgeReceipt} from './judge.mjs';
import {privateFile} from './state.mjs';
import {openBroker} from './workspace-vm.mjs';
import {exchange,listenForGuests} from './grading-channel.mjs';

const validId=contractValidator('Identifier');
const digest=contractValidator('Sha256');
const validLease=contractValidator('RunnerVerificationLease');
const validMaterial=contractValidator('RunnerVerificationMaterial');
const validResult=contractValidator('VerificationResult');
const validStop=contractValidator('WorkspaceVmStoppedProof');
const validSlot=contractValidator('WorkspaceVmSlot');
const unavailable='VERIFIER_UNAVAILABLE';
const prefix='/runner/v1/verifications';
const labels=new Map([['passed',['matched']],['failed',['text_mismatch','artifact_missing','artifact_mismatch','structure_mismatch','invalid_document','tests_failed','source_limit',
    'invalid_actions','action_unavailable','state_mismatch','rubric_mismatch']],
  ['verifier_error',['VERIFIER_VERSION_MISMATCH','VERIFIER_MATERIAL_MISMATCH','VERIFIER_UNSUPPORTED',
    'OUTPUT_INTEGRITY','ARTIFACT_INTEGRITY','JUDGE_ROUTE_MISMATCH','JUDGE_INVALID_REPLY',unavailable]]]);
function requireBinding(ok) {
  if (!ok) throw Error('grading_binding_mismatch');
}

function binding(lease) {
  const {trial_id,verification_attempt_id}=lease.owner;
  const {agent_attempt_id,verifier_revision_id,output_sha256,artifact_sha256}=lease;
  return {agent_attempt_id,trial_id,verification_attempt_id,verifier_revision_id,
    input_artifact_sha256s:[...new Set([output_sha256,artifact_sha256].filter(Boolean))],evidence_file_ids:[]};
}

function checkReport(lease,report,kind,expectedChecks) {
  const result=report?.result;
  requireBinding(validResult(result) && Object.keys(report).length===2 && labels.get(result.outcome)?.includes(report.reason));
  const {score,outcome,error_code,checks,verdicts,...refs}=result;
  requireBinding(equal(refs,binding(lease)) && (outcome==='verifier_error' ? error_code===report.reason :
    score===Number(outcome==='passed')));
  if (kind==='judge') {
    requireBinding(!verdicts && !lease.artifact_sha256 && (outcome==='verifier_error' ? !checks :
      Array.isArray(checks) && checks.length===expectedChecks &&
      report.reason===(checks.every(Boolean)?'matched':'rubric_mismatch')));
    return;
  }
  if (kind==='code' && outcome!=='verifier_error' && lease.artifact_sha256) {
    requireBinding(!checks);
    if(report.reason==='source_limit') requireBinding(!verdicts);
    else requireBinding(Array.isArray(verdicts) && verdicts.length===expectedChecks &&
      (verdicts.every(v=>v==='passed')?report.reason==='matched':report.reason==='tests_failed'));
    return;
  }
  requireBinding(!verdicts);
  if (outcome!=='verifier_error' && (kind==='browser' || (kind==='file' && lease.artifact_sha256))) {
    const browser=kind==='browser';
    if(browser) requireBinding(!lease.artifact_sha256);
    if (browser?['invalid_actions','action_unavailable'].includes(report.reason):report.reason==='invalid_document')
      requireBinding(!checks);
    else requireBinding(Array.isArray(checks) && checks.length===expectedChecks &&
      report.reason===(checks.every(Boolean)?'matched':browser?'state_mismatch':'structure_mismatch'));
    return;
  }
  requireBinding(!checks);
  if (outcome==='failed') requireBinding(report.reason===(kind==='exact_text'?'text_mismatch':
    lease.artifact_sha256?'artifact_mismatch':'artifact_missing'));
  if (outcome==='passed') requireBinding(kind==='exact_text' || lease.artifact_sha256);
}

function launchFor(config,slot,lease) {
  requireBinding(validLease(lease) && lease.broker_lease.purpose==='assignment' &&
    lease.scope.organization_id===config.organizationId && lease.scope.project_id===config.projectId &&
    lease.verifier_revision_id===slot.revision_id);
  const c=lease.broker_lease.claims;
  requireBinding(c.attempt_id===lease.owner.verification_attempt_id && c.organization_id===config.organizationId &&
    c.generation===1 && c.issued_at<c.expires_at && c.expires_at-c.issued_at<=120 &&
    ['resource_id','template_id','configuration_sha256','workspace_id','recovery_generation'].every(k=>slot[k]===c[k]));
  return c;
}

async function runGuest({config,call,broker,channels,slot,lease,launch,path,signal,save}) {
  // Reserve time for a physical stop. The Broker's independent deadline remains authoritative.
  const ms=launch.expires_at*1000-Date.now()-10000;
  if (ms<1000 || signal.aborted) throw Error('grading_lease_expired');
  const timed=AbortSignal.any([signal,AbortSignal.timeout(ms)]);
  const channel=channels.arm(slot,timed);
  try {
    const obs=await broker('ensure',launch,timed);
    requireBinding(obs?.state==='running' && obs.resource_id===launch.resource_id &&
      obs.generation===launch.generation && obs.recovery_generation===launch.recovery_generation);
    const socket=await channel.promise;
    timed.throwIfAborted();
    requireBinding(socket);
    const material=await call(path+'material',{}, {signal:timed});
    requireBinding(validMaterial(material) && equal(lease.owner,material.owner) &&
      material.agent_attempt_id===lease.agent_attempt_id && material.verifier_revision_id===lease.verifier_revision_id &&
      material.version_sha256===slot.program_sha256 && material.output_sha256===lease.output_sha256 &&
      (material.artifact?.sha256??null)===lease.artifact_sha256);
    const prepare=material.kind!=='judge'?undefined:async()=>{
      const {reply,usage}=await judgeReceipt(config,material,timed);
      if(usage) save({usage});
      return {...material,judge_reply:reply};
    };
    const report=await exchange(socket,slot,material,
      ()=>call(path+'artifact',{}, {signal:timed,binary:true,timeout:30000}),timed,prepare);
    const count=material.kind==='code'?material.verifier.cases.length:material.verifier.rubric?.length??material.verifier.checks?.length;
    checkReport(lease,report,material.kind,count);
    save({report,kind:material.kind,count});
  } finally {channel.close();}
}

// Pending request, launch intent, guest receipt and stop proof are durable boundaries.
// A crash after launch intent always goes to revoke, even if ensure returned no reply.
export async function advanceGrading({config,state,slot,broker,channels,post,signal,online,onIssue}) {
  const key='grade:'+slot.resource_id;
  let job=state.value(key);
  const save=patch=>{job={...job,...patch};state.save(key,job);};
  const call=(path,body,options)=>post(path,{...body,build_id:config.buildId},options);
  if (job?.done) return;
  if (!job?.lease) {
    if (!online) return;
    if (!job) save({request_id:randomUUID()});
    const lease=await call(prefix+':claim',{request_id:job.request_id,resource_id:slot.resource_id});
    if (!lease) {state.save(key,null);return;}
    launchFor(config,slot,lease);
    save({lease});
  }
  const {lease}=job;
  const launch=launchFor(config,slot,lease);
  const path=prefix+'/'+lease.owner.verification_attempt_id+'/';
  if (!job.intent) {
    save({intent:true});
    if (online) {
      try {await runGuest({config,call,broker,channels,slot,lease,launch,path,signal,save});}
      catch {onIssue('grading_guest_unconfirmed');}
    }
  }
  if (!job.proof) {
    const obs=await broker('revoke',launch,AbortSignal.timeout(31000),job.report?'stop_intent':'cancelled');
    const proof=obs?.signed_stop;
    const {issued_at,expires_at,signature,...claims}=launch;
    requireBinding(obs?.state==='stopped' && validStop(proof) &&
      Object.keys(claims).every(k=>proof[k]===claims[k]));
    save({proof});
  }
  if (!online || signal.aborted) return;
  const proof=job.proof;
  const report=job.report && proof.method!=='libvirt_absent_without_dispatch' && proof.confirmed_at<=launch.expires_at ?
    job.report : {reason:unavailable,result:{...binding(lease),outcome:'verifier_error',error_code:unavailable}};
  checkReport(lease,report,job.kind,job.count);
  const result=await call(path+'complete',{report:job.usage?{...report,usage:job.usage}:report,proof});
  requireBinding(equal(result,report.result));
  state.save(key,{done:true,verification_attempt_id:launch.attempt_id});
}

export async function gradingConfiguration(config) {
  const {slots,capacity,runnerId,broker:options}=config.verification;
  requireBinding(config.targets.length===0 && !config.managedWorkspaces && !config.workspaceBroker &&
    validId(runnerId) && Array.isArray(slots) && slots.length<=64 &&
    Number.isInteger(capacity) && capacity>=1 && capacity<=slots.length);
  const broker=openBroker(options);
  requireBinding(broker);
  const keys=new Set();
  const pool=[];
  for (const slot of slots) {
    const {resource_id,template_id,configuration_sha256}=slot;
    requireBinding(validSlot({resource_id,template_id,configuration_sha256}) && validId(slot.workspace_id) &&
      validId(slot.revision_id) && digest(slot.program_sha256) && Number.isSafeInteger(slot.recovery_generation) &&
      slot.recovery_generation>0);
    const token=(await privateFile(slot.channelKeyFile,65)).trim();
    requireBinding(digest(token) && !keys.has(token));
    keys.add(token);
    pool.push({...slot,key:Buffer.from(token,'hex')});
  }
  for (const name of ['resource_id','workspace_id','template_id'])
    requireBinding(new Set(pool.map(s=>s[name])).size===pool.length);
  return {pool,broker,slots,capacity};
}

export async function gradingPool(config,state) {
  const {pool,broker,slots,capacity}=await gradingConfiguration(config);
  const previous=state.value('gradeSlots')??[];
  for (const old of previous)
    requireBinding(state.value('grade:'+old.resource_id)?.done || slots.some(s=>equal(old,s)));
  state.save('gradeSlots',slots);
  const channels=await listenForGuests(pool);
  const busy=new Map();
  let cursor=0;
  return {
    capacity,
    tick({post,signal,online,onIssue,scheduled}) {
      const launch=slot=>{
        const job=advanceGrading({config,state,slot,broker,channels,post,signal,online,onIssue});
        busy.set(slot,job.catch(scheduled).finally(()=>busy.delete(slot)));
      };
      // Finish prior work first, including offline revocation. Limit new polls on idle pools.
      for (const slot of pool) {
        const local=state.value('grade:'+slot.resource_id);
        if (local && !local.done && !busy.has(slot)) launch(slot);
      }
      if (!online || busy.size>=capacity) return;
      for (let i=0;i<pool.length;i++) {
        const slot=pool[cursor++%pool.length];
        if (!busy.has(slot) && !state.value('grade:'+slot.resource_id)) {launch(slot);break;}
      }
    },
    async close(){channels.close();await Promise.allSettled(busy.values());}
  };
}
