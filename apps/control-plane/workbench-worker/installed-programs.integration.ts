// A disposable, offline OpenClaw Gateway and a real LangGraph provider. The
// only scripted responses are the two local model endpoints and host grants.
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID,X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createServer as http} from 'node:http';
import {createServer as relay,type Server} from 'node:net';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {OpenClawAdapter} from '../../../packages/adapters/openclaw/adapter.ts';
import {PluginAdapter} from '../../../packages/adapters/plugin/adapter.ts';
import type {Manifest} from '../../../packages/adapters/plugin/protocol.ts';
import {model} from '../../runner/hermes-connector/openclaw.fixture.ts';
import {externalPlugin} from '../../runner/hermes-connector/external-plugin.ts';
import {initializeConnectorState,openHermesConnector,type ConnectorAuthority} from '../../runner/hermes-connector/index.ts';
import {loadHermesWorker} from '../hermes-worker-runtime.ts';
import type {DedicatedEnvironment,targetFixture} from './dedicated-fixture.integration.ts';

type Target=ReturnType<typeof targetFixture>;
const docker=promisify(execFile);

// Only this run's labelled, networkless Gateway can attest to a completed
// write. Keep the container available for inspection across a lost ACK.
async function stopGateway(id:string,signal:AbortSignal) {
  const run=process.env.HARNIQO_TEST_OC_RUN!;
  assert.match(run,/^[a-f0-9]{32}$/);
  const invoke=async(...args:string[])=>(await docker('docker',args,{signal,timeout:5000})).stdout.trim();
  const inspect=async()=>{
    const line=await invoke('container','inspect','--format',
      '{{.Id}} {{index .Config.Labels "org.harniqo.mixed"}} {{.HostConfig.NetworkMode}} {{.State.Status}} {{.State.Pid}}',id);
    const [identity,nonce,network,status,pid]=line.split(' ');
    assert.ok(identity===id && nonce===run && network==='none','unexpected mixed Gateway');
    return {status,pid};
  };
  if((await inspect()).status==='running') await invoke('stop','-t','1',id);
  assert.deepEqual(await inspect(),{status:'exited',pid:'0'});
  console.info('mixed gateway stopped');
}

async function listen(server:Server,port:number) {
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
}

