import { dirname, join, resolve } from 'node:path';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { digest } from '../../../packages/adapters/openclaw/gateway.ts';
import { HermesConnectorError } from '../../control-plane/workbench-connector/protocol.ts';

const repo=resolve(import.meta.dirname,'../../..');
const entry='deploy/workbench/openclaw-entrypoint.mjs';
const profile='deploy/qualification/openclaw/entrypoint.mjs';
export function openClawLayout(root:string,model:string,approval:boolean) {
  const mounts=[
    ...['home','workspace','evidence'].map(name=>({Source:join(root,name),Destination:'/data/'+(name==='home'?'openclaw':name),RW:true})),
    {Source:join(root,'model.json'),Destination:'/run/config/model.json',RW:false},
    {Source:join(root,'model-api-key'),Destination:'/run/secrets/model-api-key',RW:false},
    {Source:join(root,'native-api-token'),Destination:'/run/secrets/api-token',RW:false},
    ...[entry,profile].map(path=>({Source:join(repo,path),Destination:'/opt/harniqo/'+path,RW:false})),
    ...(approval?[{Source:join(repo,'deploy/workbench/openclaw-output'),Destination:'/opt/harniqo/harniqo-output',RW:false}]:[]),
  ];
  return {mounts,cmd:['/opt/harniqo/'+entry,model,...(approval?['--approve-outputs']:[])]};
}

const deny=()=>new HermesConnectorError('access_denied');

export async function verifyOpenClawRuntime(facts:Record<string,unknown>,workspace:string,
  device:{model:string;outputApproval:boolean;deviceId:string},token:string) {
  const root=dirname(workspace);
  const {mounts,cmd}=openClawLayout(root,device.model,device.outputApproval);
  const actual=facts.mounts as Record<string,unknown>[];
  const networks=Object.values((facts.networks??{}) as Record<string,{NetworkID?:string}>);
  if (networks.length>1 || (facts.running===true && networks[0]?.NetworkID!==facts.networkId)
    || networks.some(n=>n.NetworkID && n.NetworkID!==facts.networkId)
    || workspace!==join(root,'workspace') || !Array.isArray(actual) || actual.length!==mounts.length
    || facts.deviceId!==device.deviceId || JSON.stringify(facts.entrypoint)!=='["node"]'
    || JSON.stringify(facts.cmd)!==JSON.stringify(cmd) || facts.user!==process.getuid?.()+':'+process.getgid?.()
    || !process.getuid?.() || !process.getgid?.() || typeof facts.network!=='string'
    || !/^[a-f0-9]{64}$/u.test(facts.network) || facts.network!==facts.networkId
    || !facts.ports || JSON.stringify(Object.keys(facts.ports))!=='["18789/tcp"]'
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
  if (digest(await readFile(join(root,'model.json')))!==facts.modelDigest
    || (await readFile(join(root,'native-api-token'),'utf8')).trim()!==token) throw deny();
}
