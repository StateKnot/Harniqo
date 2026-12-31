import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, readFile, statfs } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readServiceFile } from '../../apps/control-plane/runner-registration/authority.ts';
import { configurationDigest, memoryBinding, modelFileName, parseMaterialization, verifySkillDocuments } from '../../apps/runner/hermes-connector/configuration.ts';
import { parseAssignmentIdentity } from '../../apps/control-plane/workbench-connector/protocol.ts';
import { privateDirectory, privateJson, uuid } from '../workbench/managed-host.mjs';
import { docker, dockerCreateArgs, findOwnedContainer, initializeHermesWorkspace, writeAtomic } from '../workbench/managed-materialization.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const validPort = value => Number.isInteger(value) && value>=10000 && value<=10100 && value!==10023;
const conflict = () => Error('workspace_guest_identity_changed');
const only = (value, names) => value && Object.keys(value).length===names.length && names.every(k=>Object.hasOwn(value,k));

export function guestPlan(spec, referenceDirectory) {
  const { resourceId, network:n, model, modelPath, profile }=spec;
  const { binding:b, imageId, runDeadlineMs }=profile;
  if (!only(spec,['resourceId','network','model','modelPath','adapterSha256','profile',...(profile.configurationProfile.skills ? ['skillDocuments'] : [])])
    || !only(profile,['binding','imageId','runDeadlineMs','configurationProfile'])
    || !only(n,['guest_ip','gateway_ip','connector_port','model_port'])
    || Object.hasOwn(profile.configurationProfile,'referenceDirectory') || Object.keys(b).length!==12
    || !/^[a-f0-9]{64}$/u.test(spec.adapterSha256)) throw conflict();
  const p=parseMaterialization({...profile.configurationProfile,referenceDirectory});
  verifySkillDocuments(p.skills,spec.skillDocuments);
  const guest=n.guest_ip.split('.').map(Number), gateway=n.gateway_ip.split('.').map(Number);
  if (!uuid.test(resourceId) || !isIPv4(n.guest_ip) || !isIPv4(n.gateway_ip)
    || !/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/u.test(n.guest_ip)
    || !guest.slice(0,3).every((x,i)=>x===gateway[i]) || (guest[3]^gateway[3])!==3 || ![1,2].includes(guest[3]%4)
    || ![n.connector_port,n.model_port].every(validPort)
    || !/^\/(?:[a-zA-Z0-9_-]+\/)*v1$/u.test(modelPath)
    || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/u.test(model) || model.includes('://')
    || !/^sha256:[a-f0-9]{64}$/u.test(imageId) || p.diskMiB!==8192
    || !Number.isSafeInteger(runDeadlineMs) || runDeadlineMs%1000 || runDeadlineMs<1000 || runDeadlineMs>120000) throw conflict();
  parseAssignmentIdentity({...b,runId:resourceId,commandId:resourceId,attemptId:resourceId,
    nativeSessionId:'validation',leaseGeneration:1,inputSnapshotId:resourceId});
  const limit={vcpus:1,memory_mib:1024,disk_mib:p.diskMiB,wall_time_seconds:runDeadlineMs/1000,max_output_bytes:p.maxOutputBytes};
  const digest=configurationDigest(p,b,imageId,model,limit.vcpus,limit.memory_mib,limit.wall_time_seconds);
  if (digest!==p.configurationSha256) throw conflict();
  const claim={preparation_id:resourceId,binding:b,option:{limits:limit,image_digest:imageId,option_id:p.optionId,
    secret_ref:p.secretRef,endpoint_ref:p.endpointRef,memory_policy:p.memoryPolicy}};
  return {claim,configurationProfile:p,baseUrl:'https://'+n.gateway_ip+':'+n.model_port+modelPath};
}

