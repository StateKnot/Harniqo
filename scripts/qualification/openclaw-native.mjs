// Native OpenClaw Gateway and production adapter, scripted loopback model only.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { runtime } from '../../deploy/workbench/openclaw-entrypoint.mjs';
import { OpenClawAdapter } from '../../packages/adapters/openclaw/adapter.ts';

process.umask(0o077);
assert.deepEqual(await readdir('/sys/class/net'),['lo']);
setTimeout(()=>{console.error('OpenClaw offline check timed out');process.exit(1);},125000).unref();
for (const name of ['openclaw','workspace','evidence','ledger']) await mkdir('/data/'+name,{mode:0o700});
const model='local-qualification',apiKey=randomUUID(),token=randomUUID();
const session='agent:main:harniqo-'+randomUUID();
const binding=Object.fromEntries(['organizationId','projectId','principalId','workspaceId','executionTargetId',
  'deploymentRevisionId','configurationRevisionId','runtimeInstanceId','harnessReleaseId','platformEpoch'].map(k=>[k,randomUUID()]));
binding.instanceGeneration=1;
const options={binding,model,token,origin:'http://127.0.0.1:10071',outputApproval:true,stateDirectory:'/data/ledger',timeoutMs:90000};
const {config,env}=runtime({model,base_url:'https://127.0.0.1:10072/v1'},apiKey,token,model,true);
config.gateway.bind='loopback';
config.gateway.port=10071;
await writeFile(env.OPENCLAW_CONFIG_PATH,JSON.stringify(config));
const cert='/tmp/localhost.crt',key='/tmp/localhost.key';
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
  '-addext','subjectAltName=IP:127.0.0.1','-out',cert,'-keyout',key],{stdio:'ignore'});
const requests=[];
let write,hold=false,reply;
const provider=createServer({cert:await readFile(cert),key:await readFile(key)},async(req,res)=>{
  assert.equal(req.url,'/v1/chat/completions');
  assert.ok(req.headers.authorization==='Bearer '+apiKey);
  const data=[];
  for await(const chunk of req) data.push(chunk);
  const body=JSON.parse(Buffer.concat(data));
  assert.equal(body.model,model);
  assert.equal(body.stream,true);
  assert.deepEqual(body.tools.map(t=>t.function.name).sort(),['harniqo_write_output','read']);
  requests.push(body);
  if (hold) return;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const id='chatcmpl-'+randomUUID();
  function chunk(delta,finish_reason=null) {
    res.write('data: '+JSON.stringify({id,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),
      model,choices:[{index:0,delta,finish_reason}],
      ...(finish_reason?{usage:{prompt_tokens:23,completion_tokens:4,total_tokens:27}}:{})})+'\n\n');
  }
  if (write) {
    chunk({role:'assistant',tool_calls:[{index:0,id:'call_'+randomUUID(),type:'function',
      function:{name:'harniqo_write_output',arguments:JSON.stringify(write)}}]});
    chunk({},'tool_calls');
    write=undefined;
  } else {
    chunk({role:'assistant',content:reply});
    chunk({},'stop');
  }
  res.end('data: [DONE]\n\n');
});
provider.listen(10072,'127.0.0.1');
await once(provider,'listening');
const gateway=spawn(process.execPath,['/app/openclaw.mjs','gateway','--port','10071','--bind','loopback'],
  {env:{...env,NODE_EXTRA_CA_CERTS:cert},stdio:['ignore','inherit','inherit']});
