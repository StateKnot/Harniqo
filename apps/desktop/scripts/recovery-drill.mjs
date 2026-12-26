// Run from the independent operator workstation. Never persist the OIDC session or business content.
import {createHash,randomUUID} from 'node:crypto';
import {linkSync,lstatSync,mkdirSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isDeepStrictEqual as equal} from 'node:util';
import {contractValidator} from '../../../packages/contracts/validation.ts';
import {parseAuthenticationDiscovery} from '../../../packages/contracts/discovery.ts';
import {verificationDocument} from '@harniqo/client/runtime';

const sha=value=>createHash('sha256').update(value).digest('hex');
const id=contractValidator('Identifier');
const digest=s=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
function check(ok) { if(!ok) throw Error('drill_check_failed'); }
function timestamp(text) {
  check(typeof text==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(text));
  const t=Date.parse(text);
  check(new Date(t).toISOString().slice(0,19)===text.slice(0,19));
  return t;
}
function privatePath(path,dir=false) {
  const s=lstatSync(path);
  check((dir?s.isDirectory():s.isFile()) && s.uid===process.getuid() && !(s.mode&0o077));
}
function read(path,seal) {
  privatePath(path);
  const data=readFileSync(path);
  if(seal!==undefined) check(sha(data)===seal);
  return JSON.parse(data.toString('utf8'));
}
// Atomic create-only checkpoints. A retry after a lost POST uses the original body and key.
function pin(dir,name,value) {
  const path=join(dir,name+'.json'),temp=join(dir,randomUUID()+'.tmp');
  writeFileSync(temp,JSON.stringify(value)+'\n',{mode:0o600,flag:'wx',flush:true});
  try {linkSync(temp,path);}
  catch(e) {if(e.code!=='EEXIST') throw e; check(equal(read(path),value));}
  finally {unlinkSync(temp);}
}
function saved(dir,name) {
  try {return read(join(dir,name+'.json'));}
  catch(e) {if(e.code!=='ENOENT') throw e;}
}
function checkDeclaration(d,now) {
  const {receipt:r}=d;
  check(r.format==='harniqo-site-v1' && [r.platform,r.epoch,r.point,d.experiment].every(v=>id(v))
    && [r.snapshot,r.database,r.content,r.manifest].every(digest) && /^[a-f0-9]{40}$/.test(r.revision)
    && /T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(d.fault)
    && timestamp(r.started)<=timestamp(d.fault) && timestamp(d.fault)<=timestamp(d.declared) && timestamp(d.declared)<=now);
}
export function declare(dir,receipt,fault,now=Date.now()) {
  const d={receipt,fault,declared:new Date(now).toISOString(),experiment:randomUUID()};
  checkDeclaration(d,now);
  mkdirSync(dir,{mode:0o700});
  pin(dir,'declaration',d);
  return sha(JSON.stringify(d)+'\n');
}

function target(d,a,t,impact,now) {
  const r=d.receipt;
  check(a.activated===true && a.platform===r.platform && a.snapshot===r.snapshot && a.prior===r.epoch
    && id(a.epoch) && a.epoch!==r.epoch && Number.isSafeInteger(a.generation) && a.generation>0
    && timestamp(d.declared)<=timestamp(a.preparedAt) && timestamp(a.preparedAt)<=now);
  const api=new URL(t.api);
  check(api.protocol==='https:' && api.origin===t.api && t.epoch===a.epoch && digest(t.subjectSha256)
    && [t.organization,t.project,t.run,t.session,t.artifact,t.dataset,t.root,t.deployment].every(v=>id(v))
    && [t.replySha256,t.fileSha256,t.filesSha256,t.datasetSha256,t.configurationSha256].every(digest)
    && t.root!==t.session && Number.isSafeInteger(t.bytes) && t.bytes>0 && t.bytes<=8*1024*1024);
  check(impact.point===r.point && impact.fault===d.fault && digest(impact.inventorySha256)
    && Array.isArray(impact.affected) && impact.affected.every(v=>typeof v==='string'&&v.trim()&&v.length<=256));
  if(impact.affected.length) check(timestamp(r.started)<=timestamp(impact.firstMissing)
    && timestamp(impact.firstMissing)<=timestamp(impact.lastMissing) && timestamp(impact.lastMissing)<=timestamp(d.fault));
  else check(impact.firstMissing===null && impact.lastMissing===null);
}