// One cold boot corresponds to a single physical lease. Retain the connector
// journals across process restarts in this boot, but never resurrect an earlier
// boot's incomplete native grant after a physical stop.
export async function prepareGuest({source,state,data,boot},engine=docker) {
  for (const dir of [source,state,data,boot]) await privateDirectory(dir);
  const spec=await privateJson(join(source,'guest.json'));
  const ref=join(boot,'references');
  const {claim,configurationProfile:p,baseUrl}=guestPlan(spec,ref);
  const {profile,resourceId,network}=spec;
  const gateway=new X509Certificate(await readServiceFile(join(source,'gateway-ca.pem'),true));
  if (!gateway.ca) throw conflict();
  const identity={resourceId,profile,network,baseUrl,model:spec.model,gatewayCa:gateway.fingerprint256};
  const recordFile=join(state,'identity.json');
  let record;
  try { record=await privateJson(recordFile); }
  catch(error) { if(error.code!=='ENOENT') throw error; }
  if (record && !isDeepStrictEqual(record.identity,identity)) throw conflict();
  const nonce=sha(resourceId+'\n'+p.configurationSha256);
  const id=await engine('network','inspect','--format','{{.Id}}','bridge');
  if (!/^[0-9a-f]{64}$/u.test(id)) throw conflict();
  const found=await findOwnedContainer(claim,{nonce,containerId:record?.containerId},engine);
  if (record?.containerId && !found) throw conflict();
  if (!record) {
    if (found) throw conflict();
    record={identity};
    await writeAtomic(recordFile,JSON.stringify(record));
  }
  const configPath=join(boot,'connector.json');
  let installed;
  try { installed=await privateJson(configPath); }
  catch(error) { if(error.code!=='ENOENT') throw error; }
  if (installed && (!found || installed.containerId!==found.id)) throw conflict();
  if (!installed) {
    if (found?.running) throw conflict();
    const endpoint=join(ref,'endpoints',p.endpointRef);
    for (const dir of [ref,join(ref,'endpoints'),endpoint,join(ref,'adapters'),join(ref,'secrets')]) {
      await mkdir(dir,{recursive:true,mode:0o700});
      await privateDirectory(dir);
    }
    await writeAtomic(join(endpoint,'base-url'),baseUrl);
    await writeAtomic(join(endpoint,modelFileName(p.optionId,p.memoryPolicy,profile.binding.workspaceId)),JSON.stringify({base_url:baseUrl,model:spec.model,tool_step_protocol:1,
      mcp:p.mcp,tool_policy:p.toolPolicy,skills:spec.skillDocuments,memory:memoryBinding(p.memoryPolicy,profile.binding)}));
    await writeAtomic(join(ref,'adapters',p.adapterReleaseId),spec.adapterSha256);
    await writeAtomic(join(ref,'gateway-ca.pem'),gateway.toString());
    // This sentinel can never authenticate. The connector replaces it before start.
    await writeAtomic(join(ref,'secrets',p.secretRef),'unassigned');
  }
  if ((await readServiceFile(join(ref,'gateway-ca.pem'),true)).toString()!==gateway.toString()) throw conflict();
  await initializeHermesWorkspace(boot,data,!!installed);
  const slot={nativePort:10099};
  if (!found) {
    await engine(...dockerCreateArgs({claim,p:{referenceDirectory:ref,networkId:id},slot,root:data,folder:boot,nonce,workspaceGateway:true}));
  }
  const current=await findOwnedContainer(claim,{nonce,containerId:record.containerId},engine);
  if (!current || current.networkMode!==id || current.networks.some(net=>net.NetworkID && net.NetworkID!==id)
      || current.networks.length>1) throw conflict();
  if (!record.containerId) {
    record.containerId=current.id;
    await writeAtomic(recordFile,JSON.stringify(record));
  }
  const config={...profile,configurationProfile:p,containerId:current.id,
    nativeOrigin:'http://127.0.0.1:'+slot.nativePort,nativeTokenFile:join(boot,'native.token'),
    workspaceDirectory:join(data,'workspace'),stateDirectory:join(boot,'ledger'),
    workspaceModelKeyFile:join(source,'model.key'),host:network.guest_ip,port:network.connector_port,
    tls:{caFile:join(source,'controller-ca.pem'),keyFile:join(source,'guest.key'),certFile:join(source,'guest.pem')},
    controllerFingerprint256:new X509Certificate(await readServiceFile(join(source,'controller.pem'),false)).fingerprint256};
  if (installed && !isDeepStrictEqual(config,installed)) throw conflict();
  if (!installed) await writeAtomic(configPath,JSON.stringify(config));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    const data='/var/lib/harniqo-data';
    const mounts=await readFile('/proc/self/mountinfo','utf8');
    const fs=await statfs(data,{bigint:true});
    if (!process.getuid() || !mounts.split('\n').some(line=>line.split(' ')[4]===data)
      || fs.blocks*fs.bsize>8192n*1048576n || fs.blocks<=0n) throw conflict();
    await prepareGuest({source:'/etc/harniqo-guest',state:'/var/lib/harniqo-guest',data,boot:'/run/harniqo-guest'});
  } catch {
    console.error('Workspace guest initialization failed. Check slot, bounded data mount and pinned runtime.');
    process.exitCode=1;
  }
}
