import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readdir,readFile,mkdtemp,mkdir,writeFile,chmod,realpath,rm} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {isHarness,harnessLabel} from '../../packages/client/harness-id.ts';
import {bindingKeys,parseWorkerTarget} from '../../apps/control-plane/workbench-worker/managed-targets.ts';
import {loadHermesConnector} from '../../apps/control-plane/workbench-connector/index.ts';
import {connectorPaths} from '../../apps/control-plane/workbench-connector/protocol.ts';
import {openHermesConnector} from '../../apps/runner/hermes-connector/index.ts';
import {externalPlugin} from '../../apps/runner/hermes-connector/external-plugin.ts';
import {readNativeEventPage} from '../../apps/runner/hermes-connector/events.ts';
import {protectPage} from '../../apps/runner/hermes-connector/output-credentials.ts';
import {PluginAdapter} from '../../packages/adapters/plugin/adapter.ts';
import {parseManifest,decode,payload,processReceipt,turnDigest,answerStream} from '../../packages/adapters/plugin/protocol.ts';
import {manageRuntime} from './runtime-catalog.mjs';
import {connectPlugin,publish,pluginWorker} from './dedicated-provision.mjs';
import {invocation,finalReply,provider} from './cli-provider.mjs';
import {sdkDeployment,checkSdk} from './sdk-provider.mjs';

const custom={schema:1,id:'plugin-lab-new',version:'1.0.0',path:'/ask',health:'/health',protocol:'json',
  body:{question:'$prompt',session:'$session',run:'$run'},result:'answers.0.text'};
const sse=(...frames)=>frames.map(f=>'data: '+JSON.stringify(f)+'\r\n\r\n').join('');
async function fixture(t) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'harniqo-plugin-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}
async function serve(t,handler,port) {
  const server=createServer(handler);
  await new Promise((resolve,reject)=>server.once('error',reject).listen(port,'127.0.0.1',resolve));
  t.after(()=>server.close());
  return 'http://127.0.0.1:'+port;
}
async function inspect(adapter,id,session) {
  for (let i=0;i<100;i++) {
    const run=await adapter.inspect(id,session);
    if (run.status!=='running') return run;
    await delay(15);
  }
  assert.fail('unresolved turn');
}

test('all bundled recipes serialize user data once and read only a terminal answer',async()=>{
  const ids=new Set();
  for (const file of await readdir(new URL('./plugins/',import.meta.url))) {
    const manifest=parseManifest(JSON.parse(await readFile(new URL('./plugins/'+file,import.meta.url))));
    assert.equal(manifest.id,'plugin-'+file.slice(0,-5));assert.ok(!ids.has(manifest.id));ids.add(manifest.id);
    const prompt='--option 中文 $run',request=payload(manifest,prompt,'s','r');
    assert.ok(JSON.stringify(request).includes(prompt));
    let body;
    switch(manifest.protocol) {
      case 'oao':assert.equal(request.initialMessage,prompt);continue;
      case 'ag-ui':
        body=sse({type:'RUN_STARTED',threadId:'s',runId:'r'},
          {type:'TEXT_MESSAGE_START',messageId:'m',role:'assistant'},
          {type:'TEXT_MESSAGE_CONTENT',messageId:'m',delta:'ok'},
          {type:'TEXT_MESSAGE_END',messageId:'m'},
          {type:'RUN_FINISHED',threadId:'s',runId:'r'});
        assert.throws(()=>decode(manifest,body,'another','s')); break;
      case 'dify-stream':body=sse({event:'agent_message',answer:'ok'},{event:'message_end'});break;
      case 'trueforge':body=sse({type:'turn.created'},{type:'model.message.delta',thread_id:'child',content:'ignored'},
        {type:'model.message.delta',thread_id:'main',content:'ok'},
        {type:'turn.done',state:{status:'done'}});break;
      case 'letta':body=JSON.stringify({messages:[{message_type:'assistant_message',content:'ok'}]});break;
      case 'langgraph':body=JSON.stringify({messages:[{type:'ai',content:'ok'}]});break;
      case 'process': {
        const profile=JSON.parse(await readFile(new URL('./cli-profiles/'+file,import.meta.url)));
        assert.equal(profile.id,request.driver);
        const cmd=invocation(profile,prompt);
        assert.ok(!cmd.args.includes(prompt));
        assert.ok([cmd.stdin,...cmd.args].some(item=>item.endsWith(prompt)));
        const digest=turnDigest('s',prompt);
        body=JSON.stringify({driver:request.driver,session:'s',run:'r',digest,status:'completed',output:'ok'});
        assert.equal(processReceipt(manifest,body,'r','s',digest),'ok');
        assert.throws(()=>processReceipt(manifest,body.slice(0,body.length/2),'r','s',digest));
        continue;
      }
      case 'json':
        body=JSON.stringify({text:'ok',output:manifest.id==='plugin-soat'?{content:'ok'}:'ok',choices:[{message:{content:'ok'}}]});break;
    }
    assert.equal(decode(manifest,body,'r','s'),'ok');
    if (manifest.protocol==='ag-ui' || manifest.protocol==='trueforge') {
      const seen=[];
      const stream=answerStream(manifest,'r','s',delta=>seen.push(delta));
      const end=body.lastIndexOf('data:');
      for (const ch of body.slice(0,end)) stream.push(ch);
      assert.deepEqual(seen,['ok']);
      stream.push(body.slice(end).trimEnd());
      assert.equal(stream.finish(),'ok');
      assert.deepEqual(seen,['ok']);
    }
    assert.throws(()=>decode(manifest,body.slice(0,body.length/2),'r','s'));
  }
  assert.ok(ids.size>=26);
});

test('registration rejects path escapes, file and process privileges and malformed IDs',()=>{
  for (const id of ['x','plugin-','plugin-x/../admin','plugin-constructor.','plugin-x--y','plugin-'+'x'.repeat(43)]) {
    assert.equal(isHarness(id),false);
    assert.throws(()=>connectorPaths(id));
  }
  assert.equal(harnessLabel(custom.id),'插件 · lab-new');
  assert.throws(()=>connectorPaths(custom.id,true));
  for (const patch of [{path:'//outside'},{health:'/../private'},{path:'/x%2fy'},{auth:'command'},
    {origin:'https://outside'},{command:'x'},{body:{prompt:'$env'}},{result:'__proto__'}])
    assert.throws(()=>parseManifest({...custom,...patch}));
});

