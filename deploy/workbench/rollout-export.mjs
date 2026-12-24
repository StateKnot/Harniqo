// Run under the same host lock as preparation. The exporting account has
// no DB credentials. The migrator rechecks the whole plan on backup.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { lockIdleJournal } from '../../apps/runner/hermes-connector/journal.ts';
import { lockIdleRuntime } from '../../apps/runner/hermes-connector/persistent.ts';
import { loadProfile, privateDirectory, privateJson, uuid } from './managed-host.mjs';
import { docker, findOwnedContainer, mountpoints, preparationIdentity, storageFacts, writeAtomic } from './managed-materialization.mjs';

const execute=promisify(execFile);
const archive=fileURLToPath(new URL('../../scripts/deploy/workspace_archive.py',import.meta.url));
const hash=v=>createHash('sha256').update(v).digest('hex');
const validId=v=>typeof v==='string' && uuid.test(v);
function requireState(ok) { if (!ok) throw Error('EXPORT_SCOPE_MISMATCH'); }

export function nativeFormat(release) {
  return hash(JSON.stringify(['harniqo.hermes.home-workspace.pax.v1',release.harness_release_id,
    release.adapter_release_id,release.image_digest]));
}

export async function workspaceArchive(action,source,target,...args) {
  const {stdout}=await execute('/usr/bin/python3',['-I','-B',archive,action,source,target,...args],
    {maxBuffer:4096,timeout:3600000});
  return JSON.parse(stdout);
}

async function resolveSource(profile,subject,sessions,effects) {
  const s=sessions[0], release=subject.releases.source;
  const record=await privateJson(join(profile.stateRoot,'operations',s.preparation_id+'.json'));
  const slot=profile.slots.find(item=>item.name===record.slot);
  requireState(record.phase==='installed' && /^[a-f0-9]{48}$/u.test(record.nonce)
    && slot && record.storageRoot===slot.storageRoot && record.networkId===profile.networkId);
  const root=join(slot.storageRoot,'managed-'+record.nonce);
  const folder=join(profile.stateRoot,'instances','managed-'+record.nonce);
  const config=await privateJson(join(folder,'connector.json'));
  const b=config.binding, p=config.configurationProfile;
  requireState(b.organizationId===profile.organizationId && b.projectId===profile.projectId
    && b.executionTargetId===profile.executionTargetId && b.deploymentRevisionId===subject.source_id
    && b.principalId===s.principal_id && b.workspaceId===s.workspace_id && b.runtimeInstanceId===s.runtime_instance_id
    && b.platformEpoch===subject.platform_epoch && p.deploymentId===subject.deployment_id
    && p.configurationSha256===subject.source_sha256 && b.harnessReleaseId===release.harness_release_id
    && p.adapterReleaseId===release.adapter_release_id && config.imageId===release.image_digest
    && config.containerId===record.containerId && config.workspaceDirectory===join(root,'workspace')
    && config.stateDirectory===join(folder,'ledger'));
  const claim={preparation_id:s.preparation_id,configuration_revision_id:b.configurationRevisionId,
    configuration_sha256:p.configurationSha256,option:{image_digest:config.imageId},
    binding:{...b,deploymentId:p.deploymentId}};
  requireState(sessions.some(item=>record.identity===preparationIdentity({...claim,binding:{...claim.binding,
    sessionId:item.session_id,inputSnapshotId:item.input_snapshot_id}},profile.executionTargetId)));
  const idle=async()=>{
    const mounts=await effects.mountpoints();
    const facts=await effects.storageFacts(slot.storageRoot,mounts);
    requireState(facts.device===record.device && facts.inode===record.inode && facts.bytes===BigInt(p.diskMiB)*1048576n
      && !mounts.some(m=>m===root || m.startsWith(root+'/')));
    const current=await findOwnedContainer(claim,record,effects.docker);
    requireState(current && current.id===config.containerId && current.networkMode===record.networkId);
    if (current.running) throw Error('INSTANCE_BUSY');
    const volumes=JSON.parse(await effects.docker('container','inspect','--format','{{json .Mounts}}',current.id));
    for (const [name,destination] of [['home','/data/hermes'],['workspace','/data/workspace']]) {
      requireState(volumes.some(m=>m.Type==='bind' && m.RW && m.Source===join(root,name) && m.Destination===destination));
    }
  };
  return {root,config,idle};
}

