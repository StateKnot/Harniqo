import { dirname, join } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { OctopAdapter } from '../../../packages/adapters/octop/adapter.ts';
import { OctopService } from '../../../packages/adapters/octop/service.ts';
import { deny, verifyDedicatedRuntime } from './dedicated-runtime.ts';
import { gatewayEnvironment } from './configuration.ts';
import type { ConnectorBinding } from './index.ts';

const caPath='/run/config/gateway-ca.pem';
const command=[
  'HOME=/tmp','OCTOP_HOME=/data/octop','OCTOP_ENABLE_API_DOCS=false','OCTOP_ENABLE_DASHBOARD=false',
  'OCTOP_BACKUP_AUTO_ENABLED=false','octop','run','--host','0.0.0.0','--port','10014','--workers','1',
];
export function octopCommand(privateCa=false) {
  return privateCa?[...gatewayEnvironment,...command]:command;
}
export function octopLayout(root:string,privateCa=false) {
  // The provider key is installed via the admin API during preparation.
  // Neither API key nor dashboard password is a runtime bind mount.
  return [
    {Source:join(root,'home'),Destination:'/data/octop',RW:true},
    {Source:join(root,'workspace'),Destination:'/data/workspace',RW:true},
    ...(privateCa?[{Source:join(root,'gateway-ca.pem'),Destination:caPath,RW:false}]:[]),
  ];
}
export function openOctopRuntime(profile:unknown,options:{
  sensitive?:(text:string)=>boolean; binding:ConnectorBinding; stateDirectory:string; origin:string; token:string; timeoutMs:number; outputApproval?:true; workspaceDirectory?:string;
}) {
  if (!profile || typeof profile!=='object' || Array.isArray(profile)
    || Object.keys(profile).sort().join(',')!=='agentId,model,provider,thread,userId,username'
    || !/^http:\/\/127\.0\.0\.1:(?:100\d\d|10100)$/u.test(options.origin)) throw deny();
  const p=profile as Record<string,unknown>;
  if (typeof p.thread!=='string' || typeof p.userId!=='number' || typeof p.username!=='string'
    || typeof p.agentId!=='string' || typeof p.model!=='string' || p.provider!=='harniqo') throw deny();
  const service=new OctopService({port:Number(new URL(options.origin).port),userId:p.userId,username:p.username,
    ...(options.outputApproval?{outputApproval:true}:{}),password:options.token,agentId:p.agentId,provider:p.provider,model:p.model});
  return new OctopAdapter({...(options.sensitive?{sensitive:options.sensitive}:{}),binding:options.binding,thread:p.thread,stateDirectory:options.stateDirectory,
    ...(options.outputApproval && options.workspaceDirectory?{workspaceDirectory:options.workspaceDirectory}:{}),timeoutMs:options.timeoutMs,service});
}
export async function verifyOctopRuntime(facts:Record<string,unknown>,workspace:string,adapter:OctopAdapter,token:string) {
  const privateCa=Array.isArray(facts.mounts) && facts.mounts.some(m=>m?.Destination===caPath);
  if (JSON.stringify(facts.entrypoint)!=='["/usr/bin/env"]' || JSON.stringify(facts.cmd)!==JSON.stringify(octopCommand(privateCa))
    || facts.workdir!=='/data' || facts.logDriver!=='none') throw deny();
  const root=dirname(workspace);
  for (const name of ['model.json','native-api-token']) {
    const path=join(root,name);
    const stat=await lstat(path);
    if (await realpath(path)!==path || !stat.isFile() || stat.nlink!==1 || stat.uid!==process.getuid?.()
      || stat.mode&0o077 || !stat.size || stat.size>16384) throw deny();
  }
  const raw=await verifyDedicatedRuntime(facts,workspace,octopLayout(root,privateCa),10014,token);
  if (JSON.parse(raw.toString('utf8')).model!==adapter.identity.model) throw deny();
}
