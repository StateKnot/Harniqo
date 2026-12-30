// Only the provider operator chooses an installed entry point. Neither the
// connector manifest nor an incoming turn can select a local executable.
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {parseManifest} from '../../packages/adapters/plugin/protocol.ts';
import {privateFile} from '../qualification/openclaw/entrypoint.mjs';
import {provider} from './cli-provider.mjs';

export function sdkDeployment(id) {
  if (typeof id!=='string' || !/^[a-z][a-z0-9-]*$/u.test(id)) throw Error('invalid_sdk');
  const manifest=parseManifest({
    schema:1,id:'plugin-'+id,version:'1.0.0',protocol:'json',path:'/turns',health:'/health',
    body:{driver:id,prompt:'$prompt',run:'$run',session:'$session'},result:'output',
  });
  const entries=Object.entries({py:'python3',mjs:'node'}).map(([extension,runtime])=>
    [runtime,fileURLToPath(new URL('./sdk/run-'+id+'.'+extension,import.meta.url))]
  ).filter(([,file])=>existsSync(file));
  if (entries.length!==1) throw Error('missing_or_ambiguous_sdk');
  return {manifest,profile:{id,argv:entries[0],stdin:true}};
}

// Run once before listening. A heartbeat must not repeatedly import an SDK,
// construct an agent, send a prompt or dump provider diagnostics.
export function checkSdk(profile,env=process.env) {
  if (!env.OPENAI_API_KEY?.trim() || !env.OPENAI_MODEL_NAME?.trim() ||
    !['http:','https:'].includes(URL.parse(env.OPENAI_BASE_URL??'')?.protocol)) {
    throw Error('invalid_provider_configuration');
  }
  const [file,entry]=profile.argv;
  try {
    execFileSync(file,[entry,'--check'],{stdio:'ignore',timeout:60000,killSignal:'SIGKILL',
      env:{...env,NO_COLOR:'1',PYTHONDONTWRITEBYTECODE:'1'}});
  } catch {throw Error('provider_sdk_unavailable');}
}

if (import.meta.main) {
  const [id,file,rawPort,...extra]=process.argv.slice(2);
  const {manifest,profile}=sdkDeployment(id);
  if (file==='--manifest' && rawPort===undefined) {
    console.log(JSON.stringify(manifest,null,2));
  } else {
    const port=Number(rawPort);
    if (extra.length || !Number.isInteger(port) || port<10000 || port>10100 || port===10023
      || !process.getuid?.()) throw Error('invalid_sandbox_configuration');
    const server=provider(profile,privateFile(file,1024).trim());
    checkSdk(profile);
    server.listen(port,'127.0.0.1');
  }
}
