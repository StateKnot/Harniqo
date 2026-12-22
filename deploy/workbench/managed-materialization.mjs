import { execFile } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, statfs } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { loadHermesConnector } from '../../apps/control-plane/workbench-connector/index.ts';
import { hostError, privateDirectory, privateJson, uuid } from './managed-host.mjs';
import { validateConfigurationOption } from './configuration-option.mjs';
import { gatewayEnvironment, memoryBinding, modelFileName, verifyMaterialization, verifySkillDocuments } from '../../apps/runner/hermes-connector/configuration.ts';
import { initializeConnectorState } from '../../apps/runner/hermes-connector/journal.ts';
import { initializePersistentDockerState } from '../../apps/runner/hermes-connector/persistent.ts';

const execute = promisify(execFile);
const entry = fileURLToPath(new URL('../../apps/runner/hermes-connector/main.ts', import.meta.url));
const conflict = () => hostError('resource_conflict');
const checksum = value => createHash('sha256').update(value).digest('hex');
const absent = async path => { try { await lstat(path); return false; } catch (e) { if(e.code==='ENOENT') return true; throw e; } };
const syncDirectory = async dir => { const file=await open(dir,'r'); try { await file.sync(); } finally { await file.close(); } };

export async function writeAtomic(path, data) {
  const tmp=path+'.writing-'+randomBytes(10).toString('hex');
  const file=await open(tmp,'wx',0o600);
  try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
  await rename(tmp,path);
  await syncDirectory(dirname(path));
}
async function ensurePrivateDir(path) {
  if (await absent(path)) { await mkdir(path,{mode:0o700}); await syncDirectory(dirname(path)); }
  return privateDirectory(path);
}
const inspectIds = ['organizationId','projectId','deploymentId','deploymentRevisionId','principalId','sessionId','workspaceId','runtimeInstanceId','inputSnapshotId','platformEpoch'];
export function projections(p,c) {
  const b=c?.binding, o=c?.option;
  try { validateConfigurationOption(o); verifySkillDocuments(o.skills,c.skill_documents); } catch { throw hostError('configuration_unavailable'); }
  if (!b || ![c.preparation_id,c.configuration_revision_id,...inspectIds.map(key=>b[key])].every(id=>typeof id==='string' && uuid.test(id))
      || !/^[a-f0-9]{64}$/u.test(c.configuration_sha256) || b.organizationId!==p.organizationId || b.projectId!==p.projectId ||
      o.execution_target_id!==p.executionTargetId) throw hostError('configuration_unavailable');
  const limits=o.limits;
  if (limits.vcpus < 1 || limits.vcpus > 128 || limits.memory_mib < 256 || limits.memory_mib > 1048576 ||
      limits.disk_mib < 1024 || limits.disk_mib > 10485760 || limits.max_output_bytes < 1 || limits.max_output_bytes > 1099511627776)
    throw hostError('configuration_unavailable');
  const binding={organizationId:b.organizationId,projectId:b.projectId,principalId:b.principalId,workspaceId:b.workspaceId,
    executionTargetId:o.execution_target_id,deploymentRevisionId:b.deploymentRevisionId,configurationRevisionId:c.configuration_revision_id,
    budgetPolicyId:o.budget_policy_id,runtimeInstanceId:b.runtimeInstanceId,harnessReleaseId:o.harness_release_id,
    platformEpoch:b.platformEpoch,instanceGeneration:1};
  const configurationProfile={deploymentId:b.deploymentId,optionId:o.option_id,endpointRef:o.endpoint_ref,secretRef:o.secret_ref,
    ...(o.mcp ? {mcp:o.mcp} : {}), ...(o.memory_policy ? {memoryPolicy:o.memory_policy} : {}),
    ...(o.tool_policy ? {toolPolicy:o.tool_policy} : {}), ...(o.skills ? {skills:o.skills} : {}),
    adapterReleaseId:o.adapter_release_id,diskMiB:limits.disk_mib,maxOutputBytes:limits.max_output_bytes,
    configurationSha256:c.configuration_sha256,referenceDirectory:p.referenceDirectory};
  return {binding,configurationProfile};
}