async function certificates(root) {
  const put=(name,data)=>writeFile(join(root,name),data,{mode:0o600});
  const openssl=(...args)=>execFileSync(process.env.HARNIQO_TEST_OPENSSL??'openssl',args,{cwd:root,stdio:'ignore'});
  openssl('req','-new','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes',
    '-subj','/CN=test','-days','1','-keyout','ca.key','-out','ca.pem','-addext','basicConstraints=critical,CA:TRUE');
  await put('ext','subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n');
  for (const name of ['connector','worker']) {
    openssl('req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-subj','/CN='+name,
      '-keyout',name+'.key','-out','req');
    openssl('x509','-req','-in','req','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial','-days','1','-extfile','ext','-out',name+'.pem');
  }
  for (const name of ['ca.pem','worker.pem','connector.pem']) await chmod(join(root,name),0o600);
}

const dify={schema:1,id:'plugin-lab-stream',version:'1.0.0',path:'/ask',health:'/health',protocol:'dify-stream'};
for(const manifest of [custom,dify])
test(manifest.protocol+' connects, publishes and executes a text turn over mutual TLS without a registry edit',async t=>{
  const streaming=manifest.protocol==='dify-stream';
  const finish=Promise.withResolvers();
  const answer=streaming?'合计 115':'115';
  const root=await fixture(t);
  const put=(name,data)=>writeFile(join(root,name),data,{mode:0o600});
  const json=async name=>JSON.parse(await readFile(join(root,name)));
  const secret=randomUUID();let posts=0;
  const nativeOrigin=await serve(t,async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer '+secret);
    if (req.url==='/health') return res.end('ok');
    assert.equal(req.url,'/ask');posts++;
    let raw='';for await(const ch of req) raw+=ch;
    const body=JSON.parse(raw);
    if(streaming) {
      assert.equal(body.user,profile.sessionId);
      assert.equal(body.query,'汇总 55+60');
      res.writeHead(200,{'content-type':'text/event-stream'});
      const first=Buffer.from(sse({event:'workflow_started',workflow_run_id:'w'},{event:'message',answer:'合计 '}));
      const split=first.indexOf('合')+1;
      res.write(first.subarray(0,split));
      await delay(5);
      res.write(first.subarray(split,first.length-1));
      await delay(5);
      res.write(first.subarray(-1));
      await finish.promise;
      return res.end(sse({event:'message',answer:'115'},{event:'message_end'},
        {event:'workflow_finished',workflow_run_id:'w',data:{status:'succeeded'}}));
    }
    assert.equal(body.session,profile.sessionId);assert.equal(body.question,'汇总 55+60');
    assert.equal(body.run,req.headers['idempotency-key']);
    res.end(JSON.stringify({answers:[{text:'115'}]}));
  },10092); // The runtime matrix reserves 10083 and 10088 for PostgreSQL.
  await certificates(root);
  const profile={...Object.fromEntries(bindingKeys.filter(k=>k!=='instanceGeneration').map(k=>[k,randomUUID()])),
    sessionId:randomUUID(),deploymentId:randomUUID(),inputSnapshotId:randomUUID(),name:'test',harness:manifest.id};
  await put('seed-input.json',JSON.stringify({profile,identities:[{issuer:'https://example.invalid',subject:'subject',
    principalId:profile.principalId,canRead:true,canSubmit:true}],budget:{organizationRunLimit:2,projectRunLimit:2,concurrentLimit:1}}));
  await put('native-api-token',secret);
  const manifestSha256=createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  await put('deployment.json',JSON.stringify({nativeOrigin,connectorPort:10084,manifestSha256}));
  await put('plugin.json','{}');await assert.rejects(connectPlugin(root),/PLUGIN_PIN/);
  await put('plugin.json',JSON.stringify(manifest));await connectPlugin(root);
  const config=await json('connector.json'),target=await json('worker-target.json');
  assert.equal(config.modelKeyFile,config.nativeTokenFile);
  assert.throws(()=>parseWorkerTarget({...target,outputApproval:true}));
  const options={manifest:config.plugin,origin:nativeOrigin,token:secret,stateDirectory:config.stateDirectory,
    sensitive:x=>x.includes(secret),sessionId:config.pluginSessionId};
  const adapter=new PluginAdapter(options);
  const authority=externalPlugin(adapter);
  const tls={key:await readFile(config.tls.keyFile),cert:await readFile(config.tls.certFile),ca:await readFile(config.tls.caFile)};
  const service=openHermesConnector({binding:config.binding,tls,controllerFingerprint256:config.controllerFingerprint256,
    stateDirectory:config.stateDirectory,hermes:adapter,harness:manifest.id,authority,outputSecrets:()=>[secret]});
  const identity={...target.binding,attemptId:randomUUID(),inputSnapshotId:profile.inputSnapshotId,runId:randomUUID(),
    commandId:randomUUID(),leaseGeneration:1,nativeSessionId:'plugin:'+profile.sessionId};
  const input={nativeSessionId:identity.nativeSessionId,text:'汇总 55+60',idempotencyKey:identity.attemptId};
  try {
    const registry=join(root,'registry');
    await mkdir(registry,{mode:0o700});
    await new Promise((resolve,reject)=>service.server.once('error',reject).listen(config.port,config.host,resolve));
    assert.equal((await publish(manifest.id,root,registry)).registered,true);
    const open=await loadHermesConnector(target),signal=AbortSignal.timeout(7000);
    assert.equal(!!(await open.ready(signal)).supportsNativeEvents,streaming);
    assert.equal(await open({...identity,nativeSessionId:'plugin:'+randomUUID()},signal),null);
    const exec=await open(identity,signal);assert.ok(exec);
    await exec.hermes.attach(identity.nativeSessionId,undefined,signal);
    const {nativeRunId}=await exec.hermes.start(input,signal);
    await assert.rejects(exec.hermes.start(input,signal),/access_denied/);
    const sha=createHash('sha256').update(JSON.stringify([input.nativeSessionId,input.text,input.idempotencyKey])).digest('hex');
    assert.deepEqual(await open.lookupStart(identity,sha,signal),{nativeRunId});
    if(streaming) {
      assert.equal(typeof exec.readNativeEvents,'function');
      const first=await exec.readNativeEvents(nativeRunId,null,signal);
      assert.equal(first.state,'idle');
      assert.deepEqual(first.events.map(e=>[e.seq,e.text,e.record?.run_id]),[[0,'合计 ',nativeRunId]]);
      assert.equal((await exec.hermes.inspect(nativeRunId,input.nativeSessionId,signal)).status,'running');
      finish.resolve();
    } else assert.equal(exec.readNativeEvents,undefined);
    const run=await inspect(exec.hermes,nativeRunId,input.nativeSessionId);
    assert.equal(run.output,answer);
    assert.equal(await exec.hermes.readReply(run,signal),answer);
    if(streaming) {
      const rest=await exec.readNativeEvents(nativeRunId,0,signal);
      assert.equal(rest.state,'closed');
      assert.deepEqual(rest.events.map(e=>[e.seq,e.text]),[[1,'115']]);
    }
    assert.equal((await exec.confirmTerminal(nativeRunId,signal)).writerExited,true);
  } finally {finish.resolve();await service.close();await authority.close();}
  const restored=new PluginAdapter(options);
  try {
    const replay=await restored.start(input);
    assert.equal(replay.replayed,true);
    if(streaming) {
      const rows=await Array.fromAsync(restored.followEvents(replay.nativeRunId,null,AbortSignal.timeout(1000)));
      assert.deepEqual(rows.map(e=>[e.seq,e.delta]),[[0,'合计 '],[1,'115']]);
    }
    await assert.rejects(restored.start({...input,text:'different'}),/conflict/);
    assert.equal(posts,1);
  } finally {await restored.close();}
});

