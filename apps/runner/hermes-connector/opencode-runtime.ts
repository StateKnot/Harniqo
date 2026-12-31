import { dirname, join } from 'node:path';
import { deny, verifyDedicatedRuntime } from './dedicated-runtime.ts';

const caPath='/etc/ssl/certs/ca-certificates.crt';
export const openCodeCommand='/opt/harniqo/opencode-provider.py';
const providerDirectory=join(import.meta.dirname,'../../../deploy/workbench');
export function openCodeLayout(root:string,privateCa=false) {
  return [
    ...['opencode-provider.py','opencode-model-guard.mjs','model-stream.mjs'].map(name=>({
      Source:join(providerDirectory,name),Destination:'/opt/harniqo/'+name,RW:false,
    })),
    {Source:join(root,'home'),Destination:'/data/opencode',RW:true},
    {Source:join(root,'workspace'),Destination:'/data/workspace',RW:true},
    {Source:join(root,'model.json'),Destination:'/run/config/model.json',RW:false},
    {Source:join(root,'model-api-key'),Destination:'/run/secrets/model-api-key',RW:false},
    ...(privateCa?[{Source:join(root,'gateway-ca.pem'),Destination:caPath,RW:false}]:[]),
    {Source:join(root,'native-api-token'),Destination:'/run/secrets/api-password',RW:false},
  ];
}

export async function verifyOpenCodeRuntime(facts:Record<string,unknown>,workspace:string,model:string,token:string) {
  if (JSON.stringify(facts.entrypoint)!=='["python3"]'
    || JSON.stringify(facts.cmd)!==JSON.stringify([openCodeCommand]) || facts.workdir!=='/data/workspace') throw deny();
  const privateCa=Array.isArray(facts.mounts) && facts.mounts.some(m=>m?.Destination===caPath);
  const raw=await verifyDedicatedRuntime(facts,workspace,openCodeLayout(dirname(workspace),privateCa),4096,token);
  if (JSON.parse(raw.toString('utf8')).model!==model) throw deny();
}