async function exportVm(profile,plan,output) {
  const {subject}=plan;
  requireState(subject.releases.source.profile==='workspace_vm' && validId(subject.job_id)
    && isAbsolute(output) && normalize(output)===output && !output.endsWith('/'));
  const format_sha256=nativeFormat(subject.releases.source);
  const input=JSON.stringify({profile,plan,output,format_sha256});
  const result=new Promise((resolve,reject)=>{
    const child=execFile('/usr/bin/python3',['-B','-E','-s','-m','scripts.deploy.workspace_vm_transfer'],{
      cwd:fileURLToPath(new URL('../../',import.meta.url)),maxBuffer:4096,timeout:3600000,
    },(error,stdout)=>error?reject(error):resolve(stdout));
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
  });
  return JSON.parse(await result);
}

export async function exportDedicated(profile,plan,output,effects={docker,mountpoints,storageFacts}) {
  const {subject,sessions}=plan;
  const release=subject.releases.source;
  requireState(profile.kind!=='workspace-vm' && release.profile==='dedicated'
    && subject.organization_id===profile.organizationId && subject.project_id===profile.projectId
    && [subject.job_id,subject.platform_epoch,subject.source_id,subject.deployment_id].every(validId)
    && isAbsolute(output) && normalize(output)===output && !output.endsWith('/')
    && ![profile.stateRoot,profile.referenceDirectory,...profile.slots.map(s=>s.storageRoot)]
      .some(path=>output.startsWith(path+'/')));
  await privateDirectory(profile.stateRoot);
  await privateDirectory(dirname(output));
  const groups=new Map();
  for (const row of sessions) {
    requireState([row.workspace_id,row.session_id,row.runtime_instance_id,row.principal_id,row.input_snapshot_id,row.preparation_id].every(validId));
    if (!groups.has(row.workspace_id)) groups.set(row.workspace_id,[]);
    const members=groups.get(row.workspace_id);
    requireState(!members.length || ['principal_id','runtime_instance_id','preparation_id'].every(k=>members[0][k]===row[k]));
    members.push(row);
  }
  requireState(groups.size>0 && groups.size<=profile.slots.length);
  const locks=[], sources=[], files=[];
  try {
    for (const workspace_id of [...groups.keys()].sort()) {
      const source=await resolveSource(profile,subject,groups.get(workspace_id),effects);
      locks.push(lockIdleJournal(source.config.stateDirectory));
      locks.push(await lockIdleRuntime(source.config));
      await source.idle();
      sources.push({...source,workspace_id});
    }
    await mkdir(output,{mode:0o700});
    const parent=await open(dirname(output),'r');
    try { await parent.sync(); } finally { await parent.close(); }
    for (const {workspace_id,root} of sources) {
      const result=await workspaceArchive('pack',root,join(output,workspace_id+'.bin'));
      files.push({workspace_id,bytes:result.bytes,sha256:result.sha256});
    }
    for (const source of sources) await source.idle();
    const format_sha256=nativeFormat(release);
    const text=JSON.stringify({schema:'harniqo.workspace-export.v1',consistency:'application',plan,format_sha256,files});
    requireState(Buffer.byteLength(text)<=4194304);
    await writeAtomic(join(output,'export.json'),text);
    return {job_id:subject.job_id,workspaces:groups.size,export_sha256:hash(text),format_sha256};
  } finally { for (const releaseLock of locks.reverse()) releaseLock(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  process.umask(0o077);
  try {
    const [profilePath,planPath,output]=process.argv.slice(2);
    requireState(process.argv.length===5 && process.platform==='linux' && process.getuid()!==0);
    const profile=await loadProfile(profilePath);
    await privateDirectory(profile.stateRoot);
    // flock(1) and the parent share the same open file description.
    // The lock survives the helper's exit until the parent closes it.
    const lock=await open(profile.stateRoot,'r');
    try {
      const child=spawn('/usr/bin/flock',['--exclusive','--nonblock','3'],{stdio:['ignore','ignore','ignore',lock.fd]});
      const status=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
      requireState(status===0);
      const {plan}=await privateJson(planPath,4194304);
      const result=await (profile.kind==='workspace-vm'?exportVm:exportDedicated)(profile,plan,output);
      console.log(JSON.stringify({ok:true,...result}));
    } finally { await lock.close(); }
  } catch {
    console.error('Offline export failed. Check the job plan, private paths, connector locks, stopped instances and storage.');
    process.exitCode=1;
  }
}
