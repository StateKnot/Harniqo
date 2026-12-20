import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rename, mkdir, mkdtemp, readFile, realpath, rm, writeFile, stat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairDevice } from './openclaw-entrypoint.mjs';
import { enroll } from './openclaw-device.mjs';
import { openHermesConnector } from '../../apps/runner/hermes-connector/index.ts';
import { provision,publish } from './openclaw-provision.mjs';
import { bindingKeys } from '../../apps/control-plane/workbench-worker/managed-targets.ts';
import { Transcript } from '../../apps/runner/hermes-connector/openclaw.fixture.ts';
import * as code from './opencode-provision.mjs';
import { OpenCodeFixture } from '../../apps/runner/hermes-connector/opencode.fixture.ts';
import { verifyOpenCodeRuntime } from '../../apps/runner/hermes-connector/opencode-runtime.ts';
import { OpenCodeAdapter } from '../../packages/adapters/opencode/adapter.ts';
import { openClawImages, openCodeImage } from '../../apps/runner/hermes-connector/docker-authority.ts';
import { verifyOpenClawRuntime } from '../../apps/runner/hermes-connector/openclaw-runtime.ts';
import { OpenClawAdapter } from '../../packages/adapters/openclaw/adapter.ts';

async function setup(t,approval) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'harniqo-oc-deploy-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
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
  const profile={...Object.fromEntries(bindingKeys.filter(k=>k!=='instanceGeneration').map(k=>[k,randomUUID()])),
    sessionId:randomUUID(),deploymentId:randomUUID(),inputSnapshotId:randomUUID(),name:'test',harness:'openclaw',
    ...(approval?{outputApproval:true}:{})};
  await put('seed.json',JSON.stringify({profile,identities:[{issuer:'https://example.invalid',subject:'subject',
    principalId:profile.principalId,canRead:true,canSubmit:true}],budget:{organizationRunLimit:2,projectRunLimit:2,concurrentLimit:1}}));
  const spec={networkId:'a'.repeat(64),nativePort:10016,connectorPort:10078,imageId:openClawImages[Number(approval)]};
  await put('deployment.json',JSON.stringify(spec));
  await put('model.json',JSON.stringify({model:'fixture-model',base_url:'https://models.invalid/v1'}));
  const secret=randomUUID();
  await put('model-api-key',secret);
  const calls=[];
  const run=async(...args)=>{
    calls.push(args);
    if (args[0]==='image') return spec.imageId+' linux amd64';
    if (args[0]==='network') return spec.networkId+' bridge';
    assert.equal(args[0],'create');
    return 'c'.repeat(64);
  };
  return {root,run,spec,secret,calls,profile,put};
}

function relay(options,gateway,retry=false) {
  const input=new PassThrough(),output=new PassThrough();
  const frames=[];
  input.on('data',chunk=>frames.push(JSON.parse(chunk.toString())));
  const result=enroll(options,output,input,AbortSignal.timeout(3000));
  pairDevice(input,output,()=>output.end(),options.outputApproval,()=>{
    if (!retry) return gateway.create();
    retry=false;
    const early=new Transcript();
    early.send=raw=>early.frame({type:'res',id:JSON.parse(raw).id,ok:false,
      error:{code:'UNAVAILABLE',details:{reason:'startup-sidecars'}}});
    return early.create();
  });
  return result.finally(()=>input.end()).then(id=>({id,frames}));
}

