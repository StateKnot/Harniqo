import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { lstatSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID, X509Certificate } from 'node:crypto';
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
  const {gateway_ca_pem:pem,...provider}=model;
  let gatewayCa;
  if (pem!==undefined) {
    const body=typeof pem==='string' && /^-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END CERTIFICATE-----$/u.exec(pem.trim());
    if (!body) throw Error('invalid_gateway_ca');
    const cert=new X509Certificate(pem);
    // Reject trailing data and re-encode only the parsed public certificate.
    if (!cert.ca || cert.raw.toString('base64')!==body[1].replace(/[\r\n]/gu,'')) throw Error('invalid_gateway_ca');
    gatewayCa=cert.toString();
  }
  const config=nativeConfiguration(provider);
  config.commands={text:false,native:false,nativeSkills:false};
  if (approval) {
    config.tools.toolSearch=false;
    config.tools.allow=['read','harniqo_write_output'];
    config.tools.deny.push('write');
    config.plugins={enabled:true,allow:['harniqo-output'],load:{paths:['/opt/harniqo/harniqo-output']},
      entries:{'harniqo-output':{enabled:true}}};
  }
  return {
    config,gatewayCa,
    env:{
      PATH:'/usr/local/bin:/usr/bin:/bin',HOME:home,OPENCLAW_STATE_DIR:home,OPENCLAW_CONFIG_PATH:path,
      OPENCLAW_AGENT_DIR:home+'/agents/main/agent',OPENCLAW_NO_AUTO_UPDATE:'1',
      OPENCLAW_DISABLE_BONJOUR:'1',OPENCLAW_SKIP_CANVAS_HOST:'1',
      HARNIQO_MODEL_API_KEY:key,HARNIQO_GATEWAY_TOKEN:token,
    },
  };
}

// Only in the short-lived, network-disabled enrollment container. The host
// signs the native challenge. Neither the key nor its ledger is mounted here.
export function pairDevice(input,output,finish,approval,connect=()=>new WebSocket('ws://127.0.0.1:18789/')) {
  const lines=createInterface({input,crlfDelay:Infinity});
  let socket,done=false,phase='waiting',requestId;
  const deadline=setTimeout(()=>end(false),60000);
  function end(ok) {
    if (done) return;
    done=true;
    clearTimeout(deadline);
    lines.close();
    socket?.close();
    finish(ok);
  }
  function open() {
    if (done) return;
    const ws=socket=connect();
    phase='waiting';
    function disconnected() {
      if (done || ws!==socket) return;
      socket=undefined;
      if (phase==='waiting') setTimeout(open,250);
      else end(false);
    }
    ws.addEventListener('error',disconnected);
    ws.addEventListener('close',disconnected);
    ws.addEventListener('message',({data})=>{
      if (done || ws!==socket) return;
      try {
        if (typeof data!=='string' || Buffer.byteLength(data)>2*1024*1024) return end(false);
        const frame=JSON.parse(data);
        if (phase==='waiting' && frame.type==='event' && frame.event==='connect.challenge') {
          phase='connect';
        } else if (frame.type==='res' && frame.id===requestId && (phase==='hello' || phase==='catalog')) {
          if (phase==='hello' && frame.ok===false && frame.error?.code==='UNAVAILABLE'
              && frame.error?.details?.reason==='startup-sidecars') {
            phase='waiting';
            socket=undefined;
            ws.close();
            setTimeout(open,250);
            return;
          }
          phase=phase==='hello' && approval && frame.ok===true?'tools.catalog':'complete';
        } else return;
        output.write(JSON.stringify(frame)+'\n');
      } catch { end(false); }
    });
  }
  lines.on('line',line=>{
    try {
      if (Buffer.byteLength(line)>8192 || !['connect','tools.catalog'].includes(phase)) return end(false);
      const frame=JSON.parse(line);
      if (frame.type!=='req' || frame.method!==phase || typeof frame.id!=='string') return end(false);
      requestId=frame.id;
      phase=phase==='connect'?'hello':'catalog';
      socket.send(line);
    } catch { end(false); }
  });
  lines.once('close',()=>end(phase==='complete'));
  open();
}

function launch() {
  process.umask(0o077);
  const approval=process.argv[3]==='--approve-outputs';
  const pairing=process.argv[approval?4:3]==='--pair-device';
  if (!process.getuid() || process.argv.length!==(approval?4:3)+Number(pairing)) throw Error('invalid_gateway_user_or_arguments');
  for (const dir of [home,'/data/workspace','/data/evidence']) {
    const stat=lstatSync(dir);
    if (!stat.isDirectory() || stat.uid!==process.getuid() || (stat.mode & 0o077)) throw Error('invalid_gateway_directory');
  }
  const {config,env,gatewayCa}=runtime(JSON.parse(privateFile('/run/config/model.json')),
    privateFile('/run/secrets/model-api-key',8192).trim(),privateFile('/run/secrets/api-token',1024).trim(),process.argv[2],approval);
  if (gatewayCa) {
    const ca='/tmp/harniqo-model-ca-'+randomUUID()+'.pem';
    writeFileSync(ca,gatewayCa,{mode:0o600,flag:'wx'});
    env.NODE_EXTRA_CA_CERTS=ca;
  }
  if (pairing) config.gateway.bind='loopback';
  else {
    env.HARNIQO_GUARD_BASE=config.models.providers.harniqo.baseUrl;
    env.HARNIQO_GUARD_MODEL=process.argv[2];
  }
  const temp=path+'.'+randomUUID();
  writeFileSync(temp,JSON.stringify(config)+'\n',{mode:0o600,flag:'wx',flush:true});
  renameSync(temp,path);
  const preload=pairing?[]:['--import=/opt/harniqo/deploy/workbench/openclaw-model-guard.mjs'];
  const child=spawn(process.execPath,[...preload,'/app/openclaw.mjs','gateway','--port','18789','--bind',pairing?'loopback':'lan'],
    {env,stdio:pairing?'ignore':'inherit'});
  let paired=false;
  if (pairing) pairDevice(process.stdin,process.stdout,ok=>{
    paired=ok;
    child.kill('SIGTERM');
    setTimeout(()=>child.kill('SIGKILL'),5000).unref();
  },approval);
  for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.on(signal,()=>child.kill(signal));
  child.once('error',()=>{process.exitCode=1;});
  child.once('exit',code=>{ if (pairing) process.exit(paired?0:1); process.exitCode=code??1; });
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  try { launch(); }
  catch { console.error('OpenClaw private runtime configuration rejected.'); process.exitCode=1; }
}
