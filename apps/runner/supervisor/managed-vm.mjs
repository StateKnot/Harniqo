import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { gatewayReady, readManagedSlot } from '../../control-plane/managed-workspace.ts';
import { createHermesConnector } from '../../control-plane/workbench-connector/index.ts';
import { privateFile } from './state.mjs';
import { uuid } from './identity.mjs';
import { coldOffer, openBroker } from './workspace-vm.mjs';

export async function managedReader(config) {
  const p=config.managedWorkspaces;
  if (!p) return;
  if (config.targets.length || config.workspaceBroker || !uuid.test(p.runnerId)
    || !Number.isInteger(p.capacity) || p.capacity<1 || !Array.isArray(p.slots) || p.capacity>p.slots.length || p.slots.length>50
    || ![p.gatewayUid,p.brokerUid,p.brokerGid].every(i=>Number.isSafeInteger(i)&&i>0&&i<4294967295))
    throw Error('invalid_managed_runner');
  for (const name of ['networkId','directory','guestIp','statusFile']) {
    if (new Set(p.slots.map(s=>s[name])).size!==p.slots.length) throw Error('duplicate_managed_slot');
  }
  const cert=Buffer.from(await privateFile(p.certFile,65536,false)),key=Buffer.from(await privateFile(p.keyFile,32768));
  const controller=new X509Certificate(cert);
  if (!controller.checkPrivateKey(createPrivateKey(key))) throw Error('invalid_controller_identity');
  const slots=p.slots.map(s=>{
    if (!uuid.test(s.networkId) || !isIPv4(s.guestIp) || !isAbsolute(s.statusFile)
      || !Number.isInteger(s.connectorPort) || s.connectorPort<10000 || s.connectorPort>10100 || s.connectorPort===10023)
      throw Error('invalid_managed_slot');
    return {...s,broker:openBroker({directory:s.directory,uid:p.brokerUid,gid:p.brokerGid})};
  });
  async function read(s) {
    const result=await readManagedSlot(s.directory,p.brokerUid);
    if (!result) return;
    const {record:r,hash}=result;
    if (r.controllerSha256!==createHash('sha256').update(controller.raw).digest('hex')
      || r.networkId!==s.networkId || r.runnerId!==p.runnerId || r.network.guest_ip!==s.guestIp ||
      r.network.connector_port!==s.connectorPort ||
      ['organizationId','projectId','executionTargetId','platformEpoch'].some(k=>r[k]!==config[k]))
      throw Error('connector_scope_changed');
    const guest=new X509Certificate(r.guestCertificate);
    if (guest.ca || !guest.checkIP(s.guestIp) || guest.subject!=='CN='+r.resourceId || !guest.verify(guest.publicKey))
      throw Error('connector_scope_changed');
    const connector=createHermesConnector({origin:'https://'+s.guestIp+':'+s.connectorPort,
      ca:Buffer.from(guest.toString()),cert,key});
    const socket=await lstat(join(s.directory,'broker.sock')).catch(()=>null);
    const now=Date.now();
    const ready=socket?.isSocket() && socket.uid===p.brokerUid && (socket.mode&0o777)===0o660 &&
      [guest,controller].every(c=>Date.parse(c.validFrom)<=now && now<Date.parse(c.validTo)) &&
      await gatewayReady(s.statusFile,p.gatewayUid,hash);
    return {hash,connector,broker:s.broker,workspaceId:r.workspaceId,offer:coldOffer(r.runtimeInstanceId,r),unavailable:!ready};
  }

  return async (runnerId,targets,state,report)=>{
    if (runnerId!==p.runnerId) throw Error('unexpected_runner_identity');
    const loaded=await Promise.all(slots.map(s=>read(s).catch(()=>{ report(Error('connector_scope_changed')); })));
    const pinned=new Set([...state.assignments().map(a=>a.assignment.runtime_instance_id),
      ...(state.value('claim')?.runtime_proofs??[]).map(proof=>proof.runtime_instance_id)]);
    // Replace as a single snapshot. Even an offer with a lost claim response
    // must keep its original broker and pinned TLS identity until reconciled.
    const next=new Map();
    for (const item of loaded) {
      if (!item) continue;
      const id=item.offer.runtime_instance_id;
      if (next.has(id)) throw Error('connector_scope_changed');
      next.set(id,item);
    }
    for (const [id,item] of targets) {
      if (pinned.has(id) && item.hash!==next.get(id)?.hash) next.set(id,{...item,unavailable:true});
    }
    targets.clear();
    let ready=0;
    for (const [id,item] of next) {
      if (!item.unavailable || pinned.has(id)) targets.set(id,item);
      if (!item.unavailable) ready++;
    }
    return Math.min(p.capacity,ready);
  };
}
