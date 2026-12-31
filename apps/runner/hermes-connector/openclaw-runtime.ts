import { dirname, join, resolve } from 'node:path';
import { deny, verifyDedicatedRuntime } from './dedicated-runtime.ts';

const repo=resolve(import.meta.dirname,'../../..');
const entry='deploy/workbench/openclaw-entrypoint.mjs';
const profile='deploy/qualification/openclaw/entrypoint.mjs';
export function openClawLayout(root:string,model:string,approval:boolean) {
  const mounts=[
    ...['home','workspace','evidence'].map(name=>({Source:join(root,name),Destination:'/data/'+(name==='home'?'openclaw':name),RW:true})),
    {Source:join(root,'model.json'),Destination:'/run/config/model.json',RW:false},
    {Source:join(root,'model-api-key'),Destination:'/run/secrets/model-api-key',RW:false},
    {Source:join(root,'native-api-token'),Destination:'/run/secrets/api-token',RW:false},
    ...[entry,profile,'deploy/workbench/openclaw-model-guard.mjs','deploy/workbench/model-stream.mjs'].map(path=>({Source:join(repo,path),Destination:'/opt/harniqo/'+path,RW:false})),
    ...(approval?[{Source:join(repo,'deploy/workbench/openclaw-output'),Destination:'/opt/harniqo/harniqo-output',RW:false}]:[]),
  ];
  return {mounts,cmd:['/opt/harniqo/'+entry,model,...(approval?['--approve-outputs']:[])]};
}

export async function verifyOpenClawRuntime(facts:Record<string,unknown>,workspace:string,
  device:{model:string;outputApproval:boolean;deviceId:string},token:string) {
  const root=dirname(workspace);
  const {mounts,cmd}=openClawLayout(root,device.model,device.outputApproval);
  if (facts.deviceId!==device.deviceId || JSON.stringify(facts.entrypoint)!=='["node"]'
    || JSON.stringify(facts.cmd)!==JSON.stringify(cmd)) throw deny();
  await verifyDedicatedRuntime(facts,workspace,mounts,18789,token);
}