test('plugin workers pin the interactive deployment, with separate service, TLS, identity and ledger',async t=>{
  const root=await fixture(t),slot=await fixture(t);
  const primary=randomUUID(),secondary=randomUUID();
  const pin=createHash('sha256').update(JSON.stringify(custom)).digest('hex');
  const profile={...Object.fromEntries(bindingKeys.filter(k=>k!=='instanceGeneration').map(k=>[k,randomUUID()])),
    sessionId:randomUUID(),deploymentId:randomUUID(),inputSnapshotId:randomUUID(),name:'interactive',harness:custom.id};
  const child={...profile,sessionId:randomUUID(),workspaceId:randomUUID(),inputSnapshotId:randomUUID(),
    runtimeInstanceId:randomUUID(),name:'trial'};
  async function prepare(folder,p,connectorPort,token) {
    await certificates(folder);
    const files={'deployment.json':{nativeOrigin:'http://127.0.0.1:'+(connectorPort+1),connectorPort,manifestSha256:pin},
      'plugin.json':custom,'seed-input.json':{profile:p,identities:[{issuer:'https://example.invalid',subject:'tester',
        principalId:p.principalId,canRead:true,canSubmit:true}],budget:{organizationRunLimit:2,projectRunLimit:2,concurrentLimit:1}}};
    for(const [name,value] of Object.entries(files)) await writeFile(join(folder,name),JSON.stringify(value),{mode:0o600});
    await writeFile(join(folder,'native-api-token'),token,{mode:0o600});
    await connectPlugin(folder);
  }
  await prepare(root,profile,10084,primary);
  await prepare(slot,child,10086,secondary);
  const release=randomUUID();
  const policy={model:'fixture',endpoint_ref:randomUUID(),limits:{vcpus:1,memory_mib:1024,disk_mib:8192,
    wall_time_seconds:60,max_output_bytes:2000},environment_sha256:pin,network_sha256:pin,parameters_sha256:pin,
    tool_policy:{read_inputs:false,write_output:'disabled',clarify:false},memory_policy:'disabled'};
  const db={async query(sql,params) {
    assert.match(sql,/harniqo\.add_plugin_worker/);
    assert.deepEqual(params.slice(0,4),[profile.sessionId,release,policy,child]);
    assert.equal(params[4].manifest,pin);
    assert.notEqual(params[4].rootOrigin,params[4].origin);
    for(const text of [primary,secondary,'127.0.0.1',root,slot,'tester']) assert.ok(!JSON.stringify(params).includes(text));
    return {rows:[{session_id:child.sessionId}]};
  }};
  const add=policy=>manageRuntime(db,['add-plugin-worker',release,'/profile',root,slot],async()=>JSON.stringify(policy));
  assert.deepEqual(await add(policy),{session_id:child.sessionId});
  await assert.rejects(add({}),/INVALID_COMPARISON_PROFILE/);
  await assert.rejects(pluginWorker(root,root),/PLUGIN_ISOLATION_REQUIRED/);
  await writeFile(join(slot,'native-api-token'),primary);
  await assert.rejects(add(policy),/PLUGIN_ISOLATION_REQUIRED/);
  await writeFile(join(slot,'native-api-token'),secondary);
  await writeFile(join(slot,'plugin.json'),JSON.stringify({...custom,path:'/changed'}));
  await assert.rejects(add(policy),/PLUGIN_PIN_MISMATCH/);
  await assert.rejects(publish(custom.id,slot,join(slot,'targets')),/PLUGIN_PIN_MISMATCH/);
});