// No network interface or published service on the Gateway container.
// Keep the authenticated WebSocket intact over the container's local stdin.
function gatewayRelay(id:string) {
  assert.match(id,/^[a-f0-9]{64}$/);
  return relay(socket=>{
    const child=spawn('docker',['exec','-i',id,'node','-e',`
      const s=require('node:net').connect(10071,'127.0.0.1',()=>{
        process.stdin.pipe(s);s.pipe(process.stdout);
      });
      s.on('error',()=>process.exit(1));s.on('close',()=>process.exit(0));
      process.stdin.on('end',()=>s.end());`],{stdio:['pipe','pipe','ignore']});
    child.on('error',()=>socket.destroy());
    child.once('close',()=>socket.destroy());
    child.stdin.on('error',()=>socket.destroy());
    socket.on('error',()=>child.stdin.end());
    socket.once('close',()=>child.stdin.end());
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
}

export async function drivePrograms(env:DedicatedEnvironment,manifest:Manifest,
  native:Target,plugin:Target,prompt:string,run:()=>Promise<void>,pluginPrompt=prompt,followUp?:string) {
  const ocToken=process.env.HARNIQO_TEST_OC_TOKEN!;
  assert.match(ocToken,/^[0-9a-f]{64}$/);
  const container=process.env.HARNIQO_TEST_OC_CONTAINER!;
  const bridge=gatewayRelay(container);
  const sdk=process.env.HARNIQO_TEST_LANGGRAPH_BIN!;
  assert.ok(sdk && resolve(sdk)===sdk);
  const state=async(slot:Target)=>{
    const dir=join(env.temp,'program-'+slot.sid);
    await mkdir(dir,{mode:0o700});
    initializeConnectorState(dir);
    return dir;
  };
  const claw=await state(native),graph=await state(plugin);
  const home=join(env.temp,'sdk-home');
  await mkdir(home,{mode:0o700});
  const token=randomUUID(),apiKey=randomUUID(),file=join(env.temp,'provider-token');
  await writeFile(file,token,{mode:0o600,flag:'wx'});
  const requests:boolean[]=[];
  const interrupted=Promise.withResolvers<never>();
  let pending:string|undefined;
  const provider=http(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks).toString());
    const last=input.messages?.at(-1);
    const expected=requests.length===0 ? pluginPrompt : requests.length===1 ? followUp : undefined;
    const matched=req.url==='/v1/chat/completions' && req.method==='POST' &&
      req.headers.authorization==='Bearer '+apiKey && input.model===model &&
      expected!==undefined && input.messages?.length===1 && last?.role==='user' && last.content===expected;
    requests.push(matched);
    if(matched && requests.length===1) {
      // The SDK has received the instruction, but cannot have an answer yet.
      // Discard the live POST and reopen the mTLS connector over its old ledgers.
      try {
        await second.close();
        await lg.close();
        pending=turnIds('unknown',1)[0];
        lg=adapter();
        second=connector();
        await listen(second.server,10093);
      } catch (error) { interrupted.reject(error);res.destroy();return; }
    }
    res.writeHead(matched?200:400,{'content-type':'application/json'});
    res.end(JSON.stringify({object:'chat.completion',id:'chatcmpl-'+requests.length,model,created:Math.floor(Date.now()/1000),
      choices:[{index:0,message:{role:'assistant',content:requests.length===1?'25':'50'},finish_reason:'stop'}],
      usage:{prompt_tokens:8,completion_tokens:5,total_tokens:13}}));
  });
  const calls:string[]=[];
  const oc=new OpenClawAdapter({binding:native.b,stateDirectory:claw,origin:'http://127.0.0.1:10071',token:ocToken,
    model,timeoutMs:90000,socket(url) {
      const ws=new WebSocket(url);
      const send=ws.send.bind(ws);
      ws.send=data=>{
        const request=JSON.parse(String(data));
        calls.push(request.method);
        if(request.method==='chat.send') assert.equal(request.params.message,'Harniqo task\n'+prompt);
        send(data);
      };
      return ws;
    }});
  function turnIds(status:string,count:number) {
    const db=new DatabaseSync(join(graph,'plugin.sqlite'),{readOnly:true});
    try {
      const rows=db.prepare('SELECT id,status FROM turns').all();
      assert.equal(rows.length,count);
      return rows.map(row=>{
        assert.equal(row.status,status);
        assert.equal(typeof row.id,'string');
        return String(row.id);
      });
    } finally {db.close();}
  }
  const adapter=()=>new PluginAdapter({manifest,origin:'http://127.0.0.1:10092',token,stateDirectory:graph,
    sensitive:value=>value.includes(token)||value.includes(apiKey),sessionId:plugin.sid});
  let lg=adapter();
  const cert=await readFile(env.certPath),key=await readFile(env.keyPath);
  const tls={cert,key,ca:cert},controllerFingerprint256=new X509Certificate(cert).fingerprint256;
  const grant=async()=>({expiresAt:Date.now()+30000});
  const terminal:ConnectorAuthority['confirmTerminal']=async(identity,nativeRunId,signal)=>{
    const observed=await oc.inspect(nativeRunId,identity.nativeSessionId,signal);
    if(observed.status!=='completed') return null;
    await stopGateway(container,signal);
    const servedModel=oc.writerExited(nativeRunId,identity.nativeSessionId);
    assert.equal(servedModel,model);
    return {nativeRunId,writerExited:true,servedModel};
  };
  const first=openHermesConnector({tls,controllerFingerprint256,binding:native.b,stateDirectory:claw,harness:'openclaw',hermes:oc,
    authority:{ready:signal=>oc.ready(signal),authorize:grant,authorizeStop:grant,authorizeInteraction:grant,
      hasNativeSession:(identity,signal)=>oc.hasNativeSession(identity.nativeSessionId,signal),
      confirmTerminal:terminal,requestStop:(identity,id,signal,natural)=>
        natural ? terminal(identity,id,signal) : Promise.resolve(null)}});
  const connector=()=>openHermesConnector({tls,controllerFingerprint256,binding:plugin.b,stateDirectory:graph,harness:'plugin-langgraph',
    hermes:lg,authority:externalPlugin(lg)});
  let second=connector();
  const config=join(env.temp,'programs-worker.json');
  const workerTarget=(slot:Target,harness:string,port:number)=>({binding:slot.b,harness,
    origin:'https://127.0.0.1:'+port,caFile:env.certPath,certFile:env.certPath,keyFile:env.keyPath});
  await writeFile(config,JSON.stringify({targets:[workerTarget(native,'openclaw',10079),workerTarget(plugin,'plugin-langgraph',10093)],
    concurrency:1,pollIntervalMs:100}),{flag:'wx',mode:0o600});
  let worker:Awaited<ReturnType<typeof loadHermesWorker>>|undefined;
  try {
    await listen(bridge,10071);
    await listen(provider,10072);
    const child=spawn(process.execPath,[resolve('deploy/workbench/sdk-provider.mjs'),'langgraph',file,'10092'],
      {cwd:home,env:{PATH:sdk+':'+process.env.PATH,HOME:home,TMPDIR:home,LANG:'en_US.UTF-8',PYTHONDONTWRITEBYTECODE:'1',
        OPENAI_MODEL_NAME:model,OPENAI_API_KEY:apiKey,OPENAI_BASE_URL:'http://127.0.0.1:10072/v1',
        NO_PROXY:'127.0.0.1,localhost',LANGSMITH_TRACING:'false'},stdio:'ignore'});
    try {
      const deadline=Date.now()+65000;
      while(!await lg.ready(AbortSignal.timeout(1000))) {
        assert.ok(child.exitCode===null && child.signalCode===null && Date.now()<deadline,'LangGraph provider failed to start');
        await delay(150);
      }
      assert.equal(requests.length,0);
      // The container's HTTP health route can come up before the WebSocket
      // challenge. Only retry the cold handshake, never create or send.
      for(let attempt=1;;attempt++) {
        try {
          assert.ok(await oc.ready(AbortSignal.timeout(10000)),'OpenClaw did not pass its native handshake');
          break;
        } catch (error) {
          if(attempt>=4 || !(error instanceof Error) ||
            !['gateway_closed','gateway_request_unconfirmed'].includes(error.message)) throw error;
          await delay(500);
        }
      }
      await listen(first.server,10079);
      await listen(second.server,10093);
      worker=await loadHermesWorker(config,env.workerDatabase);
      await Promise.race([run(),interrupted.promise]);
      assert.equal(calls.filter(c=>c==='sessions.create').length,1);
      assert.equal(calls.filter(c=>c==='chat.send').length,1);
      assert.deepEqual(requests,followUp?[true,true]:[true]);
      assert.ok(pending);
      assert.ok(turnIds('completed',requests.length).includes(pending));
      return {connector:'plugin-langgraph',states:['unknown','completed'],sameTurn:true,modelRequests:requests.length};
    } finally {
      await worker?.stop();
      if(child.exitCode===null && child.signalCode===null) {
        const ended=once(child,'exit');
        child.kill();
        const force=setTimeout(()=>child.kill('SIGKILL'),3000);
        try {await ended;} finally {clearTimeout(force);}
      }
    }
  } finally {
    await Promise.all([first.close(),second.close()]);
    oc.close();
    await lg.close();
    bridge.close();
    provider.close();
  }
}