async function command(binary,args) {
  // No shell and no daemon/child stdout or stderr enters a diagnostic.
  return (await execute(binary,args,{timeout:20000,maxBuffer:65536,encoding:'utf8'})).stdout.trim();
}
export const docker=(...args)=>command('/usr/bin/docker',['--host','unix:///var/run/docker.sock',...args]);
const systemctl=(...args)=>command('/usr/bin/systemctl',['--user',...args]);
const quoteUnit=v=>'"'+v.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%')+'"';

// Select a genuine bounded mount. If the operator's device is not mounted after a reboot,
// never allocate workspace data on the host filesystem below its mountpoint.
export async function storageFacts(path, mounts) {
  const stat=await privateDirectory(path);
  if (!mounts.includes(path)) throw hostError('configuration_unavailable');
  const fs=await statfs(path,{bigint:true});
  const [fsid,majorMinor]=await Promise.all(['UUID','MAJ:MIN'].map(field=>
    command('/usr/bin/findmnt',['--noheadings','--raw','--output',field,'--mountpoint',path])));
  if (!uuid.test(fsid.toLowerCase()) || !/^[0-9]+:[0-9]+$/u.test(majorMinor)) throw hostError('configuration_unavailable');
  const sectors=(await readFile('/sys/dev/block/'+majorMinor+'/size','utf8')).trim();
  if (!/^[1-9][0-9]*$/u.test(sectors)) throw hostError('configuration_unavailable');
  return {device:fsid.toLowerCase(),inode:String(stat.ino),capacity:fs.blocks*fs.bsize,bytes:BigInt(sectors)*512n};
}
export async function mountpoints() {
  return (await readFile('/proc/self/mountinfo','utf8')).trimEnd().split('\n')
    .map(line=>line.split(' ')[4].replace(/\\([0-7]{3})/gu,(_,v)=>String.fromCharCode(parseInt(v,8))));
}
async function chooseSlot(profile,dir,limit,mounts,storageFacts) {
  const busy=new Set();
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.json')) continue;
    const record=await privateJson(join(dir,name));
    if (record.phase!=='cleaned') busy.add(record.slot);
  }
  for (const slot of profile.slots) {
    if (busy.has(slot.name)) continue;
    const facts=await storageFacts(slot.storageRoot,mounts);
    if (facts.bytes===BigInt(limit)*1048576n && facts.capacity<=facts.bytes && facts.capacity>0n)
      return {slot,device:facts.device,inode:facts.inode};
  }
  throw hostError('capacity_unavailable');
}
const mountArg=(src,dst,ro=false)=>{
  const field=('src='+src).replaceAll('"','""');
  return 'type=bind,"'+field+'",dst='+dst+(ro?',readonly':'');
};
export function dockerCreateArgs({claim:c,p,slot,root,folder,nonce,workspaceGateway=false}) {
  const o=c.option,b=c.binding,lim=o.limits;
  return ['container','create','--pull','never','--name','harniqo-'+b.runtimeInstanceId,'--restart','no',
    '--network',p.networkId,'--user',process.getuid()+':'+process.getgid(),'--read-only','--init','--cap-drop','ALL',
    '--security-opt','no-new-privileges','--pids-limit','128','--ipc','private','--cpus',String(lim.vcpus),
    '--memory',lim.memory_mib+'m','--memory-swap',lim.memory_mib+'m','--log-driver','local',
    '--log-opt','max-size=10m','--log-opt','max-file=2','--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    '--publish','127.0.0.1:'+slot.nativePort+':8642',
    ...Object.entries({'organization-id':b.organizationId,'project-id':b.projectId,'workspace-id':b.workspaceId,
      'runtime-instance-id':b.runtimeInstanceId,'preparation-id':c.preparation_id,'owner':nonce,'file-protocol':'1'})
      .flatMap(([k,v])=>['--label','org.harniqo.'+k+'='+v]),
    '--mount',mountArg(join(root,'workspace'),'/data/workspace'),'--mount',mountArg(join(root,'home'),'/data/hermes'),
    '--mount',mountArg(join(p.referenceDirectory,'secrets',o.secret_ref),'/run/secrets/model-api-key',true),
    '--mount',mountArg(join(p.referenceDirectory,'endpoints',o.endpoint_ref,modelFileName(o.option_id,o.memory_policy,b.workspaceId)),'/run/config/model.json',true),
    ...(workspaceGateway ? ['--mount',mountArg(join(p.referenceDirectory,'gateway-ca.pem'),'/run/config/gateway-ca.pem',true),
      ...gatewayEnvironment.flatMap(value=>['--env',value])] : []),
    '--mount',mountArg(join(folder,'native.token'),'/run/secrets/api-token',true),o.image_digest];
}
export async function findOwnedContainer(c,record,docker) {
  const name='harniqo-'+c.binding.runtimeInstanceId;
  const id=await docker('container','ls','-a','--no-trunc','--filter','name=^/'+name+'$','--format','{{.ID}}');
  if (!id) return;
  if (!/^[0-9a-f]{64}$/u.test(id) || (record.containerId && record.containerId!==id)) throw conflict();
  const raw=await docker('container','inspect','--format','{{json .Config.Labels}}\n{{.Image}}\n{{.State.Running}}\n{{.State.Pid}}\n{{.Name}}\n{{.HostConfig.NetworkMode}}\n{{json .NetworkSettings.Networks}}',id);
  const [labels,image,running,pid,actualName,networkMode,networks]=raw.split('\n');
  const tags=JSON.parse(labels);
  if (actualName!=='/'+name || image!==c.option.image_digest || tags['org.harniqo.owner']!==record.nonce ||
      tags['org.harniqo.preparation-id']!==c.preparation_id || tags['org.harniqo.workspace-id']!==c.binding.workspaceId ||
      tags['org.harniqo.runtime-instance-id']!==c.binding.runtimeInstanceId) throw conflict();
  return {id,running:running!=='false' || pid!=='0',networkMode,networks: Object.values(JSON.parse(networks) ?? {})};
}