test('the preview limit leaves a boundary event and the complete verified reply intact',async t=>{
  const origin=await serve(t,(_req,res)=>res.end(sse({event:'message',answer:'a'}).repeat(4100)+sse({event:'message_end'})),10082);
  const a=new PluginAdapter({manifest:dify,sessionId:randomUUID(),token:randomUUID(),sensitive:()=>false,
    stateDirectory:await fixture(t),origin});
  try {
    const {nativeRunId}=await a.start({nativeSessionId:a.nativeSessionId,idempotencyKey:randomUUID(),text:'count'});
    const run=await inspect(a,nativeRunId,a.nativeSessionId);
    assert.equal(await a.readReply(run),'a'.repeat(4100));
    const page=await readNativeEventPage(a,nativeRunId,4094,AbortSignal.timeout(1500));
    assert.deepEqual(page.events.map(e=>e.seq),[4095,4096]);
    assert.equal(page.state,'truncated');
  } finally {await a.close();}
});

test('a partial workflow is replayable as truncated but never a final answer, stop proof or retry',async t=>{
  let posts=0;
  const origin=await serve(t,(_req,res)=>{
    posts++;
    res.end(sse({event:'workflow_started',workflow_run_id:'one'},{event:'message',answer:'partial'},{event:'message_end'}));
  },10082);
  const a=new PluginAdapter({manifest:dify,sessionId:randomUUID(),token:randomUUID(),sensitive:()=>false,
    stateDirectory:await fixture(t),origin});
  const nativeSessionId=a.nativeSessionId,attemptId=randomUUID(),signal=AbortSignal.timeout(3000);
  const input={nativeSessionId,idempotencyKey:attemptId,text:'count'};
  try {
    const {nativeRunId}=await a.start(input);
    const run=await inspect(a,nativeRunId,nativeSessionId);
    assert.equal(run.status,'unknown');
    const page=await readNativeEventPage(a,nativeRunId,null,signal);
    assert.equal(page.state,'truncated');
    assert.deepEqual(page.events.map(e=>[e.seq,e.text]),[[0,'partial']]);
    await assert.rejects(a.readReply({...run,output:'partial'}),/unverified/);
    assert.equal(await externalPlugin(a).confirmTerminal({nativeSessionId,attemptId},nativeRunId,signal),null);
    assert.deepEqual(await a.start(input),{nativeRunId,replayed:true});
    await assert.rejects(a.start({...input,idempotencyKey:randomUUID()}),/unavailable/);
    assert.equal(posts,1);
  } finally {await a.close();}
});

test('a split credential never reaches previews or history, and a confirmed oversized reply releases the slot',async t=>{
  const secret=randomUUID(),resume=Promise.withResolvers();
  const message=answer=>sse({event:'message',answer});
  let posts=0;
  const origin=await serve(t,async(_req,res)=>{
    posts++;
    if (posts===1) {
      res.write(message(secret.slice(0,9)));
      await resume.promise;
      res.write(message(secret.slice(9)));
    } else res.write(message(posts===2?'界'.repeat(22000):'safe'));
    res.end(sse({event:'message_end'}));
  },10082);
  const a=new PluginAdapter({manifest:dify,sessionId:randomUUID(),token:secret,sensitive:s=>s.includes(secret),
    stateDirectory:await fixture(t),origin});
  const nativeSessionId=a.nativeSessionId,signal=AbortSignal.timeout(5000);
  try {
    for (const [index,status] of ['failed','failed','completed'].entries()) {
      const {nativeRunId}=await a.start({nativeSessionId,idempotencyKey:randomUUID(),text:'count'});
      const page=async()=>protectPage(await readNativeEventPage(a,nativeRunId,null,signal),[secret]);
      if (index===0) {
        const first=await readNativeEventPage(a,nativeRunId,null,signal);
        assert.equal(first.events.length,1);
        assert.deepEqual(protectPage(first,[secret]),{events:[],state:'idle'});
        resume.resolve();
      }
      const run=await inspect(a,nativeRunId,nativeSessionId);
      assert.equal(run.status,status);
      if (status==='failed') {
        assert.equal(run.output,undefined);
        assert.deepEqual(await page(),{events:[],state:'truncated'});
      } else assert.equal(run.output,'safe');
    }
    assert.equal(posts,3);
  } finally {resume.resolve();await a.close();}
});

test('secret echo fails closed and an ambiguous upstream reply cannot authorize a second POST or stop proof',async t=>{
  const root=await fixture(t),secret=randomUUID();let posts=0;
  const origin=await serve(t,(req,res)=>{
    posts++;
    if (posts===1) res.end(JSON.stringify({answers:[{text:secret}]}));
    else {res.writeHead(307,{location:'/redirected'});res.end();}
  },10082);
  const a=new PluginAdapter({manifest:custom,sessionId:randomUUID(),token:secret,sensitive:s=>s.includes(secret),stateDirectory:root,origin});
  const nativeSessionId=a.nativeSessionId;
  try {
    for (const expected of ['failed','unknown']) {
      const attemptId=randomUUID(),input={nativeSessionId,idempotencyKey:attemptId,text:'test'};
      const {nativeRunId}=await a.start(input);
      const result=await inspect(a,nativeRunId,nativeSessionId);
      assert.equal(result.status,expected);
      assert.ok(!JSON.stringify(result).includes(secret));
      if (expected==='unknown') {
        assert.equal(await externalPlugin(a).requestStop({nativeSessionId,attemptId},nativeRunId,AbortSignal.timeout(1000)),null);
        await assert.rejects(a.start({...input,idempotencyKey:randomUUID()}),/unavailable/);
      }
    }
    assert.equal(posts,2);
  } finally {await a.close();}
});

async function processFixture(t,foreground=true) {
  const root=await fixture(t),token=randomUUID(),entry=join(root,'test-turn.mjs');
  await writeFile(entry,`
    import {appendFileSync,existsSync,readFileSync} from 'node:fs';
    import {setTimeout as delay} from 'node:timers/promises';
    const text=readFileSync(0,'utf8');
    appendFileSync(import.meta.dirname+'/calls','1');
    if (text==='fail') { console.log('incomplete');process.exit(7); }
    if (text==='hold') {
      for(let i=0;i<400 && !existsSync(import.meta.dirname+'/release');i++) await delay(20);
    }
    console.log('done');
  `);
  const {manifest}=sdkDeployment('langgraph');
  const service=provider({id:'langgraph',argv:['node',entry],stdin:true,foreground},token);
  await new Promise((resolve,reject)=>service.once('error',reject).listen(10082,'127.0.0.1',resolve));
  t.after(()=>service.close());
  const opts={manifest,token,origin:'http://127.0.0.1:10082',stateDirectory:root,
    sessionId:randomUUID(),sensitive:s=>s.includes(token)};
  const calls=()=>readFile(join(root,'calls'),'utf8').catch(e=>{if(e.code==='ENOENT') return '';throw e;});
  return {opts,service,calls,release:()=>writeFile(join(root,'release'),'')};
}