const exited=once(gateway,'exit');
let dropRun, dropped=0;
options.socket=url=>{
  const ws=new WebSocket(url);
  ws.addEventListener('message',event=>{
    const frame=JSON.parse(event.data);
    if (dropRun && frame.type==='res' && frame.ok && frame.payload?.runId===dropRun) {
      // The gateway accepted the command, but the client never saw the response.
      event.stopImmediatePropagation();
      dropRun=undefined;
      dropped++;
      ws.close();
    }
  });
  return ws;
};
let adapter=new OpenClawAdapter(options);
const signal=AbortSignal.timeout(110000);
async function waitFor(probe) {
  for (let i=0;i<100;i++) {
    signal.throwIfAborted();
    if (gateway.exitCode!==null) throw Error('Gateway exited');
    const value=await probe();
    if (value) return value;
    await sleep(200);
  }
  throw Error('No result, provider requests: '+requests.length);
}
async function inspect(id,expected='completed') {
  const run=await waitFor(async()=>{
    const r=await adapter.inspect(id,session,signal);
    return !['running','unknown'].includes(r.status) && r;
  });
  assert.equal(run.status,expected);
  if (expected==='completed') assert.equal(run.output,reply);
  return run;
}
const command=text=>({nativeSessionId:session,text,idempotencyKey:randomUUID()});
try {
  await waitFor(()=>adapter.ready(signal).catch(error=>{
    if (!['gateway_closed','gateway_request_rejected'].includes(error.message)) throw error;
    return false;
  }));
  console.log('ready');
  await adapter.attach(session);
  const first=command('/stop');
  reply='first '+randomUUID();
  const {nativeRunId:id}=await adapter.start(first);
  await inspect(id);
  assert.equal(requests.length,1);
  assert.ok(JSON.stringify(requests[0].messages).includes(first.text));
  const device=adapter.deviceId;
  adapter.close();
  adapter=new OpenClawAdapter(options);
  assert.equal(adapter.deviceId,device);
  await adapter.attach(session);
  assert.deepEqual(await adapter.start(first),{nativeRunId:id,replayed:true});
  const previous=reply;
  reply='second '+randomUUID();
  const next=await adapter.start(command(first.text));
  await inspect(next.nativeRunId);
  assert.equal(requests.length,2);
  assert.ok(JSON.stringify(requests[1].messages).includes(previous));
  console.log('continued');
  for (const decision of ['deny','allow']) {
    const turn=command('publish '+decision);
    const dir='/data/workspace/harniqo-run-'+turn.idempotencyKey+'/outputs';
    await mkdir(dir,{recursive:true});
    const content=randomUUID();
    write={attempt_id:turn.idempotencyKey,filename:'result.txt',content};
    reply='after '+decision;
    const {nativeRunId:run}=await adapter.start(turn);
    const pending=await inspect(run,'waiting_for_approval');
    assert.deepEqual(await readdir(dir),[]);
    assert.equal(pending.approval.filename,'result.txt');
    await adapter.respondApproval(run,session,pending.approval,decision,Date.now()+20000,signal);
    await inspect(run);
    if (decision==='deny') assert.deepEqual(await readdir(dir),[]);
    else assert.equal(await readFile(dir+'/result.txt','utf8'),content);
    await assert.rejects(adapter.respondApproval(run,session,pending.approval,'allow',Date.now()+10000,signal));
    console.log(decision);
  }
  const missing=command('recover '+randomUUID());
  reply='recovered '+randomUUID();
  const missingId='run_'+missing.idempotencyKey.replaceAll('-','');
  const before=requests.length;
  dropRun=missingId;
  await assert.rejects(adapter.start(missing));
  assert.equal(dropped,1);
  adapter.close();
  adapter=new OpenClawAdapter(options);
  await waitFor(()=>requests.length>before);
  const recovered=await waitFor(()=>adapter.recoverStart(session,missing.idempotencyKey,signal));
  assert.equal(recovered,missingId);
  await inspect(recovered);
  assert.equal(requests.length,before+1);
  console.log('recovered');
  hold=true;
  const count=requests.length;
  const stop=await adapter.start(command('cancel'));
  await waitFor(()=>requests.length>count);
  assert.equal(await adapter.abort(stop.nativeRunId,session,signal),true);
  await inspect(stop.nativeRunId,'cancelled');
  assert.equal(requests.length,8);
  console.log(JSON.stringify({gateway:'2026.10.8',provider:'scripted',restart:'adapter',continued:true,
    replay:true,recovered:true,deny:true,allow:true,stopped:true,requests:requests.length}));
} finally {
  adapter.close();
  provider.close();
  provider.closeAllConnections();
  gateway.kill('SIGTERM');
  setTimeout(()=>gateway.kill('SIGKILL'),5000).unref();
  await exited;
}