function serviceFile(config) {
  return ['[Unit]','Description=Managed Harniqo Hermes connector','After=docker.service','[Service]','Type=simple',
    'Environment='+quoteUnit('HARNIQO_CONNECTOR_FILE='+config),'ExecStart='+quoteUnit(process.execPath).replaceAll('$',()=> '$$')+' '+quoteUnit(entry).replaceAll('$',()=> '$$'),
    'Restart=on-failure','RestartSec=2','UMask=0077','NoNewPrivileges=true','KillMode=process','TimeoutStopSec=40',
    '[Install]','WantedBy=default.target',''].join('\n');
}
async function unitPath(name,systemctl) {
  // systemctl show returns exit 4 for a unit which does not exist.
  try {
    const path=await systemctl('show','-p','FragmentPath','--value',name);
    return path ? await realpath(path).catch(e=>{if(e.code==='ENOENT') return path; throw e;}) : '';
  }
  catch (e) { if(e.code===4) return ''; throw e; }
}

async function privateText(path) {
  if (await realpath(path)!==path) throw hostError('configuration_unavailable');
  const file=await open(path,'r');
  try { const s=await file.stat();
    if (!s.isFile() || s.nlink!==1 || s.uid!==process.getuid() || s.mode & 0o077 || !s.size || s.size>8192)
      throw hostError('configuration_unavailable');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

async function modelFile(p,c) {
  const dir=join(p.referenceDirectory,'endpoints',c.option.endpoint_ref);
  await privateDirectory(dir);
  const base=(await privateText(join(dir,'base-url'))).trim();
  const url=new URL(base);
  if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash) throw hostError('configuration_unavailable');
  const path=join(dir,modelFileName(c.option.option_id,c.option.memory_policy,c.binding.workspaceId));
  if (await absent(path)) {
    const staging=join(dir,'.model-'+randomBytes(12).toString('hex'));
    const file=await open(staging,'wx',0o600);
    try { await file.writeFile(JSON.stringify({base_url:base,model:c.option.model,tool_policy:c.option.tool_policy,
      memory:memoryBinding(c.option.memory_policy,c.binding),skills:c.skill_documents})); await file.sync(); }
    finally { await file.close(); }
    // The approved operator profile owns this directory. Only the prepared model file
    // may be created here. A competing host never overwrites an existing version.
    try { await link(staging,path); } catch (e) { if (e.code!=='EEXIST') throw e; }
    finally { await rm(staging); }
    await syncDirectory(dir);
  }
  return path;
}

export async function initializeHermesWorkspace(folder,root,installed) {
  const token=join(folder,'native.token'), ledger=join(folder,'ledger');
  for (const path of [folder,root,join(root,'home'),join(root,'workspace')]) {
    if (installed) await privateDirectory(path);
    else await ensurePrivateDir(path);
  }
  if (await absent(token)) {
    if(installed) throw conflict();
    await writeAtomic(token,randomBytes(48).toString('base64url'));
  }
  if (await absent(ledger)) {
    if(installed) throw conflict();
    const temp=await mkdtemp(join(folder,'ledger-new-'));
    initializeConnectorState(temp);
    initializePersistentDockerState(temp);
    await rename(temp,ledger);
    await syncDirectory(folder);
  }
}
function connectorIdentity(p,s,c,receipt,folder,root,prepared) {
  const workerTarget={binding:prepared.binding,origin:'https://127.0.0.1:'+s.connectorPort,
    caFile:p.caFile,certFile:p.controllerCertFile,keyFile:p.controllerKeyFile};
  return {workerTarget,config:{...prepared,containerId:receipt.containerId,imageId:c.option.image_digest,
    runDeadlineMs:c.option.limits.wall_time_seconds*1000,nativeOrigin:'http://127.0.0.1:'+s.nativePort,
    nativeTokenFile:join(folder,'native.token'),workspaceDirectory:join(root,'workspace'),stateDirectory:join(folder,'ledger'),
    host:'127.0.0.1',port:s.connectorPort,tls:{caFile:p.caFile,keyFile:s.serverKeyFile,certFile:s.serverCertFile}}};
}
async function removeOwnedTree(path,mounts) {
  if (await absent(path)) return;
  await privateDirectory(path);
  if (mounts.some(m=>m===path || m.startsWith(path+'/'))) throw conflict();
  await rm(path,{recursive:true}); await syncDirectory(dirname(path));
}
// Only the preparer writes the top level of this slot. HOME and Workspace
// are the two separate container mounts. Publish the pair in one rename.
export async function installWorkspace(p,c,root,mounts,prepared,created) {
  const spec=c.installation, a=spec.archive;
  const {checkMoves}=await import('./rollout-data.mjs');
  checkMoves(spec.moves,spec.procedure);
  if (!['migration','restore'].includes(spec.procedure) || !uuid.test(spec.job_id)
      || !uuid.test(a.workspace_id) || !uuid.test(spec.source_revision_id)
      || ![spec.backup_sha256,spec.report_sha256,a.sha256].every(v=>typeof v==='string' && /^[0-9a-f]{64}$/u.test(v))
      || spec.preparation_id!==c.preparation_id || spec.principal_id!==c.binding.principalId
      || spec.workspace_id!==c.binding.workspaceId || spec.target_sha256!==c.configuration_sha256
      || a.workspace_id===spec.workspace_id || !Number.isSafeInteger(a.bytes) || a.bytes<1) throw conflict();
  const marker='installation.json';
  if (!await absent(root)) {
    await privateDirectory(root);
    if (!isDeepStrictEqual(await privateJson(join(root,marker)),spec)) throw conflict();
    return;
  }
  if (created) throw conflict();
  const staging=root+'.restoring';
  await removeOwnedTree(staging,mounts);
  const {workspaceArchive}=await import('./rollout-export.mjs');
  const archive=join(p.stateRoot,'transfers',spec.backup_sha256,a.workspace_id+'.bin');
  if ((await lstat(archive)).size!==a.bytes) throw conflict();
  await workspaceArchive('unpack',archive,staging,a.sha256,String(c.option.limits.disk_mib*1048576));
  const home=join(staging,'home');
  for (const move of spec.moves) {
    // Relocate a SQLite family together. No overwrite and no shell hooks.
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const src=join(home,move.from+suffix), dst=join(home,move.to+suffix);
      if (!await absent(dst)) throw conflict();
      if (suffix && await absent(src)) continue;
      await rename(src,dst);
    }
  }
  // The entrypoint regenerates config.yaml from the newly approved option.
  const config=join(home,'config.yaml');
  if (!await absent(config)) await rm(config);
  const note=join(home,'harniqo-note.json');
  if (!await absent(note)) {
    const previous=await privateJson(note);
    const original=memoryBinding('workspace',{...prepared.binding,workspaceId:a.workspace_id,
      deploymentRevisionId:spec.source_revision_id});
    if (previous.scope!==original.scope) throw conflict();
    const current=memoryBinding(c.option.memory_policy,prepared.binding);
    if (current?.mode==='workspace') await writeAtomic(note,JSON.stringify({...previous,scope:current.scope}));
    else await rm(note);
  }
  await syncDirectory(home);
  await writeAtomic(join(staging,marker),JSON.stringify(spec));
  await rename(staging,root);
  await syncDirectory(dirname(root));
}

