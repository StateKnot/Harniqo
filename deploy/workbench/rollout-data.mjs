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
  check(doc?.schema==='harniqo.workspace-export.v1' && doc.consistency==='application'
    && digest(doc.format_sha256) && isDeepStrictEqual(doc.plan,plan),'EXPORT_PLAN_MISMATCH');
  const ids=[...new Set(plan.sessions.map(s=>s.workspace_id))].sort();
  check(ids.length>0 && Array.isArray(doc.files) && doc.files.length===ids.length);
  for (const [i,item] of doc.files.entries()) {
    check(/^[a-f0-9-]{36}$/u.test(ids[i]) && item?.workspace_id===ids[i] && digest(item.sha256)
      && Number.isSafeInteger(item.bytes) && item.bytes>0);
  }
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
