import { externalOpenCode } from '../../apps/runner/hermes-connector/external-opencode.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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

for (const [stopped,approval,privateCa=false,guarded=true] of [[true,false],[true,true],[false,true],[true,false,true],[true,false,false,false]]) test(
  'OpenCode provisions a single Session and checks writer exit before publishing, stopped='+stopped+', approval='+approval+', private CA='+privateCa+', guarded='+guarded,async t=>{
  const {root,run,spec,put,calls,secret}=await setup(t,false);
  const load=async name=>JSON.parse(await readFile(join(root,name),'utf8'));
  const seed=await load('seed.json');
  seed.profile.harness='opencode';
  if (approval) seed.profile.outputApproval=true;
  await rename(join(root,'seed.json'),join(root,'seed-input.json'));
  await put('seed-input.json',JSON.stringify(seed));
  const ca=await readFile(join(root,'ca.pem'),'utf8');
  if (privateCa) {
    await put('gateway-ca.pem',ca);
    spec.gatewayCaSha256=createHash('sha256').update(ca).digest('hex');
  }
  spec.imageId=openCodeImage;
  spec.nativePort=10085;
  await put('deployment.json',JSON.stringify(spec));
  const server=new OpenCodeFixture();
  server.guarded=guarded;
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
    assert.deepEqual(args.slice(-4),['--entrypoint','python3',openCodeImage,'/opt/harniqo/opencode-provider.py']);
    assert.ok(args.includes('127.0.0.1:10085:4096'));
    assert.ok(!JSON.stringify(args).includes(secret));
    const facts={entrypoint:['python3'],cmd:[args.at(-1)],workdir:'/data/workspace',
      user:args[args.indexOf('--user')+1],network:spec.networkId,networkId:spec.networkId,
      modelDigest:args.find(a=>a.startsWith('org.harniqo.model-sha256=')).split('=')[1],
      ports:{'4096/tcp':[]},publishAll:false,tmpfs:{'/tmp':'rw'},
      mounts:args.filter(a=>a.startsWith('type=bind')).map(a=>{
        const [,src,dst,mode]=a.split(',');
        return {Type:'bind',Source:src.slice(4),Destination:dst.slice(4),RW:mode!=='readonly'};
      })};
    const guard=facts.mounts.find(m=>m.Destination==='/opt/harniqo/opencode-model-guard.mjs');
    assert.equal(guard?.RW,false);
    const trust=facts.mounts.find(m=>m.Destination==='/etc/ssl/certs/ca-certificates.crt');
    assert.equal(!!trust,privateCa);
    const check=changes=>verifyOpenCodeRuntime({...facts,...changes},config.workspaceDirectory,config.opencodeModel,server.password);
    await check({});
    await assert.rejects(check({mounts:facts.mounts.filter(m=>m!==guard)}),/access_denied/u);
    await assert.rejects(check({entrypoint:['python3','/opt/harniqo/entrypoint.py'],cmd:null}),/access_denied/u);
    if (privateCa) {
      assert.equal(trust.RW,false);
      await assert.rejects(check({mounts:facts.mounts.filter(m=>m!==trust)}),/access_denied/u);
      await put('gateway-ca.pem',ca+'\n');
      await assert.rejects(check({}),/access_denied/u);
      await put('gateway-ca.pem',ca);
    }
    for (const change of [{entrypoint:['sh']},{modelDigest:'other'},{ports:{'18789/tcp':[]}},
      {mounts:facts.mounts.map(m=>({...m,RW:true}))}]) await assert.rejects(check(change),/access_denied/u);
    return true;
  };
  if (!guarded) {
    await assert.rejects(code.provision(root,{run:docker,verify}),/opencode_model_guard_required/u);
    assert.equal(server.creates,0);
    assert.ok(calls.some(args=>args[0]==='stop'));
    for (const name of ['seed.json','connector.json','worker-target.json']) await assert.rejects(stat(join(root,name)),{code:'ENOENT'});
    return;
  }
  if (!stopped) {
    await assert.rejects(code.provision(root,{run:docker,verify}),/STOP_UNCONFIRMED/u);
    for (const name of ['seed.json','connector.json','worker-target.json']) await assert.rejects(stat(join(root,name)),{code:'ENOENT'});
    return;
  }
  if (privateCa) {
    await put('deployment.json',JSON.stringify({...spec,gatewayCaSha256:'0'.repeat(64)}));
    await assert.rejects(code.provision(root,{run:docker,verify}),/GATEWAY_CA_MISMATCH/u);
    assert.equal(calls.length,0);
    await put('deployment.json',JSON.stringify(spec));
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

import { createServer } from 'node:http';
import * as octop from './octop-provision.mjs';
import { octopImage } from '../../apps/runner/hermes-connector/docker-authority.ts';
import { openOctopRuntime, verifyOctopRuntime } from '../../apps/runner/hermes-connector/octop-runtime.ts';

for (const [stopped,files,privateCa=false] of [[true,false],[false,false],[true,true],[true,true,true]]) test('Octop prepares a private expert and publishes only after writer exit: '+stopped+' files='+files+' private CA='+privateCa,async t=>{
  const {root,run,spec,put,calls,secret}=await setup(t,false);
  const load=async name=>JSON.parse(await readFile(join(root,name),'utf8'));
  const seed=await load('seed.json');
  seed.profile.harness='octop';
  if (files) seed.profile.outputApproval=true;
  await rename(join(root,'seed.json'),join(root,'seed-input.json'));
  await put('seed-input.json',JSON.stringify(seed));
  spec.imageId=octopImage;
  spec.nativePort=10085;
  const ca=await readFile(join(root,'ca.pem'),'utf8');
  if (privateCa) {
    await put('gateway-ca.pem',ca);
    spec.gatewayCaSha256=createHash('sha256').update(ca).digest('hex');
  }
  await put('deployment.json',JSON.stringify(spec));
  const thread=randomUUID(),user={id:7,username:'harniqo-runner',role:'user'};
  const agent={agent_id:'expert',user_id:7,is_owner:true,is_shared:false,bootstrap_pending:false,kind:'expert',
    mcp_servers:[],knowledge_base_ids:[],skill_package_ids:[],default_model:'harniqo/fixture-model'};
  const wizard=randomUUID(),admin=randomUUID(),access=randomUUID();
  let password,created=0,disabled=false;
  const server=createServer(async(req,res)=>{
    const send=(data,status=200)=>{res.writeHead(status,{'content-type':'application/json',connection:'close'});res.end(JSON.stringify(data));};
    const chunks=[];
    for await(const part of req) chunks.push(part);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):{};
    const auth=req.headers.authorization;
    switch(req.method+' '+req.url) {
      case 'GET /api/health':return send({ok:true});
      case 'GET /api/setup/status':return send({database_bound:false,setup_required:true});
      case 'POST /api/setup/database':return send({});
      case 'POST /api/setup/verify-password':return send({wizard_token:wizard});
      case 'POST /api/setup/initial-admin':
        assert.equal(auth,'Bearer '+wizard);
        return send({access_token:admin},201);
      case 'PUT /api/admin/security':
        assert.equal(auth,'Bearer '+admin);
        assert.deepEqual(body.hitl,{enabled:true,tools:'default',allowed_decisions:['approve','reject']});
        return send(body);
      case 'POST /api/admin/providers':
        assert.equal(auth,'Bearer '+admin);
        assert.equal(body.api_key,secret);
        return send({},201);
      case 'POST /api/users':
        assert.equal(auth,'Bearer '+admin);
        assert.equal(body.role,'user');
        assert.deepEqual(body.permissions,['tools']);
        assert.equal(body.max_agents,1);
        if (Object.hasOwn(body,'workspace_root_dir')) return send({code:'WORKSPACE_ROOT_CONTAINER_UNSUPPORTED'},400);
        password=body.password;
        return send(user,201);
      case 'POST /api/auth/login':
        assert.equal(body.password,password);
        return send({access_token:access,user});
    }
    if(auth!=='Bearer '+access) return send({},403);
    switch(req.method+' '+req.url) {
      case 'GET /api/auth/me':return send(user);
      case 'POST /api/agents':
        assert.deepEqual(body.config.backend,{type:'filesystem',root_dir:'/data/workspace'});
        assert.equal(body.is_shared,false);
        return send(agent,201);
      case 'GET /api/agents/expert':return send(agent);
      case 'PUT /api/agents/expert/workspace/file?path=.bootstrapped':return send({});
      case 'GET /api/agents/expert/tool-settings':
        return send({tools:[{name:'write_file',source:'builtin',enabled:!disabled,disableable:true},
          {name:'read_file',source:'builtin',enabled:true,disableable:false}]});
      case 'GET /api/settings/hitl':return send({enabled:files,show_approval_ui:files});
      case 'PUT /api/agents/expert/tool-settings':
        disabled=body.disabled_builtin.includes('write_file');
        assert.equal(disabled,!files);
        return send({});
      case 'POST /api/agents/expert/reload':return send(undefined,204);
      case 'POST /api/agents/expert/threads':created++;return send({thread_id:thread},201);
      case 'GET /api/agents/expert/threads/'+thread+'/history?limit=200':
        return send({thread_id:thread,messages:[],has_more:false,history_loading:false,turn_active:false,hitl_pending:null});
      default:return send({},404);
    }
  });
  t.after(()=>server.close());
  const docker=async(...args)=>{
    if (!['start','stop','inspect'].includes(args[0])) return run(...args);
    calls.push(args);
    if (args[0]==='start') {
      await put('home/octop-login.txt',randomUUID());
      await new Promise((resolve,reject)=>server.once('error',reject).listen(spec.nativePort,'127.0.0.1',resolve));
    }
    return args[0]==='inspect'?'c'.repeat(64)+(stopped?' false 0':' true 5'):'c'.repeat(64);
  };
  const verify=async(config,options)=>{
    const args=calls.find(args=>args[0]==='create');
    assert.ok(args.includes('127.0.0.1:10085:10014'));
    const facts={entrypoint:[args[args.indexOf('--entrypoint')+1]],cmd:args.slice(args.indexOf(octopImage)+1),
      logDriver:args[args.indexOf('--log-driver')+1],workdir:'/data',
      user:args[args.indexOf('--user')+1],network:spec.networkId,networkId:spec.networkId,
      modelDigest:args.find(a=>a.startsWith('org.harniqo.model-sha256=')).split('=')[1],
      ports:{'10014/tcp':[]},publishAll:false,tmpfs:{'/tmp':'rw'},
      mounts:args.filter(a=>a.startsWith('type=bind')).map(a=>{
        const [,src,dst,mode]=a.split(',');
        return {Type:'bind',Source:src.slice(4),Destination:dst.slice(4),RW:mode!=='readonly'};
      })};
    const client=openOctopRuntime(config.octop,{...options,workspaceDirectory:config.workspaceDirectory});
    try {
      const check=changes=>verifyOctopRuntime({...facts,...changes},config.workspaceDirectory,client,password);
      await check({});
      const destination='/run/config/gateway-ca.pem';
      const trust='SSL_CERT_FILE='+destination;
      assert.equal(facts.cmd.includes(trust),privateCa);
      assert.deepEqual(facts.mounts.filter(m=>m.Destination===destination),
        privateCa?[{Type:'bind',Source:join(root,'gateway-ca.pem'),Destination:destination,RW:false}]:[]);
      if (privateCa) {
        await assert.rejects(check({cmd:facts.cmd.filter(x=>x!==trust)}));
        await assert.rejects(check({mounts:facts.mounts.filter(m=>m.Destination!==destination)}));
        await assert.rejects(check({mounts:facts.mounts.map(m=>m.Destination===destination?{...m,RW:true}:m)}));
        await put('gateway-ca.pem',ca+'\n');
        await assert.rejects(check({}));
        await put('gateway-ca.pem',ca);
      }
      for(const change of [{logDriver:'json-file'},{cmd:[]},{modelDigest:randomUUID()},{network:'host'}]) {
        await assert.rejects(check(change));
      }
    } finally {client.close();}
    return true;
  };
  if (!stopped) {
    await assert.rejects(octop.provision(root,{run:docker,verify}),/STOP_UNCONFIRMED/u);
    for(const name of ['seed.json','worker-target.json','connector.json']) await assert.rejects(load(name),{code:'ENOENT'});
    return;
  }
  if (privateCa) {
    await put('deployment.json',JSON.stringify({...spec,gatewayCaSha256:'0'.repeat(64)}));
    await assert.rejects(octop.provision(root,{run:docker,verify}),/GATEWAY_CA_MISMATCH/u);
    assert.equal(calls.length,0);
    await put('deployment.json',JSON.stringify(spec));
  }
  const result=await octop.provision(root,{run:docker,verify});
  assert.equal(created,1);
  assert.equal(result.nativeSessionId,'octop:'+thread);
  const config=await load('connector.json');
  assert.equal((await load('seed.json')).profile.octopThreadId,thread);
  const visible=JSON.stringify([config,await load('worker-target.json'),calls,result]);
  for(const value of [password,admin,access,secret,wizard]) assert.ok(!visible.includes(value));
  const registry=join(root,'registry');
  await mkdir(registry,{mode:0o700});
  const adapter=openOctopRuntime(config.octop,{...config,token:password,timeoutMs:config.runDeadlineMs,origin:config.nativeOrigin});
  const tls={key:await readFile(config.tls.keyFile),cert:await readFile(config.tls.certFile),ca:await readFile(config.tls.caFile)};
  const refuse=async()=>{throw Error('unexpected command');};
  const service=openHermesConnector({binding:config.binding,tls,controllerFingerprint256:config.controllerFingerprint256,
    ...(files?{workspaceDirectory:config.workspaceDirectory}:{}),
    stateDirectory:config.stateDirectory,hermes:adapter,harness:'octop',authority:{ready:async()=>true,authorize:refuse,authorizeInteraction:refuse,
      authorizeStop:refuse,requestStop:refuse,confirmTerminal:refuse,hasNativeSession:refuse}});
  try {
    await new Promise((resolve,reject)=>service.server.once('error',reject).listen(config.port,config.host,resolve));
    assert.equal((await octop.publish(root,registry)).registered,true);
    assert.equal((await load('registry/'+result.runtimeInstanceId+'.json')).harness,'octop');
    seed.profile.octopThreadId=randomUUID();
    await put('seed.json',JSON.stringify(seed));
    await assert.rejects(octop.publish(root,registry),/TARGET_BINDING_MISMATCH/u);
  } finally {await service.close();adapter.close();}
});

test('connect a provider-operated OpenCode without provisioning or stopping a container',async t=>{
  const {root,put,profile}=await setup(t,false);
  const load=async name=>JSON.parse(await readFile(join(root,name),'utf8'));
  const seed=await load('seed.json');
  seed.profile.harness='opencode';
  await rename(join(root,'seed.json'),join(root,'seed-input.json'));
  const server=new OpenCodeFixture();
  t.after(()=>server.close());
  await server.listen({},10085);
  await put('native-api-token',server.password);
  const spec={nativePort:10085,connectorPort:10078,model:server.model};
  await put('deployment.json',JSON.stringify(spec));
  await put('seed-input.json',JSON.stringify({...seed,profile:{...seed.profile,outputApproval:true}}));
  await assert.rejects(code.connect(root),/INVALID_EXTERNAL_OPENCODE/);
  await put('seed-input.json',JSON.stringify(seed));
  await put('deployment.json',JSON.stringify({...spec,networkId:'a'.repeat(64)}));
  await assert.rejects(code.connect(root),/INVALID_EXTERNAL_OPENCODE/);
  assert.equal(server.creates,0);
  await put('deployment.json',JSON.stringify(spec));
  server.guarded=false;
  await assert.rejects(code.connect(root),/opencode_model_guard_required/);
  assert.equal(server.creates,0);
  server.guarded=true;
  const result=await code.connect(root);
  assert.equal(result.runtimeInstanceId,profile.runtimeInstanceId);
  assert.equal(result.nativeSessionId,server.id);
  await assert.rejects(code.connect(root),/ALREADY_INITIALIZED/);
  assert.equal(server.creates,1);
  const config=await load('connector.json');
  assert.equal(config.external,true);
  for(const k of ['containerId','imageId','runDeadlineMs','outputApproval','workspaceDirectory']) assert.ok(!(k in config));
  const native=new OpenCodeAdapter({...config,origin:config.nativeOrigin,model:config.opencodeModel,
    nativeSessionId:config.opencodeSessionId,password:server.password});
  const authority=externalOpenCode(native);
  const tls={key:await readFile(config.tls.keyFile),cert:await readFile(config.tls.certFile),ca:await readFile(config.tls.caFile)};
  const service=openHermesConnector({binding:config.binding,tls,controllerFingerprint256:config.controllerFingerprint256,
    stateDirectory:config.stateDirectory,hermes:native,harness:'opencode',authority});
  try {
    const registry=join(root,'registry');
    await mkdir(registry,{mode:0o700});
    await new Promise((resolve,reject)=>service.server.once('error',reject).listen(config.port,config.host,resolve));
    assert.equal((await code.publish(root,registry)).registered,true);
    await put('connector.json',JSON.stringify({...config,containerId:'x'}));
    await assert.rejects(code.publish(root,registry),/TARGET_BINDING_MISMATCH/);
    assert.equal(server.prompts.length,0);
  } finally {await service.close();authority.close();}
  assert.ok(server.server.listening);
});