test('process provider reports a closed failed child and accepts the next instruction',async t=>{
  const {opts,calls}=await processFixture(t);
  const a=new PluginAdapter(opts),nativeSessionId=a.nativeSessionId;
  try {
    const attemptId=randomUUID();
    const {nativeRunId}=await a.start({nativeSessionId,idempotencyKey:attemptId,text:'fail'});
    assert.deepEqual(await inspect(a,nativeRunId,nativeSessionId),{nativeRunId,nativeSessionId,status:'failed'});
    assert.deepEqual(await externalPlugin(a).confirmTerminal({nativeSessionId,attemptId},nativeRunId,AbortSignal.timeout(1000)),
      {nativeRunId,writerExited:true});
    const next=await a.start({nativeSessionId,idempotencyKey:randomUUID(),text:'next'});
    assert.equal((await inspect(a,next.nativeRunId,nativeSessionId)).output,'done');
    assert.equal(await calls(),'11');
  } finally {await a.close();}
});

test('process provider restores a lost response after connector restart without resending the prompt',async t=>{
  const {opts,calls,release,service}=await processFixture(t);
  const requests=[];
  service.on('request',req=>requests.push(req.method+' '+req.url));
  let a=new PluginAdapter(opts);
  const nativeSessionId=a.nativeSessionId,attemptId=randomUUID();
  const input={nativeSessionId,idempotencyKey:attemptId,text:'hold'};
  try {
    const {nativeRunId}=await a.start(input);
    for(let i=0;i<100 && !await calls();i++) await delay(20);
    assert.equal(await calls(),'1');
    await a.close();
    a=new PluginAdapter(opts);
    assert.equal((await a.start(input)).replayed,true);
    assert.equal(await a.recoverStart(nativeSessionId,attemptId,AbortSignal.timeout(1000)),nativeRunId);
    assert.equal(await externalPlugin(a).requestStop({nativeSessionId,attemptId},nativeRunId,AbortSignal.timeout(1000)),null);
    await assert.rejects(a.start({...input,idempotencyKey:randomUUID()}),/unavailable/);
    await release();
    let recovered=await a.inspect(nativeRunId,nativeSessionId);
    for(let i=0;i<100 && recovered.status==='unknown';i++) {
      await delay(20);
      recovered=await a.inspect(nativeRunId,nativeSessionId);
    }
    assert.deepEqual(recovered,{nativeSessionId,nativeRunId,status:'completed',output:'done'});
    const before=requests.length;
    await a.close();
    a=new PluginAdapter(opts);
    assert.equal(await a.readReply(recovered),'done');
    assert.equal(requests.length,before);
    assert.equal(requests.filter(v=>v==='POST /turns').length,1);
    assert.equal(await calls(),'1');
    const headers={authorization:'Bearer '+opts.token,'idempotency-key':nativeRunId,
      'x-harniqo-session':opts.sessionId,'x-harniqo-digest':turnDigest(opts.sessionId,input.text)};
    for(const [key,value] of Object.entries(headers)) {
      const res=await fetch(opts.origin+'/turns',{headers:{...headers,[key]:value+'0'}});
      assert.equal(res.status,key==='authorization'?401:404);
      assert.deepEqual(await res.json(),{});
    }
    const submit=prompt=>fetch(opts.origin+'/turns',{method:'POST',headers,
      body:JSON.stringify(payload(opts.manifest,prompt,opts.sessionId,nativeRunId))});
    assert.equal((await (await submit(input.text)).json()).output,'done');
    assert.equal((await submit('other prompt')).status,409);
    assert.equal(await calls(),'1');
  } finally {await release();await a.close();}
});

test('process provider denies wrong driver before sending any text and never treats a daemon disconnect as failure',async t=>{
  const {opts,calls}=await processFixture(t,false);
  const wrong=new PluginAdapter({...opts,stateDirectory:await fixture(t),manifest:sdkDeployment('ag2').manifest});
  try {
    assert.equal(await wrong.ready(AbortSignal.timeout(2000)),false);
    const {nativeRunId}=await wrong.start({nativeSessionId:wrong.nativeSessionId,idempotencyKey:randomUUID(),text:'private'});
    assert.equal((await inspect(wrong,nativeRunId,wrong.nativeSessionId)).status,'failed');
    assert.equal(await calls(),'');
  } finally {await wrong.close();}
  const a=new PluginAdapter(opts),nativeSessionId=a.nativeSessionId,attemptId=randomUUID();
  try {
    const {nativeRunId}=await a.start({nativeSessionId,idempotencyKey:attemptId,text:'fail'});
    assert.equal((await inspect(a,nativeRunId,nativeSessionId)).status,'unknown');
    assert.equal(await a.ready(AbortSignal.timeout(1000)),false);
    assert.equal(await externalPlugin(a).confirmTerminal({nativeSessionId,attemptId},nativeRunId,AbortSignal.timeout(1000)),null);
    const post=run=>fetch(opts.origin+'/turns',{method:'POST',headers:{
      authorization:'Bearer '+opts.token,'idempotency-key':run},
      body:JSON.stringify(payload(opts.manifest,'fail',opts.sessionId,run))});
    assert.equal((await post(nativeRunId)).status,202);
    assert.equal((await post('run_'+randomUUID().replaceAll('-',''))).status,429);
    assert.equal(await calls(),'1');
  } finally {await a.close();}
});