for (const approval of [false,true]) test('dedicated enrollment and stopped deployment, approval='+approval,async t=>{
  const {root,run,spec,secret,calls,profile}=await setup(t,approval);
  const g=new Transcript();
  if (approval) {g.approveOutputs=true;g.scopes.push('operator.approvals');}
  let pairedOptions;
  const pair=async(args,options)=>{
    assert.equal(args[0],'run');
    assert.equal(args[args.indexOf('--network')+1],'none');
    assert.equal(args.at(-1),'--pair-device');
    assert.ok(!args.includes('--publish'));
    assert.ok(!args.some(arg=>arg.includes('connector-state') || arg.includes(options.token) || arg.includes(secret)));
    pairedOptions=options;
    g.expectedToken=options.token;
    const {id,frames}=await relay(options,g,true);
    assert.deepEqual(frames.map(f=>f.method),['connect','connect',...(approval?['tools.catalog']:[])]);
    assert.ok(!JSON.stringify(frames).includes('PRIVATE KEY'));
    assert.equal(id,g.device);
    return id;
  };
  const verify=async(config,options)=>{
    const args=calls.at(-1);
    const value=k=>args[args.indexOf(k)+1];
    assert.equal(value('--publish'),'127.0.0.1:10016:18789');
    assert.equal(value('--network'),spec.networkId);
    assert.ok(!args.includes('--pair-device'));
    const labels=Object.fromEntries(args.filter(a=>a.startsWith('org.harniqo.')).map(a=>a.split('=')));
    const facts={entrypoint:[value('--entrypoint')],user:value('--user'),cmd:args.slice(args.indexOf(spec.imageId)+1),
      network:spec.networkId,networkId:labels['org.harniqo.network-id'],deviceId:labels['org.harniqo.device-id'],
      modelDigest:labels['org.harniqo.model-sha256'],ports:{'18789/tcp':[]},publishAll:false,tmpfs:{'/tmp':'rw'},
      mounts:args.filter(a=>a.startsWith('type=bind')).map(a=>{
        const [,src,dst,mode]=a.split(',');
        return {Type:'bind',Source:src.slice(4),Destination:dst.slice(4),RW:mode!=='readonly'};
      })};
    const adapter=new OpenClawAdapter({...options,socket:g.create});
    const check=changes=>verifyOpenClawRuntime({...facts,...changes},config.workspaceDirectory,adapter,options.token);
    try {
      await check({});
      assert.equal(await adapter.ready(AbortSignal.timeout(1000)),true);
      for (const changes of [{deviceId:'other'},{network:'host'},{running:true,networks:{other:{NetworkID:'other'}}},{modelDigest:'other'},{cmd:[]},
        {mounts:facts.mounts.slice(1)},{mounts:[...facts.mounts,{Type:'bind',Source:root,Destination:'/data'}]}]) {
        await assert.rejects(check(changes),/access_denied/u);
      }
      return true;
    } finally {adapter.close();}
  };
  const result=await provision(root,{run,pair,verify});
  assert.equal(result.deviceId,g.device);
  assert.equal(result.runtimeInstanceId,profile.runtimeInstanceId);
  assert.ok(!g.calls.includes('chat.send'));
  assert.throws(()=>new OpenClawAdapter({...pairedOptions,binding:{...pairedOptions.binding,projectId:randomUUID()}}),/binding_mismatch/u);
  const read=async name=>{
    assert.equal((await stat(join(root,name))).mode&0o777,0o600);
    const text=await readFile(join(root,name),'utf8');
    assert.ok(!text.includes(secret) && !text.includes(g.expectedToken));
    return JSON.parse(text);
  };
  const connector=await read('connector.json'),target=await read('worker-target.json');
  assert.deepEqual(connector.binding,target.binding);
  assert.equal(target.harness,'openclaw');
  assert.equal(!!target.outputApproval,approval);
  assert.equal(connector.nativeOrigin,'http://127.0.0.1:10016');
  assert.equal(target.origin,'https://127.0.0.1:10078');
  await assert.rejects(provision(root,{run,pair,verify}),/ALREADY_INITIALIZED/u);
  assert.equal(calls.length,3);
  const registry=join(root,'registry');
  await mkdir(registry,{mode:0o700});
  const registered=join(registry,profile.runtimeInstanceId+'.json');
  const client=new OpenClawAdapter({...pairedOptions,socket:g.create});
  const tls={key:await readFile(connector.tls.keyFile),cert:await readFile(connector.tls.certFile),ca:await readFile(connector.tls.caFile)};
  let ready=false;
  const refuse=async()=>{throw Error('no runtime execution during registration');};
  const service=openHermesConnector({...connector,tls,hermes:client,harness:'openclaw',authority:{
    ready:async()=>ready,authorize:refuse,authorizeStop:refuse,requestStop:refuse,confirmTerminal:refuse,
    authorizeInteraction:refuse,hasNativeSession:refuse}});
  try {
    await new Promise((resolve,reject)=>service.server.once('error',reject).listen(connector.port,connector.host,resolve));
    await assert.rejects(publish(root,registry),/TARGET_NOT_READY/u);
    await assert.rejects(stat(registered),{code:'ENOENT'});
    ready=true;
    assert.equal((await publish(root,registry)).registered,true);
    assert.equal((await publish(root,registry)).registered,true);
    assert.deepEqual(JSON.parse(await readFile(registered,'utf8')),target);
    target.binding.projectId=randomUUID();
    await writeFile(join(root,'worker-target.json'),JSON.stringify(target));
    await assert.rejects(publish(root,registry),/TARGET_BINDING_MISMATCH/u);
    assert.equal(JSON.parse(await readFile(registered,'utf8')).binding.projectId,profile.projectId);
  } finally { await service.close(); client.close(); }
});

test('deployment refuses reserved port, admin scope and never publishes unverified targets',async t=>{
  const {root,run,calls,spec,put}=await setup(t,false);
  await put('deployment.json',JSON.stringify({...spec,nativePort:10023}));
  await assert.rejects(provision(root,{run}),/INVALID_OPENCLAW_PROFILE/u);
  assert.equal(calls.length,0);
  await put('deployment.json',JSON.stringify(spec));
  await assert.rejects(provision(root,{run,pair:async(_,options)=>{
    const g=new Transcript();
    g.expectedToken=options.token;
    g.scopes.push('operator.admin');
    return (await relay(options,g)).id;
  }}),/DEVICE_REJECTED/u);
  assert.deepEqual(calls.map(c=>c[0]),['image','network']);
  for (const name of ['connector.json','worker-target.json']) await assert.rejects(stat(join(root,name)),{code:'ENOENT'});
});

