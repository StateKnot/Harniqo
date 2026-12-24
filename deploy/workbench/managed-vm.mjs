// The provisioner receives no platform lease token here. Local paths, network,
// service identities and allowed release pins come only from the host profile.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isIPv4 } from 'node:net';
import { isAbsolute, normalize } from 'node:path';
import { guestPlan } from '../runner/workspace-guest.mjs';
import { projections } from './managed-materialization.mjs';
import { hostCodes, hostError, uuid } from './managed-host.mjs';

const validId=x=>typeof x==='string' && uuid.test(x);
const hash=x=>typeof x==='string' && /^[0-9a-f]{64}$/u.test(x);
const path=x=>typeof x==='string' && isAbsolute(x) && x===normalize(x) && !/[\x00-\x1f\x7f]/u.test(x);
const fail=()=>{throw hostError('configuration_unavailable');};

export function validateVmHost(p) {
  if (p.kind!=='workspace-vm' || ![p.runnerId,p.platformEpoch,p.organizationId,p.projectId,p.executionTargetId].every(validId)
    || ![p.stateRoot,p.imagesRoot,p.issuerKeyFile,p.controllerCertFile,p.controllerCaFile].every(path)
    || ![p.adapterSha256,p.baseSha256,p.baseManifestSha256].every(hash)
    || !/^sha256:[0-9a-f]{64}$/u.test(p.imageId)
    || ![p.supervisorUid,p.supervisorGid].every(v=>Number.isSafeInteger(v)&&v>0&&v<4294967295)
    || p.supervisorUid===process.getuid() || !Array.isArray(p.slots) || !p.slots.length || p.slots.length>50
    || !Array.isArray(p.routes) || !p.routes.length) fail();
  const used=new Set();
  function unique(key){ if (used.has(key)) fail(); used.add(key); }
  for (const route of p.routes) {
    if (!validId(route.endpointRef) || !validId(route.secretRef)
      || !/^\/(?:[a-zA-Z0-9_-]+\/)*v1$/u.test(route.modelPath)) fail();
    unique(route.endpointRef+':'+route.secretRef);
  }
  for (const slot of p.slots) {
    if (!validId(slot.networkId) || ![slot.directory,slot.modelKeyFile,slot.gatewayCaFile].every(path)
      || ![slot.connectorPort,slot.modelPort].every(port=>Number.isInteger(port)&&port>=10000&&port<=10100&&port!==10023)
      || !isIPv4(slot.guestIp) || !isIPv4(slot.gatewayIp)) fail();
    for (const key of [slot.networkId,slot.directory,slot.modelKeyFile,slot.connectorPort,slot.modelPort,
      slot.guestIp,slot.gatewayIp]) unique(key);
  }
  return p;
}

export function planVm(p,c) {
  validateVmHost(p);
  const v=c.vm,o=c.option,b=c.binding;
  if (!v || v.runner_id!==p.runnerId || v.slots!==p.slots.length || !Number.isInteger(v.slot)
    || v.slot<1 || v.slot>v.slots || v.resource_id!==c.preparation_id || v.template_id!=='managed-'+c.preparation_id
    || !hash(v.issuer_id) || b?.platformEpoch!==p.platformEpoch || v.base_sha256!==p.baseSha256
    || v.base_manifest_sha256!==p.baseManifestSha256 || v.adapter_sha256!==p.adapterSha256
    || v.image_digest!==p.imageId || o?.image_digest!==p.imageId) fail();
  const {binding,configurationProfile}=projections(p,c);
  const slot=p.slots[v.slot-1];
  const route=p.routes.find(r=>r.endpointRef===o.endpoint_ref && r.secretRef===o.secret_ref);
  if (!route || o.limits.vcpus!==1 || o.limits.memory_mib!==1024 || o.limits.disk_mib!==8192) fail();
  delete configurationProfile.referenceDirectory;
  const guest={...(o.skills ? {skillDocuments:c.skill_documents} : {}),resourceId:c.preparation_id,model:o.model,modelPath:route.modelPath,adapterSha256:p.adapterSha256,
    network:{guest_ip:slot.guestIp,gateway_ip:slot.gatewayIp,connector_port:slot.connectorPort,model_port:slot.modelPort},
    profile:{binding,configurationProfile,imageId:p.imageId,runDeadlineMs:o.limits.wall_time_seconds*1000}};
  try { guestPlan(guest,'/run/harniqo-guest/references'); } catch { fail(); }
  return {guest,number:v.slot,issuer:v.issuer_id};
}

export function runVm(action,profile,claim) {
  const plan=planVm(profile,claim);
  const cwd=fileURLToPath(new URL('../../',import.meta.url));
  return new Promise((resolve,reject)=>{
    const child=execFile('/usr/bin/python3',['-B','-E','-s','-m','scripts.deploy.workspace_pool',action],{
      cwd,timeout:900000,maxBuffer:16384,encoding:'utf8',
    },(error,stdout)=>{
      try {
        const result=JSON.parse(stdout);
        if (!error && result.ok===true) return resolve(result.receipt);
        if (hostCodes.has(result.code)) return reject(hostError(result.code));
      } catch {}
      reject(hostError('host_unavailable'));
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({profile,plan,node:process.execPath,installation:claim.installation}));
  });
}