test('process provider ignores mismatched or missing receipts and filters recovered output',async t=>{
  const token=randomUUID(),session=randomUUID(),manifest=sdkDeployment('langgraph').manifest;
  const input={nativeSessionId:'plugin:'+session,idempotencyKey:randomUUID(),text:'question'};
  const {nativeSessionId}=input;
  let patch={run:'wrong'},posts=0;
  const origin=await serve(t,(req,res)=>{
    if (req.url==='/health') return res.end(JSON.stringify({protocol:'process-v1',driver:'langgraph'}));
    if (req.method==='POST') {posts++;res.writeHead(502);return res.end();}
    if (!patch) {res.writeHead(404);return res.end();}
    res.end(JSON.stringify({driver:'langgraph',run:req.headers['idempotency-key'],session,
      digest:turnDigest(session,input.text),status:'completed',output:'answer',...patch}));
  },10082);
  const a=new PluginAdapter({token,origin,manifest,sessionId:session,stateDirectory:await fixture(t),sensitive:s=>s.includes(token)});
  try {
    const {nativeRunId}=await a.start(input);
    assert.equal((await inspect(a,nativeRunId,nativeSessionId)).status,'unknown');
    for(patch of [null,{driver:'ag2'},{session:randomUUID()},{digest:'wrong'},{status:'failed'},{status:'running'}]) {
      assert.equal((await a.inspect(nativeRunId,nativeSessionId)).status,'unknown');
    }
    patch={output:token};
    assert.deepEqual(await a.inspect(nativeRunId,nativeSessionId),{nativeSessionId,nativeRunId,status:'failed'});
    assert.equal(posts,1);
  } finally {await a.close();}
});

test('OAO polls a single durable run, validates the cursor and reads the final assistant message',async t=>{
  const root=await fixture(t),token=randomUUID(),id=randomUUID(),project=randomUUID();
  let posts=0,reads=0;
  const origin=await serve(t,(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer '+token);
    const base='/v1/projects/'+project;
    if (req.method==='POST') {
      posts++;assert.equal(req.url,base+'/sessions');res.statusCode=202;
      res.end(JSON.stringify({latestRunId:id,run:{id}}));return;
    }
    const run=base+'/runs/'+id;
    if (req.url===run) res.end(JSON.stringify({id,state:reads++?'completed':'running'}));
    else if (req.url===run+'/messages') res.end(JSON.stringify({data:[{role:'user',content:'q'}],pageInfo:{hasMore:true,nextCursor:'a&b'}}));
    else {
      assert.equal(req.url,run+'/messages?cursor=a%26b');
      res.end(JSON.stringify({data:[{role:'assistant',content:'answer',runId:id}],pageInfo:{hasMore:false}}));
    }
  },10091);
  const manifest={schema:1,id:'plugin-oao',version:'1.0.0',protocol:'oao',path:'/v1/projects/'+project+'/sessions',
    agentVersionId:randomUUID(),health:'/health'};
  const adapter=new PluginAdapter({manifest,origin,sessionId:randomUUID(),token,stateDirectory:root,sensitive:()=>false});
  try {
    const {nativeSessionId}=adapter;
    const {nativeRunId}=await adapter.start({nativeSessionId,idempotencyKey:randomUUID(),text:'q'});
    const result=await inspect(adapter,nativeRunId,nativeSessionId);
    assert.equal(result.output,'answer');assert.equal(posts,1);assert.equal(reads,2);
  } finally {await adapter.close();}
});

test('public Harness RPC waits for a matching idle end_turn and ignores thought chunks',async()=>{
  const {EventEmitter}=await import('node:events');
  const {turn}=await import('./tencent-turn.mjs');
  for (const stopReason of ['end_turn','cancelled']) {
    const sent=[],ws=Object.assign(new EventEmitter(),{send:line=>sent.push(JSON.parse(line)),terminate(){}});
    const pending=turn(ws,'input');
    const frame=m=>ws.emit('message',Buffer.from(JSON.stringify({jsonrpc:'2.0',...m})));
    const update=u=>frame({method:'session/update',params:{sessionId:'s',update:u}});
    ws.emit('open');
    frame({id:1,result:{protocolVersion:1}});frame({id:2,result:{sessionId:'s'}});frame({id:3,result:{}});
    assert.deepEqual(sent.map(m=>m.method),['initialize','initialized','session/new','session/prompt']);
    assert.equal(sent[3].params.prompt[0].text,'input');
    update({sessionUpdate:'state_update',state:'running'});
    update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'ignore'}});
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}});
    update({sessionUpdate:'state_update',state:'idle',stopReason});
    if (stopReason==='end_turn') assert.equal(await pending,'ok');
    else await assert.rejects(pending,/unverified/);
  }
});

test('installed deployment directory accepts exactly the shared native and plugin identifiers',async()=>{
  const {contractValidator}=await import('../../packages/contracts/validation.ts');
  const list=contractValidator('WorkbenchDeploymentList');
  const {cases}=JSON.parse(await readFile(new URL('../../packages/contracts/fixtures/cases.json',import.meta.url)));
  const target=cases.find(c=>c.id==='valid-WorkbenchDeploymentTarget').instance;
  const names=await readdir(new URL('./plugins/',import.meta.url));
  for (const harness of [custom.id,...names.map(n=>'plugin-'+n.slice(0,-5)),'openclaw','opencode','octop',
    'plugin-a','plugin-'+'a'.repeat(41),'plugin-'+'a'.repeat(42),'plugin-a-','plugin-A','plugin-a--b','plugin-','other']) {
    assert.equal(list({deployments:[target,{...target,id:randomUUID(),harness}]}),isHarness(harness),harness);
  }
});

test('structured CLI results exclude thoughts and incomplete or failed responses',()=>{
  const stream=(...events)=>events.map(e=>JSON.stringify(e)).join('\n');
  const cline={format:'cline'},kilo={format:'kilo'};
  const thought={type:'reasoning',part:{text:'private'}};
  const first={type:'step_start'},end={type:'step_finish'};
  const text={type:'text',part:{text:'answer'}};
  assert.equal(finalReply(cline,stream(thought,{type:'run_result',finishReason:'completed',text:'answer'})),'answer');
  assert.equal(finalReply(kilo,stream(first,text,end,first,thought,text,end)),'answer');
  for (const output of [stream(first,text),stream(first,thought,end),stream(first,text,{type:'error'},end),'broken']) {
    assert.throws(()=>finalReply(kilo,output));
  }
  assert.throws(()=>finalReply(cline,stream({type:'run_result',finishReason:'cancelled',text:'discard'})));
});