export async function attestTarget(target,sha,client,deadline=15000) {
  const signal=AbortSignal.timeout(deadline);
  while (!signal.aborted) {
    let status;
    try { status=await client.ready(AbortSignal.any([signal,AbortSignal.timeout(2000)])); }
    catch { /* The connector may still be opening TLS and its ledgers. */ }
    if (status) {
      if (!isDeepStrictEqual(status.binding,target.binding) || (status.ready && status.configurationSha256!==sha))
        throw conflict();
      if (status.ready) return;
    }
    try { await delay(250,undefined,{signal}); } catch { break; }
  }
  throw hostError('host_unavailable');
}
export async function runManagedHost(action,p,c) {
  if (process.platform!=='linux' || !process.getuid()) throw hostError('host_unavailable');
  return reconcileManagedHost(action,p,c,{docker,systemctl,mountpoints,storageFacts,loadConnector:loadHermesConnector});
}

export function preparationIdentity(c,executionTargetId) {
  return checksum(JSON.stringify([c.preparation_id,...inspectIds.map(k=>c.binding[k]),c.configuration_revision_id,c.configuration_sha256,executionTargetId]));
}

// Host effects stay at the boundary. Durable ownership, connector config, ledgers
// and reconciliation run through the same path in development and on the host.
export async function reconcileManagedHost(action,p,c,{docker,systemctl,mountpoints,storageFacts,loadConnector}) {
  const prepared=projections(p,c), b=prepared.binding;
  const state=p.stateRoot;
  await privateDirectory(state);
  const records=join(state,'operations'), tombstones=join(state,'cleaned'), objects=join(state,'instances');
  await ensurePrivateDir(records); await ensurePrivateDir(tombstones); await ensurePrivateDir(objects);
  const path=join(records,c.preparation_id+'.json');
  const identity=preparationIdentity(c,b.executionTargetId);
  const tomb=join(tombstones,c.preparation_id+'.json');
  if (!await absent(tomb)) {
    if ((await privateJson(tomb)).identity!==identity || action!=='cleanup') throw conflict();
    return;
  }
  let r=(await absent(path)) ? undefined : await privateJson(path);
  if (r && r.identity!==identity) throw conflict();
  const persist=async()=>writeAtomic(path,JSON.stringify(r));
  if (action==='cleanup' && !r) {
    await writeAtomic(tomb,JSON.stringify({identity})); return;
  }
  if (action==='prepare' && ['cleaning','cleaned'].includes(r?.phase)) throw conflict();
  const mounts=await mountpoints();
  if (!r) {
    const {slot,device,inode}=await chooseSlot(p,records,c.option.limits.disk_mib,mounts,storageFacts);
    r={identity,...(c.installation?{installation:c.installation}:{}),phase:'preparing',nonce:randomBytes(24).toString('hex'),slot:slot.name,
      storageRoot:slot.storageRoot,device,inode,networkId:p.networkId,nativePort:slot.nativePort,connectorPort:slot.connectorPort};
    await persist();
  }
  const slot=p.slots.find(s=>s.name===r.slot);
  if (!slot || slot.storageRoot!==r.storageRoot || r.nativePort!==slot.nativePort || r.connectorPort!==slot.connectorPort) throw conflict();
  const facts=await storageFacts(slot.storageRoot,mounts);
  if(facts.device!==r.device || facts.inode!==r.inode ||
      facts.bytes!==BigInt(c.option.limits.disk_mib)*1048576n) throw conflict();
  const root=join(slot.storageRoot,'managed-'+r.nonce), folder=join(objects,'managed-'+r.nonce);
  const unit='harniqo-managed-'+r.nonce+'.service', unitFile=join(folder,unit);
  const unitSource=await unitPath(unit,systemctl);
  if (unitSource && unitSource!==unitFile) throw conflict();
  let found=await findOwnedContainer(c,r,docker);
  if (action==='cleanup') {
    if (found?.running) throw hostError('instance_busy');
    r.phase='cleaning'; await persist();
    if (unitSource) {
      await systemctl('stop',unit);
      await systemctl('disable',unit);
    }
    // Re-read after stopping the only connector. A writer which started during
    // the preceding checks must finish under its original deadline authority.
    found=await findOwnedContainer(c,r,docker);
    if (found?.running) throw hostError('instance_busy');
    if (found) await docker('container','rm',found.id);
    if (r.installation) await removeOwnedTree(root+'.restoring',mounts);
    await removeOwnedTree(root,mounts);
    await removeOwnedTree(folder,mounts);
    await systemctl('daemon-reload');
    // One atomic rename both releases the slot and records a permanent fence.
    await rename(path,tomb); await syncDirectory(tombstones); await syncDirectory(records); return;
  }
  if (p.networkId!==r.networkId) throw conflict();
  const installed=r.phase==='installed';
  if (r.containerId && !found) throw conflict();
  if (!isDeepStrictEqual(r.installation,c.installation)) throw conflict();
  if (c.installation) await installWorkspace(p,c,root,mounts,prepared,installed || !!found);
  await initializeHermesWorkspace(folder,root,installed);
  const opt=c.option,limits=opt.limits;
  try {
    await privateDirectory(p.referenceDirectory);
    const model=await modelFile(p,c);
    const paths={nativeTokenFile:join(folder,'native.token'),workspaceDirectory:join(root,'workspace')};
    const mounts=[{Type:'bind',RW:false,Destination:'/run/secrets/api-token',Source:paths.nativeTokenFile},
      {Type:'bind',RW:false,Destination:'/run/config/model.json',Source:model},
      {Type:'bind',RW:false,Destination:'/run/secrets/model-api-key',Source:join(p.referenceDirectory,'secrets',opt.secret_ref)},
      {Type:'bind',RW:true,Destination:'/data/workspace',Source:join(root,'workspace')},
      {Type:'bind',RW:true,Destination:'/data/hermes',Source:join(root,'home')}];
    // Preflight operator references, capacity and immutable digest before allocating.
    // Readiness itself is reported only by the authenticated worker inspecting Docker.
    await verifyMaterialization(prepared.configurationProfile,b,{mounts,image:opt.image_digest,nanoCpus:limits.vcpus*1e9,
      memory:limits.memory_mib*1048576,swap:limits.memory_mib*1048576,running:false},limits.wall_time_seconds*1000,paths);
  } catch { throw hostError('configuration_unavailable'); }
  if (!found) {
    await docker(...dockerCreateArgs({claim:c,p,slot,root,folder,nonce:r.nonce}));
    found=await findOwnedContainer(c,r,docker);
    if (!found || found.running) throw conflict();
  }
  if (found.networkMode!==r.networkId || found.networks.length>1 ||
      found.networks.some(net=>net.NetworkID && net.NetworkID!==r.networkId)) throw conflict();
  if (!r.containerId) { r.containerId=found.id; await persist(); }
  const {workerTarget,config}=connectorIdentity(p,slot,c,r,folder,root,prepared);
  config.controllerFingerprint256=new X509Certificate(await readFile(p.controllerCertFile)).fingerprint256;
  const configFile=join(folder,'connector.json');
  const unitText=serviceFile(configFile);
  if (installed) {
    if (!isDeepStrictEqual(await privateJson(configFile),config) || await readFile(unitFile,'utf8')!==unitText) throw conflict();
  } else {
    await writeAtomic(configFile,JSON.stringify(config));
    await writeAtomic(unitFile,unitText);
    r.phase='installed'; await persist();
  }
  // --now is idempotent for an already-running service, including when an
  // authorized Run is in flight after a daemon restart.
  await systemctl('enable','--now',unitFile);
  if (await unitPath(unit,systemctl)!==unitFile || await systemctl('is-active',unit)!=='active') throw hostError('host_unavailable');
  await attestTarget(workerTarget,c.configuration_sha256,await loadConnector(workerTarget));
  return c.installation ? {target:workerTarget,installation:r.installation} : workerTarget;
}