for (const [stopped,approval] of [[true,false],[true,true],[false,true]]) test(
  'OpenCode provisions a single Session and checks writer exit before publishing, stopped='+stopped+', approval='+approval,async t=>{
  const {root,run,spec,put,calls,secret}=await setup(t,false);
  const load=async name=>JSON.parse(await readFile(join(root,name),'utf8'));
  const seed=await load('seed.json');
  seed.profile.harness='opencode';
  if (approval) seed.profile.outputApproval=true;
  await rename(join(root,'seed.json'),join(root,'seed-input.json'));
  await put('seed-input.json',JSON.stringify(seed));
  spec.imageId=openCodeImage;
  spec.nativePort=10085;
  await put('deployment.json',JSON.stringify(spec));
  const server=new OpenCodeFixture();
  t.after(()=>server.close());
  const docker=async(...args)=>{
    if (!['start','stop','inspect'].includes(args[0])) return run(...args);
    calls.push(args);
    const id='c'.repeat(64);
    assert.equal(args.at(-1),id);
    if (args[0]==='start') {
      server.password=await readFile(join(root,'native-api-token'),'utf8');
      await server.listen({},spec.nativePort);
    }
    return args[0]==='inspect'?id+(stopped?' false 0':' true 5'):id;
  };
  const verify=async config=>{
    const args=calls.find(args=>args[0]==='create');
    assert.equal(args.at(-1),openCodeImage);
    assert.ok(args.includes('127.0.0.1:10085:4096'));
    assert.ok(!args.includes('--entrypoint'));
    assert.ok(!JSON.stringify(args).includes(secret));
    const facts={entrypoint:['python3','/opt/harniqo/entrypoint.py'],cmd:null,workdir:'/data/workspace',
      user:args[args.indexOf('--user')+1],network:spec.networkId,networkId:spec.networkId,
      modelDigest:args.find(a=>a.startsWith('org.harniqo.model-sha256=')).split('=')[1],
      ports:{'4096/tcp':[]},publishAll:false,tmpfs:{'/tmp':'rw'},
      mounts:args.filter(a=>a.startsWith('type=bind')).map(a=>{
        const [,src,dst,mode]=a.split(',');
        return {Type:'bind',Source:src.slice(4),Destination:dst.slice(4),RW:mode!=='readonly'};
      })};
    const check=changes=>verifyOpenCodeRuntime({...facts,...changes},config.workspaceDirectory,config.opencodeModel,server.password);
    await check({});
    for (const change of [{entrypoint:['sh']},{modelDigest:'other'},{ports:{'18789/tcp':[]}},
      {mounts:facts.mounts.map(m=>({...m,RW:true}))}]) await assert.rejects(check(change),/access_denied/u);
    return true;
  };
  if (!stopped) {
    await assert.rejects(code.provision(root,{run:docker,verify}),/STOP_UNCONFIRMED/u);
    for (const name of ['seed.json','connector.json','worker-target.json']) await assert.rejects(stat(join(root,name)),{code:'ENOENT'});
    return;
  }
  const result=await code.provision(root,{run:docker,verify});
  assert.equal(result.nativeSessionId,server.id);
  assert.equal((await load('seed.json')).profile.opencodeSessionId,server.id);
  assert.deepEqual(calls.map(c=>c[0]),['image','network','create','start','stop','inspect']);
  await assert.rejects(code.provision(root,{run:docker,verify}),/ALREADY_INITIALIZED/u);
  const config=await load('connector.json');
  assert.equal(!!config.outputApproval,approval);
  assert.equal(server.session.permission.some(p=>p.permission==='edit' && p.action==='ask'),approval);
  const adapter=new OpenCodeAdapter({...config,origin:config.nativeOrigin,model:config.opencodeModel,
    nativeSessionId:config.opencodeSessionId,password:server.password});
  await adapter.attach(server.id);
  assert.equal(server.creates,1);
  const tls={key:await readFile(config.tls.keyFile),cert:await readFile(config.tls.certFile),ca:await readFile(config.tls.caFile)};
  const registry=join(root,'registry');
  await mkdir(registry,{mode:0o700});
  const refuse=async()=>{throw Error('no execution during publication');};
  const service=openHermesConnector({...(approval?{workspaceDirectory:config.workspaceDirectory}:{}),binding:config.binding,tls,controllerFingerprint256:config.controllerFingerprint256,
    stateDirectory:config.stateDirectory,hermes:adapter,harness:'opencode',authority:{ready:async()=>true,authorize:refuse,
      authorizeStop:refuse,requestStop:refuse,confirmTerminal:refuse,authorizeInteraction:refuse,hasNativeSession:refuse}});
  try {
    await new Promise((resolve,reject)=>service.server.once('error',reject).listen(config.port,config.host,resolve));
    assert.equal((await code.publish(root,registry)).registered,true);
    const target=await load('registry/'+result.runtimeInstanceId+'.json');
    assert.equal(target.harness,'opencode');
    assert.equal(!!target.outputApproval,approval);
    seed.profile.opencodeSessionId='ses_'+'a'.repeat(26);
    await put('seed.json',JSON.stringify(seed));
    await assert.rejects(code.publish(root,registry),/TARGET_BINDING_MISMATCH/u);
  } finally {await service.close();adapter.close();}
});