test('TrueForge main-thread reasoning and metadata frames never become text or interrupt the reply',async()=>{
  const manifest=parseManifest(JSON.parse((await readFile(new URL('./plugins/trueforge.json',import.meta.url),'utf8')).replace('REPLACE','agent')));
  const seen=[];
  const stream=answerStream(manifest,'r','s',delta=>seen.push(delta));
  const frame={type:'model.message.delta',thread_id:'main'};
  stream.push(sse({type:'turn.created'},{type:'model.message',thread_id:'main'},
    {...frame,reasoning_content:'unpublished'},{...frame,reasoning_content:'internal'}));
  assert.deepEqual(seen,[]);
  stream.push(sse({...frame,content:'sum '},{...frame,thread_id:'other',content:'ignored'},
    {...frame,content:'25'},frame));
  assert.deepEqual(seen,['sum ','25']);
  stream.push(sse({type:'turn.done',state:{status:'done'}}));
  assert.equal(stream.finish(),'sum 25');
  assert.throws(()=>decode(manifest,sse({type:'turn.created'},{...frame,content:'partial'},frame),'r','s'));
});

test('Dify Chatflow requires both message end and success of the same workflow',async()=>{
  const manifest=JSON.parse(await readFile(new URL('./plugins/dify.json',import.meta.url)));
  const start={event:'workflow_started',workflow_run_id:'w'};
  const answer={event:'message',answer:'ok'},end={event:'message_end'};
  const finish={event:'workflow_finished',workflow_run_id:'w',data:{status:'succeeded'}};
  const turn=(...events)=>decode(manifest,events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),'r','s');
  assert.equal(turn(start,answer,end,finish),'ok');
  assert.equal(turn(start,answer,finish,end),'ok');
  assert.throws(()=>turn(start,answer,end));
  assert.throws(()=>turn(start,answer,end,{...finish,data:{status:'failed'}}));
  assert.throws(()=>turn(start,answer,end,{...finish,workflow_run_id:'other'}));
  assert.throws(()=>turn(start,answer,end,finish,answer));
  assert.throws(()=>turn(start,answer,end,finish,finish));
});

test('provider-owned SDKs generate matching manifests and preserve stdin verbatim',async()=>{
  const files=await readdir(new URL('./sdk/',import.meta.url));
  const ids=files.filter(n=>n.startsWith('run-')).map(n=>n.slice(4,n.lastIndexOf('.')));
  assert.ok(ids.length>=13);
  for (const id of ids) {
    const {manifest,profile}=sdkDeployment(id);
    const prompt='/status\n--help 中文';
    const request=payload(manifest,prompt,'s','r');
    assert.deepEqual(request,{driver:id,prompt,session:'s',run:'r'});
    const cmd=invocation(profile,request.prompt);
    assert.equal(cmd.stdin,prompt);
    assert.equal(cmd.args.length,1);
    const digest=turnDigest('s',prompt);
    assert.equal(processReceipt(manifest,JSON.stringify({driver:id,session:'s',run:'r',digest,status:'completed',output:'done'}),
      'r','s',digest),'done');
  }
  for (const id of ['../cli-provider','missing-sdk','aider.py','copaw/../pi','']) {
    assert.throws(()=>sdkDeployment(id));
  }
  assert.throws(()=>invocation({id:'unsafe',argv:['app'],stdin:true,format:'typo'},'test'));
});

test('an absent CLI or script cannot advertise a healthy provider',async t=>{
  const root=await fixture(t);
  const create=argv=>provider({id:'sample',stdin:true,argv},randomUUID());
  assert.throws(()=>create(['missing-'+randomUUID()]),/missing_provider_program/);
  assert.throws(()=>create(['node',join(root,'absent.mjs')]),/missing_provider_entrypoint/);
  assert.throws(()=>create(['python3',root]),/missing_provider_entrypoint/);
  const file=join(root,'entry.mjs');
  await writeFile(file,'throw Error("must never run during a CLI check");');
  const server=create(['node',file]);
  assert.equal(server.listening,false);
  server.close();
});

test('startup imports Python SDK symbols once without executing a prompt or printing diagnostics',async t=>{
  const root=await fixture(t);
  const {profile}=sdkDeployment('langgraph');
  const env={PATH:process.env.PATH,HOME:root,PYTHONPATH:root,OPENAI_API_KEY:randomUUID(),
    OPENAI_BASE_URL:'http://127.0.0.1:10081/v1',OPENAI_MODEL_NAME:'local'};
  for (const patch of [{OPENAI_API_KEY:' '},{OPENAI_MODEL_NAME:''},{OPENAI_BASE_URL:'invalid'}]) {
    assert.throws(()=>checkSdk(profile,{...env,...patch}),/invalid_provider_configuration/);
  }
  await mkdir(join(root,'langgraph'));
  await writeFile(join(root,'langgraph','__init__.py'),'');
  const module=join(root,'langgraph','prebuilt.py');
  await writeFile(module,'import os\nraise ImportError(os.environ["OPENAI_API_KEY"])');
  assert.throws(()=>checkSdk(profile,env),e=>e.message==='provider_sdk_unavailable'&&
    !e.stack.includes(env.OPENAI_API_KEY)&&!e.cause);
  await writeFile(module,'def create_react_agent(*args,**kwargs): raise RuntimeError("unexpected turn")');
  const client=join(root,'langchain_openai.py');
  await writeFile(client,'# incompatible API');
  assert.throws(()=>checkSdk(profile,env),/provider_sdk_unavailable/);
  await writeFile(client,'def ChatOpenAI(**kwargs): raise RuntimeError("unexpected model construction")');
  checkSdk(profile,env);
  checkSdk(profile,{...env,OPENAI_BASE_URL:'https://example.invalid/v1'});
});