async function bytes(response,max) {
  check(response.status===200 && response.body);
  const chunks=[];
  let size=0;
  for await(const chunk of response.body) {
    size+=chunk.byteLength;
    check(size<=max);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function checkPlan(m,draft,t) {
  const [task]=m.tasks,[candidate]=m.candidates;
  check(equal(m.draft,draft) && m.platform_epoch===t.epoch && !m.blockers.length && m.eligible===1
    && m.dataset.id===t.dataset && m.dataset.sha256===t.datasetSha256 && m.dataset.task_count===1
    && m.dataset.organization_id===t.organization && m.dataset.project_id===t.project
    && m.tasks.length===1 && task.position===1 && task.verifier==='exact_text' && !task.judge
    && task.version_id && task.version_sha256 && !task.require_approval
    && m.candidates.length===1 && candidate.session_id===t.root && candidate.deployment_id===t.deployment
    && candidate.pin?.session_id===t.root && candidate.pin.deployment_id===t.deployment
    && candidate.pin.configuration_sha256===t.configurationSha256 && !candidate.issues.length
    && equal(m.trials,[{ordinal:1,task:1,candidate:1,repetition:1,issues:[]}]));
}

function score(archive,item,m,t,created) {
  const e=verificationDocument(archive.document),task=m.tasks[0];
  check(sha(archive.document)===archive.sha256 && e && e.score===1 && e.verifier==='exact_text'
    && e.organization_id===t.organization && e.project_id===t.project && e.experiment_id===m.draft.experiment_id
    && timestamp(e.requested_at)>=timestamp(created) && timestamp(e.recorded_at)>=timestamp(e.requested_at)
    && e.manifest_sha256===m.sha256 && e.ordinal===1 && e.task===1 && e.candidate===1 && e.repetition===1
    && e.run_id===item.run_id && e.agent_attempt_id===item.attempt_id && equal(e.verification,item.verification)
    && e.input_sha256===task.input_sha256 && e.verifier_revision_id===task.version_id
    && e.rule_sha256===task.verifier_sha256 && e.program_sha256===task.version_sha256);
  return {run:e.run_id,attempt:e.agent_attempt_id,trial:e.trial_id,verification:e.verification.id,
    archiveSha256:archive.sha256,score:e.score};
}

async function json(response,contract) {
  const value=JSON.parse((await bytes(response,2*1024*1024)).toString('utf8'));
  check(contractValidator(contract)(value));
  return value;
}

async function connect(t,platform,revision,{login,request,now},experiment) {
  const api=new URL(t.api);
  check(api.protocol==='https:' && api.origin===t.api && digest(t.subjectSha256)
    && [platform,t.epoch,t.organization,t.project,t.run].every(v=>id(v)) && /^[a-f0-9]{40}$/.test(revision));
  let session;
  async function send(route,body,key) {
    const headers={};
    if(session) {
      check(session.expiresAt>now());
      headers.authorization='Bearer '+session.accessToken;
    }
    const options={headers,redirect:'error',signal:AbortSignal.timeout(20000)};
    if(body) {
      check(experiment && key);
      headers['content-type']='application/json';
      headers['idempotency-key']=experiment+':'+key;
      options.method='POST';
      options.body=JSON.stringify(body);
    }
    return request(t.api+route,options);
  }
  const call=async(route,contract,body,key)=>json(await send(route,body,key),contract);
  const metadata=parseAuthenticationDiscovery(await call('/v1/auth/discovery','AuthenticationDiscovery'));
  check(metadata.issuer===t.issuer && metadata.client_id===t.clientId);
  session=await login(metadata);
  check(session.account.issuer===t.issuer && sha(session.account.subject)===t.subjectSha256);
  const meta=await call('/v1/meta','PlatformMetadata');
  check(meta.platform_epoch===t.epoch && meta.platform_id===platform && meta.build_id===revision);
  return {call,get:route=>send(route),expiresAt:session.expiresAt};
}

async function content(response,file) {
  check(response.status===200 && response.body && file.size_bytes<=64*1024*1024);
  const hash=createHash('sha256');
  let size=0;
  for await(const chunk of response.body) {
    size+=chunk.byteLength;
    check(size<=file.size_bytes);
    hash.update(chunk);
  }
  check(size===file.size_bytes && hash.digest('hex')===file.sha256);
  return [file.file_object_id,size,file.sha256,file.media_type];
}

// Use the same authenticated Run paths before backup and after restore. Only
// identifiers and digests leave this function, never filenames or contents.
export async function inspectTask(get,t,onHistory=()=>{}) {
  const scope={organization_id:t.organization,project_id:t.project};
  const project='/v1/organizations/'+t.organization+'/projects/'+t.project;
  const history=project+'/runs/'+t.run;
  const {run,last_seq,output}=await json(await get(history+'?include_output=true'),'RunSnapshot');
  check(run.state==='succeeded' && equal(run.scope,scope) && run.id===t.run
    && run.purpose==='interactive' && output?.text && output.through_seq===last_seq);
  const replySha256=sha(output.text);
  onHistory(run.session_id,replySha256);
  const inputs=await json(await get(history+'/inputs'),'RunInputs');
  const {snapshot}=inputs;
  check(inputs.run_id===t.run && equal(inputs.scope,scope) && snapshot.id===run.input_snapshot_id
    && snapshot.files.some(f=>f.size_bytes>0)
    && new Set(snapshot.files.map(f=>f.file_object_id)).size===snapshot.files.length);
  const originals=[];
  for(const file of snapshot.files) {
    const fields=await content(await get(history+'/inputs/'+file.file_object_id+'/content'),file);
    originals.push([...fields,file.filename]);
  }
  const {artifacts}=await json(await get(history+'/artifacts'),'ArtifactList');
  const probe=artifacts.find(f=>f.id===t.artifact);
  check(probe && probe.file.size_bytes>0 && probe.file.size_bytes<=8*1024*1024
    && new Set(artifacts.map(f=>f.id)).size===artifacts.length);
  const results=[];
  for(const f of artifacts) {
    check(f.state==='ready' && equal(f.scope,scope) && f.owner.kind==='agent_attempt' && f.owner.run_id===t.run);
    const fields=await content(await get(project+'/artifacts/'+f.id+'/content'),f.file);
    results.push([f.id,f.owner.attempt_id,...fields,f.display_name]);
  }
  const filesSha256=sha(JSON.stringify([t.organization,t.project,t.run,snapshot.id,originals,results]));
  return {run:t.run,session:run.session_id,replySha256,artifact:probe.id,bytes:probe.file.size_bytes,
    fileSha256:probe.file.sha256,filesSha256,inputs:originals.length,artifacts:results.length};
}

export async function capture(t,{login,request=fetch,now=Date.now}) {
  check(id(t.artifact));
  const {get}=await connect(t,t.platform,t.revision,{login,request,now});
  return inspectTask(get,t);
}

export async function verify(dir,seal,a,t,impact,{login,request=fetch,now=Date.now,wait=delay}) {
  privatePath(dir,true);
  let stage='authority',last=now();
  const stages={};
  function mark(name) {
    const time=now();
    check(time>=last);
    last=time;
    stages[name]=new Date(time).toISOString();
  }
  try {
    check(digest(seal) && !saved(dir,'report'));
    const d=read(join(dir,'declaration.json'),seal);
    checkDeclaration(d,last);
    target(d,a,t,impact,last);
    const r=d.receipt;
    const project='/v1/organizations/'+t.organization+'/projects/'+t.project;
    const experiments=project+'/experiments',path=experiments+'/'+d.experiment;
    stage='login';
    const {call,get,expiresAt}=await connect(t,r.platform,r.revision,{login,request,now},d.experiment);
    mark(stage);
    stage='history';
    const proof=await inspectTask(get,t,(session,replySha256)=>{
      check(session===t.session && replySha256===t.replySha256);
      mark(stage);
      stage='file';
    });
    check(proof.filesSha256===t.filesSha256 && proof.bytes===t.bytes && proof.fileSha256===t.fileSha256);
    mark(stage);

    stage='plan';
    const draft={experiment_id:d.experiment,dataset_id:t.dataset,session_ids:[t.root],repetitions:1,
      concurrency:1,purpose:'exploratory',require_approval:false,max_runs:1,max_spend:t.maxSpend,estimate:null};
    check(contractValidator('ExperimentDraft')(draft));
    const binding=sha(JSON.stringify({seal,generation:a.generation,target:t}));
    const prior=saved(dir,'plan');
    if(prior) check(prior.binding===binding && digest(prior.sha256));
    else {
      const m=await call(experiments+'/preview','ExperimentManifest',draft,'preview');
      checkPlan(m,draft,t);
      pin(dir,'plan',{binding,sha256:m.sha256});
    }
    const {sha256}=saved(dir,'plan');
    check(digest(sha256));
    stage='submit';
    const exp=await call(experiments,'Experiment',{draft,sha256},'create');
    check(exp.manifest.sha256===sha256 && timestamp(exp.created_at)>=timestamp(a.preparedAt));
    checkPlan(exp.manifest,draft,t);
    const execution=path+'/execution';
    const progress=async body=>{
      const p=await call(execution,'ExperimentProgress',body,'start');
      check(p.experiment_id===d.experiment && p.sha256===sha256 && p.items.length===1 && p.items[0].ordinal===1);
      return p;
    };
    let command=saved(dir,'start');
    let p=await progress();
    if(!command) {
      check(p.state==='planned' && p.can_control);
      command={action:'start',sha256,revision:p.revision};
      pin(dir,'start',command);
    }
    check(contractValidator('ExperimentCommand')(command) && command.action==='start' && command.sha256===sha256);
    if(p.state==='planned') p=await progress(command);
    check(['running','finished'].includes(p.state));
    mark(stage);
    stage='run';
    const deadline=Math.min(last+900000,expiresAt);
    for(;;) {
      const item=p.items[0];
      check(['running','finished'].includes(p.state) && !item.retry && !item.judge
        && !['failed','cancelled','incompatible','reconciling'].includes(item.state));
      if(item.state==='succeeded') {
        check(item.run_id && item.run_id!==t.run && item.attempt_id && item.session_id && item.session_id!==t.root);
        if(stage==='run') {
          pin(dir,'run',{run:item.run_id,attempt:item.attempt_id});
          mark(stage);
          stage='score';
        }
        check(equal(saved(dir,'run'),{run:item.run_id,attempt:item.attempt_id}));
        const grade=item.verification;
        if(grade && !['pending','running'].includes(grade.state)) {
          check(p.state==='finished' && grade.state==='passed');
          const archive=await call(path+'/evidence/'+grade.id,'VerificationArchive');
          const result=score(archive,item,exp.manifest,t,exp.created_at);
          mark(stage);
          const rpoMs=timestamp(d.fault)-timestamp(r.started),rtoMs=last-timestamp(d.declared);
          const report={businessVerified:true,seal,point:r.point,snapshot:r.snapshot,platform:r.platform,
            epoch:t.epoch,generation:a.generation,started:r.started,fault:d.fault,declared:d.declared,stages,
            history:t.run,replySha256:t.replySha256,artifact:t.artifact,fileSha256:t.fileSha256,
            filesSha256:proof.filesSha256,inputs:proof.inputs,artifacts:proof.artifacts,
            deployment:t.deployment,experiment:d.experiment,manifest:sha256,...result,
            impact:{inventorySha256:impact.inventorySha256,affected:impact.affected,
              firstMissing:impact.firstMissing,lastMissing:impact.lastMissing},
            rpoMs,rtoMs,timeTargetsMet:rpoMs<=900000 && rtoMs<=14400000};
          pin(dir,'report',report);
          return report;
        }
      }
      check(now()+2000<deadline);
      await wait(2000);
      p=await progress();
    }
  } catch {
    const failure={businessVerified:false,stage,stages,observed:new Date(now()).toISOString()};
    pin(dir,'failure-'+randomUUID(),failure);
    throw Error(stage);
  }
}

async function login(metadata) {
  const {signIn}=await import('../.state/drill/main/oidc.js');
  return signIn(metadata,async url=>{
    check(process.stderr.isTTY);
    process.stderr.write('请在本机浏览器使用演练账号登录\n'+url+'\n');
  },AbortSignal.timeout(180000),fetch,10098);
}

if(import.meta.main) {
  process.umask(0o077);
  const [action,dir,...args]=process.argv.slice(2);
  try {
    if(action==='capture' && args.length===0) console.log(JSON.stringify(await capture(read(dir),{login})));
    else if(action==='declare' && args.length===2) console.log(declare(dir,read(args[0]),args[1]));
    else if(action==='verify' && args.length===4) {
      const report=await verify(dir,args[0],read(args[1]),read(args[2]),read(args[3]),{login});
      console.log(JSON.stringify({businessVerified:true,timeTargetsMet:report.timeTargetsMet,rpoMs:report.rpoMs,rtoMs:report.rtoMs}));
      if(!report.timeTargetsMet) process.exitCode=2;
    } else throw Error();
  } catch {
    console.error('恢复演练未通过。请核对输入和演练目录内的失败阶段。');
    process.exitCode=1;
  }
}
