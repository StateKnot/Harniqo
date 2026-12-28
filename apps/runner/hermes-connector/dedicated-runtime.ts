import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { HermesConnectorError } from '../../control-plane/workbench-connector/protocol.ts';

export const deny=()=>new HermesConnectorError('access_denied');

export function dedicatedModelDigest(model:string|Buffer,ca?:string|Buffer) {
  const hash=createHash('sha256').update(model);
  // Preserve the original binding when the deployment uses image trust.
  if (ca!==undefined) hash.update('\0').update(ca);
  return hash.digest('hex');
}

export async function verifyDedicatedRuntime(facts:Record<string,unknown>,workspace:string,
  mounts:{Source:string;Destination:string;RW:boolean}[],port:number,token:string) {
  const root=dirname(workspace);
  const actual=facts.mounts as Record<string,unknown>[];
  const networks=Object.values((facts.networks??{}) as Record<string,{NetworkID?:string}>);
  if (networks.length>1 || (facts.running===true && networks[0]?.NetworkID!==facts.networkId)
    || networks.some(n=>n.NetworkID && n.NetworkID!==facts.networkId)
    || workspace!==join(root,'workspace') || !Array.isArray(actual) || actual.length!==mounts.length
    || facts.user!==process.getuid?.()+':'+process.getgid?.()
    || !process.getuid?.() || !process.getgid?.() || typeof facts.network!=='string'
    || !/^[a-f0-9]{64}$/u.test(facts.network) || facts.network!==facts.networkId
    || !facts.ports || JSON.stringify(Object.keys(facts.ports))!==JSON.stringify([port+'/tcp'])
    || facts.publishAll!==false || !facts.tmpfs || JSON.stringify(Object.keys(facts.tmpfs))!=='["/tmp"]') throw deny();
  const directory=await lstat(root);
  if (!directory.isDirectory() || directory.uid!==process.getuid() || directory.mode & 0o077) throw deny();
  for (const {Source,Destination,RW} of mounts) {
    if (!actual.some(m=>m.Type==='bind' && m.Source===Source && m.Destination===Destination && m.RW===RW)
      || await realpath(Source)!==Source) throw deny();
    if (Destination.startsWith('/opt/')) continue;
    const stat=await lstat(Source);
    if (stat.uid!==process.getuid() || stat.mode & 0o077 || (RW?!stat.isDirectory():!stat.isFile() || stat.nlink!==1
      || stat.size===0 || stat.size>16384)) throw deny();
  }
  const model=await readFile(join(root,'model.json'));
  const ca=mounts.find(m=>m.Source===join(root,'gateway-ca.pem'));
  if (dedicatedModelDigest(model,ca && await readFile(ca.Source))!==facts.modelDigest
    || (await readFile(join(root,'native-api-token'),'utf8')).trim()!==token) throw deny();
  return model;
}
