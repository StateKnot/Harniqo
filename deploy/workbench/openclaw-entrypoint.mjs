import { spawn } from 'node:child_process';
import { lstatSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { nativeConfiguration, privateFile } from '../qualification/openclaw/entrypoint.mjs';

const home='/data/openclaw';
const path=home+'/openclaw.json';

// Use the qualified read/write-only provider profile. Keep the qualification
// transport recorder and host process environment out of interactive sessions.
export function runtime(model,key,token,expectedModel,approval=false) {
  if (typeof expectedModel!=='string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(expectedModel)
    || model?.model!==expectedModel || typeof key!=='string' || !/^[!-~]{1,8192}$/u.test(key)
    || typeof token!=='string' || !/^[A-Za-z0-9_-]{32,128}$/u.test(token)) throw Error('invalid_gateway_inputs');
  const config=nativeConfiguration(model);
  if (approval) {
    config.tools.allow=['read','harniqo_write_output'];
    config.tools.deny.push('write');
    config.plugins={enabled:true,allow:['harniqo-output'],load:{paths:['/opt/harniqo/harniqo-output']},
      entries:{'harniqo-output':{enabled:true}}};
  }
  return {
    config,
    env:{
      PATH:'/usr/local/bin:/usr/bin:/bin',HOME:home,OPENCLAW_STATE_DIR:home,OPENCLAW_CONFIG_PATH:path,
      OPENCLAW_AGENT_DIR:home+'/agents/main/agent',OPENCLAW_NO_AUTO_UPDATE:'1',
      OPENCLAW_DISABLE_BONJOUR:'1',OPENCLAW_SKIP_CANVAS_HOST:'1',
      HARNIQO_MODEL_API_KEY:key,HARNIQO_GATEWAY_TOKEN:token,
    },
  };
}

function launch() {
  process.umask(0o077);
  const approval=process.argv[3]==='--approve-outputs';
  if (!process.getuid() || process.argv.length!==(approval?4:3)) throw Error('invalid_gateway_user_or_arguments');
  for (const dir of [home,'/data/workspace','/data/evidence']) {
    const stat=lstatSync(dir);
    if (!stat.isDirectory() || stat.uid!==process.getuid() || (stat.mode & 0o077)) throw Error('invalid_gateway_directory');
  }
  const {config,env}=runtime(JSON.parse(privateFile('/run/config/model.json')),
    privateFile('/run/secrets/model-api-key',8192).trim(),privateFile('/run/secrets/api-token',1024).trim(),process.argv[2],approval);
  const temp=path+'.'+randomUUID();
  writeFileSync(temp,JSON.stringify(config)+'\n',{mode:0o600,flag:'wx',flush:true});
  renameSync(temp,path);
  const child=spawn(process.execPath,['/app/openclaw.mjs','gateway','--port','18789','--bind','lan'],{env,stdio:'inherit'});
  for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.on(signal,()=>child.kill(signal));
  child.once('error',()=>{process.exitCode=1;});
  child.once('exit',code=>{process.exitCode=code??1;});
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  try { launch(); }
  catch { console.error('OpenClaw private runtime configuration rejected.'); process.exitCode=1; }
}