test('Letta readiness checks the installed program without starting a local agent',async t=>{
  const root=await fixture(t);
  const {profile}=sdkDeployment('letta');
  const env={PATH:root,HOME:root,OPENAI_API_KEY:randomUUID(),
    OPENAI_BASE_URL:'http://127.0.0.1:10081/v1',OPENAI_MODEL_NAME:'local'};
  const probe={...profile,argv:[process.execPath,profile.argv[1]]};
  const file=join(root,'letta');
  assert.throws(()=>checkSdk(probe,env),/provider_sdk_unavailable/);
  await writeFile(file,'#!/bin/sh\nexit 1\n',{mode:0o600});
  assert.throws(()=>checkSdk(probe,env),/provider_sdk_unavailable/);
  await chmod(file,0o700);
  checkSdk(probe,env);
});

test('SDK reply channel stays clean through Python exit callbacks',()=>{
  const script=`
import atexit,sys
sys.path.insert(0,sys.argv[1])
from bridge import serve
async def turn(prompt, model, base, key):
    atexit.register(print, "progress at exit")
    print("progress during turn")
    return prompt
serve(lambda: turn)
`;
  const stdout=execFileSync('python3',['-B','-c',script,fileURLToPath(new URL('./sdk/',import.meta.url))],{
    input:'/hello',encoding:'utf8',stdio:['pipe','pipe','pipe'],
    env:{...process.env,OPENAI_API_KEY:'test-only-key',OPENAI_MODEL_NAME:'test',OPENAI_BASE_URL:'http://localhost'},
  });
  assert.equal(stdout,'/hello');
});

test('SDK token counts survive a connector restart and never come from text or a partial turn',async t=>{
  const root=await fixture(t),token=randomUUID(),{manifest,profile}=sdkDeployment('langgraph');
  const wrapper=join(root,'entry.py');
  await writeFile(wrapper,`import os,runpy,sys,types
entry=${JSON.stringify(profile.argv[1])}
sys.path.insert(0,os.path.dirname(entry))
os.environ.update(OPENAI_MODEL_NAME="test",OPENAI_BASE_URL="http://localhost",OPENAI_API_KEY="test-only")
class Agent:
 def invoke(self,data):
  prompt=data['messages'][0][1]
  usage=dict(input_tokens=9,output_tokens=4,total_tokens=13,input_token_details={'cache_read':3})
  if prompt=='inconsistent': usage['total_tokens']=10
  if prompt=='absent': usage=None
  reply=types.SimpleNamespace(content=prompt,usage_metadata=usage)
  return {'messages': [object()] + ([reply] if prompt=='multiple' else []) + [reply]}
sys.modules['langgraph.prebuilt']=types.SimpleNamespace(create_react_agent=lambda model,tools: Agent())
sys.modules['langchain_openai']=types.SimpleNamespace(ChatOpenAI=lambda **kw: None)
runpy.run_path(entry)
`);
  assert.equal(execFileSync('python3',['-B',wrapper],{input:'legacy',encoding:'utf8'}),'legacy');
  const service=provider({...profile,argv:['python3',wrapper]},token);
  await new Promise((resolve,reject)=>service.once('error',reject).listen(10082,'127.0.0.1',resolve));
  t.after(()=>service.close());
  const opts={manifest,token,origin:'http://127.0.0.1:10082',stateDirectory:root,sessionId:randomUUID(),sensitive:s=>s.includes(token)};
  let a=new PluginAdapter(opts);
  const nativeSessionId=a.nativeSessionId;
  try {
    const text='{"tokens":{"input":99,"output":1,"total":100}}';
    const {nativeRunId}=await a.start({nativeSessionId,idempotencyKey:randomUUID(),text});
    const turn=await inspect(a,nativeRunId,nativeSessionId);
    assert.equal(turn.output,text);
    assert.deepEqual(turn.tokens,{input:9,output:4,total:13});
    await a.close();
    a=new PluginAdapter(opts);
    for (const prompt of ['absent','inconsistent','multiple']) {
      const next=await a.start({nativeSessionId,idempotencyKey:randomUUID(),text:prompt});
      const run=await inspect(a,next.nativeRunId,nativeSessionId);
      assert.equal(run.output,prompt);
      assert.equal(run.tokens,undefined);
    }
    assert.deepEqual(await a.inspect(nativeRunId,nativeSessionId),turn);
  } finally {await a.close();}
});

test('process usage is bound to the recovered receipt and invalid counters stay unknown',async t=>{
  const sessionId=randomUUID(),token=randomUUID(),{manifest}=sdkDeployment('langgraph');
  let posts=0,tokens={input:8,output:2,total:10};
  const origin=await serve(t,(req,res)=>{
    if(req.url==='/health') return res.end(JSON.stringify({protocol:'process-v1',driver:'langgraph'}));
    if(req.method==='POST') {posts++;res.writeHead(202);res.end();return;}
    res.end(JSON.stringify({driver:'langgraph',run:req.headers['idempotency-key'],session:sessionId,
      digest:req.headers['x-harniqo-digest'],status:'completed',output:'ok',tokens}));
  },10082);
  const a=new PluginAdapter({manifest,origin,token,sessionId,stateDirectory:await fixture(t),sensitive:()=>false});
  const nativeSessionId=a.nativeSessionId;
  try {
    const submit=async()=>{
      const {nativeRunId}=await a.start({nativeSessionId,idempotencyKey:randomUUID(),text:'example'});
      const turn=await inspect(a,nativeRunId,nativeSessionId);
      assert.equal(turn.output,'ok');
      return turn.tokens;
    };
    assert.deepEqual(await submit(),tokens);
    const malformed=[null,{},'12',{input:10},{...tokens,input:0},{...tokens,input:1.5},{...tokens,total:'10'},
      {...tokens,total:9},{...tokens,output:-1},{...tokens,total:2**53},{...tokens,other:true}];
    for(tokens of malformed) assert.equal(await submit(),undefined);
    assert.equal(posts,malformed.length+1);
  } finally {await a.close();}
});
