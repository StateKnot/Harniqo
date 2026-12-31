// Copy offline application exports only. The migrator never opens a live VM
// disk, follows archive paths or rewrites a running instance's workspace.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => typeof value==='string' && /^[0-9a-f]{64}$/u.test(value);
function check(ok,code='INVALID_WORKSPACE_EXPORT') {
  if (!ok) throw Error(code);
}
async function privateDirectory(path) {
  check(isAbsolute(path) && await realpath(path)===path,'UNSAFE_EXPORT_DIRECTORY');
  const info=await stat(path);
  check(info.isDirectory() && info.uid===process.getuid() && !(info.mode&0o077),'UNSAFE_EXPORT_DIRECTORY');
}
async function syncDirectory(path) {
  const dir=await open(path,constants.O_DIRECTORY|constants.O_RDONLY);
  try { await dir.sync(); } finally { await dir.close(); }
}
async function withFile(path,write,operation) {
  const flags=write ? constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY : constants.O_RDONLY;
  const file=await open(path,flags|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
  try {
    const info=await file.stat({bigint:true});
    check(info.isFile() && info.nlink===1n && info.uid===BigInt(process.getuid()) && !(info.mode&0o077n),'UNSAFE_EXPORT_FILE');
    const result=await operation(file,info);
    if (write) await file.sync();
    else {
      const after=await file.stat({bigint:true});
      check(info.ctimeNs===after.ctimeNs && info.size===after.size,'EXPORT_CHANGED');
    }
    return result;
  } finally { await file.close(); }
}
async function transfer(path,entry,destination) {
  await withFile(path,false,async (file,info)=>{
    check(info.size===BigInt(entry.bytes),'WORKSPACE_SIZE_MISMATCH');
    const sha=createHash('sha256');
    const buffer=Buffer.alloc(1024*1024);
    for (let left=entry.bytes;left>0;) {
      const {bytesRead}=await file.read(buffer,0,Math.min(left,buffer.length));
      check(bytesRead>0,'EXPORT_CHANGED');
      const chunk=buffer.subarray(0,bytesRead);
      sha.update(chunk);
      if (destination) await destination.writeFile(chunk);
      left-=bytesRead;
    }
    check(sha.digest('hex')===entry.sha256,'WORKSPACE_DIGEST_MISMATCH');
  });
}

export async function copyRolloutData(args,loadPlan) {
  const [action,source,target,expected]=args;
  check(args.length===4 && ['backup','restore-copy','expand'].includes(action) && digest(expected),'INVALID_COPY_ARGUMENTS');
  await privateDirectory(source);
  await privateDirectory(dirname(target));
  check(isAbsolute(target) && !target.endsWith('/'),'UNSAFE_EXPORT_DIRECTORY');
  const manifest=action==='backup'?'export.json':action==='expand'?'restored.json':'backup.json';
  const text=await withFile(join(source,manifest),false,async (file,info)=>{
    check(info.size>0n && info.size<=4194304n);
    return file.readFile();
  });
  check(hash(text)===expected,'EXPORT_DIGEST_MISMATCH');
  const doc=JSON.parse(text.toString('utf8'));
  const plan=await loadPlan();
  const ids=validateManifest(doc,plan);
  const native=action==='expand' ? await import('./rollout-export.mjs') : null;
  if (native) check(doc.format_sha256===native.nativeFormat(plan.subject.releases.source),'NATIVE_FORMAT_MISMATCH');
  // A failed copy has no completion manifest. Never reuse a partial directory.
  await mkdir(target,{mode:0o700});
  await syncDirectory(dirname(target));
  for (const entry of doc.files) {
    const name=entry.workspace_id+'.bin';
    if (native) {
      await native.workspaceArchive('unpack',join(source,name),join(target,entry.workspace_id),entry.sha256,String(entry.bytes));
      continue;
    }
    const output=join(target,name);
    await withFile(output,true,file=>transfer(join(source,name),entry,file));
    await transfer(output,entry);
  }
  await syncDirectory(target);
  check(isDeepStrictEqual(await loadPlan(),plan),'EXPORT_PLAN_CHANGED');
  const receipt=action==='backup'?'backup.json':native?'expanded.json':'restored.json';
  const pending=join(target,'.pending');
  await withFile(pending,true,file=>file.writeFile(text));
  await rename(pending,join(target,receipt));
  await syncDirectory(target);
  return {job_id:plan.subject.job_id,action,backup_sha256:expected,workspaces:ids.length};
}

function validateManifest(doc,plan) {
  check(doc?.schema==='harniqo.workspace-export.v1' && doc.consistency===(plan.subject.releases?.source.profile==='workspace_vm'?'filesystem':'application')
    && digest(doc.format_sha256) && isDeepStrictEqual(doc.plan,plan),'EXPORT_PLAN_MISMATCH');
  const ids=[...new Set(plan.sessions.map(s=>s.workspace_id))].sort();
  check(ids.length>0 && Array.isArray(doc.files) && doc.files.length===ids.length);
  for (const [i,item] of doc.files.entries()) {
    check(/^[a-f0-9-]{36}$/u.test(ids[i]) && item?.workspace_id===ids[i] && digest(item.sha256)
      && Number.isSafeInteger(item.bytes) && item.bytes>0);
  }
  return ids;
}

// An approved profile can relocate top-level Hermes state inside HOME.
// Keep this declarative. No operator report can specify SQL, a command,
// credentials, or a path outside the new instance.
export function checkMoves(moves,procedure) {
  check(Array.isArray(moves) && moves.length<=32 && (procedure==='migration' || !moves.length),'INVALID_LAYOUT');
  const used=new Set();
  for (const move of moves) {
    check(move && Object.keys(move).length===2,'INVALID_LAYOUT');
    for (const name of [move.from,move.to]) {
      check(typeof name==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/u.test(name)
        && !['config.yaml','harniqo-note.json','secrets','credentials.json','auth.json'].includes(name)
        && !/-(wal|shm|journal)$/u.test(name) && !used.has(name),'INVALID_LAYOUT');
      used.add(name);
    }
  }
}

// Hash the actual backup before acquiring a publication lock. The target
// host independently re-hashes its private copy before installation.
export async function qualifyTransfer(args,privateText,transaction) {
  const [org,project,dep,job,source,reportPath,expected]=args;
  check(args.length===7 && digest(expected),'INVALID_TRANSFER_ARGUMENTS');
  const raw=await privateText(reportPath,1048576);
  check(hash(raw)===expected,'ROLLOUT_DIGEST_MISMATCH');
  const report=JSON.parse(raw);
  const {nativeFormat}=await import('./rollout-export.mjs');
  const {manageRuntime}=await import('./runtime-catalog.mjs');
  const scope=[org,project,dep,job];
  const load=async client=>(await manageRuntime(client,['plan-backup',...scope])).plan;
  const plan=await transaction(load);
  const {subject}=plan;
  const procedure=subject.rollback_id?'restore':'migration';
  const tested=Date.parse(report?.tested_at);
  check(report?.suite==='harniqo.hermes-layout.v1' && report.result==='passed' && report.procedure===procedure
    && isDeepStrictEqual(report.subject,subject) && digest(report.backup_sha256)
    && ['dedicated','workspace_vm'].includes(subject.releases.source.profile)
    && subject.releases.source.profile===subject.releases.target.profile
    && report.source_format_sha256===nativeFormat(subject.releases.source)
    && report.target_format_sha256===nativeFormat(subject.releases.target)
    && isDeepStrictEqual(report.passed,['backup_restore','native_open','workspace_ownership','session_history','artifact_read'])
    && Number.isFinite(tested) && new Date(tested).toISOString()===report.tested_at && tested<=Date.now(),
    'ROLLOUT_EVIDENCE_MISMATCH');
  checkMoves(report.moves,procedure);
  await privateDirectory(source);
  const bytes=await privateText(join(source,'backup.json'),4194304);
  check(hash(bytes)===report.backup_sha256,'BACKUP_DIGEST_MISMATCH');
  const manifest=JSON.parse(bytes);
  const archived=manifest.plan;
  if (procedure==='migration') check(isDeepStrictEqual(archived,plan),'EXPORT_PLAN_MISMATCH');
  else {
    const prior=archived.subject;
    check(prior.source_id===subject.rollback_id && prior.source_sha256===subject.target_sha256
      && ['organization_id','project_id','deployment_id','platform_epoch'].every(k=>prior[k]===subject[k])
      && isDeepStrictEqual(prior.releases.source,subject.releases.target),'WRONG_RESTORE_SOURCE');
  }
  check(manifest.format_sha256===nativeFormat(archived.subject.releases.source),'NATIVE_FORMAT_MISMATCH');
  validateManifest(manifest,archived);
  const files=[];
  for (const {workspace_id,sha256,bytes} of manifest.files) {
    const entry={workspace_id,sha256,bytes};
    await transfer(join(source,workspace_id+'.bin'),entry);
    files.push(entry);
  }
  const spec={sessions:plan.sessions,archive_revision_id:archived.subject.source_id,files,moves:report.moves,
    origin_job_id:archived.subject.job_id};
  return transaction(async client=>{
    check(isDeepStrictEqual(await load(client),plan),'EXPORT_PLAN_CHANGED');
    const result=await client.query(`INSERT INTO harniqo.rollout_data_checks
      (job_id,source_id,target_sha256,platform_epoch,procedure,report_sha256,subject,backup_sha256,transfer)
      SELECT id,source_id,digest,platform_epoch,$2,$3,$4,$5,$6 FROM harniqo.deployment_rollouts
      WHERE id=$1 AND date_trunc('milliseconds',changed_at)<=$7::timestamptz
      ON CONFLICT (job_id) DO NOTHING RETURNING job_id`,
      [job,procedure,expected,subject,report.backup_sha256,spec,report.tested_at]);
    if (!result.rowCount) {
      const match=await client.query(`SELECT 1 FROM harniqo.rollout_data_checks WHERE
        (job_id,procedure,report_sha256,backup_sha256,transfer)=($1,$2,$3,$4,$5)`,
        [job,procedure,expected,report.backup_sha256,spec]);
      check(match.rowCount,'ROLLOUT_CHECK_CONFLICT');
    }
    return {job_id:job,procedure,report_sha256:expected,backup_sha256:report.backup_sha256,workspaces:files.length};
  });
}