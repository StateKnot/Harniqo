import {isPluginHarness} from '../../packages/client/harness-id.ts';
import {parseManifest} from '../../packages/adapters/plugin/protocol.ts';
import { execFile } from 'node:child_process';
import { createHash, createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { validateSeed } from './seed.mjs';
import { privateDirectory, privateJson } from './managed-host.mjs';
import { writeAtomic } from './managed-materialization.mjs';
import { runtime } from './openclaw-entrypoint.mjs';
import { pairOffline } from './openclaw-device.mjs';
import { privateFile } from '../qualification/openclaw/entrypoint.mjs';
import { loadHermesConnector } from '../../apps/control-plane/workbench-connector/index.ts';
import { bindingKeys, parseWorkerTarget, publishWorkerTarget } from '../../apps/control-plane/workbench-worker/managed-targets.ts';
import { initializeConnectorState } from '../../apps/runner/hermes-connector/journal.ts';
import { createPersistentDockerAuthority, initializePersistentDockerState } from '../../apps/runner/hermes-connector/persistent.ts';
import { octopCommand, octopLayout, openOctopRuntime } from '../../apps/runner/hermes-connector/octop-runtime.ts';
import { provisionOctop } from './octop-session.mjs';
import { openClawImages, openCodeImage, octopImage } from '../../apps/runner/hermes-connector/docker-authority.ts';
import { openClawLayout } from '../../apps/runner/hermes-connector/openclaw-runtime.ts';
import { OpenClawAdapter } from '../../packages/adapters/openclaw/adapter.ts';
import { openCodeCommand, openCodeLayout } from '../../apps/runner/hermes-connector/opencode-runtime.ts';
import { OpenCodeServer } from '../../packages/adapters/opencode/server.ts';
import { OpenCodeAdapter } from '../../packages/adapters/opencode/adapter.ts';
import { provisionSession } from './opencode-session.mjs';
import { dedicatedModelDigest } from '../../apps/runner/hermes-connector/dedicated-runtime.ts';

function requireValue(ok,code='INVALID_DEDICATED_PROFILE') {
  if (!ok) throw Error(code);
}
const port=n=>Number.isInteger(n) && n>=10000 && n<=10100 && n!==10023;
const sha=s=>typeof s==='string' && /^[0-9a-f]{64}$/u.test(s);
const execute=promisify(execFile);
async function docker(...args) {
  const {stdout}=await execute('/usr/bin/docker',['--host','unix:///var/run/docker.sock',...args],
    {timeout:15000,maxBuffer:65536,encoding:'utf8'});
  return stdout.trim();
}

export function containerArgs(plan,pairing) {
  const {root,model,approval,binding,networkId,nativePort,imageId,deviceId,modelDigest}=plan;
  const code=plan.harness==='opencode';
  const octop=plan.harness==='octop';
  requireValue((!code && !octop) || !pairing);
  const {mounts,cmd}=octop?{mounts:octopLayout(root,plan.privateCa),cmd:octopCommand(plan.privateCa)}:code?{mounts:openCodeLayout(root,plan.privateCa)}:openClawLayout(root,model,approval);
  requireValue(!mounts.some(m=>/[,"\p{Cc}]/u.test(m.Source)));
  const labels={
    'organization-id':binding.organizationId,'project-id':binding.projectId,'workspace-id':binding.workspaceId,
    'runtime-instance-id':binding.runtimeInstanceId,'file-protocol':'1','model-sha256':modelDigest,
    ...(!pairing?{'network-id':networkId}:{}),...(!pairing && !code && !octop?{'device-id':deviceId}:{}),
  };
  const name='harniqo-'+plan.harness+'-'+binding.runtimeInstanceId;
  return [
    ...(pairing?['run','--rm','--interactive','--network','none','--log-driver','none','--name',name+'-pair']
      :['create','--restart','no','--network',networkId,'--name',name,'--publish','127.0.0.1:'+nativePort+(octop?':10014':code?':4096':':18789')]),
    ...(octop?['--log-driver','none']:[]),
    '--pull','never','--user',process.getuid()+':'+process.getgid(),'--init','--read-only',
    '--cap-drop','ALL','--security-opt','no-new-privileges','--ipc','private','--pids-limit','128',
    '--memory','4g','--memory-swap','4g','--cpus','2','--tmpfs','/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777',
    ...Object.entries(labels).flatMap(([key,value])=>['--label','org.harniqo.'+key+'='+value]),
    ...mounts.flatMap(m=>['--mount','type=bind,src='+m.Source+',dst='+m.Destination+(m.RW?'':',readonly')]),
    ...(octop?['--entrypoint','/usr/bin/env',imageId,...cmd]:code?['--entrypoint','python3',imageId,openCodeCommand]:['--entrypoint','node',imageId,...cmd,...(pairing?['--pair-device']:[])]),
  ];
}

async function inspectStopped(config,options) {
  const adapter=config.octop?{octop:openOctopRuntime(config.octop,{...options,workspaceDirectory:config.workspaceDirectory})}:config.opencodeSessionId
    ? {opencode:new OpenCodeAdapter({...options,workspaceDirectory:config.workspaceDirectory,nativeSessionId:config.opencodeSessionId,password:options.token})}
    : {openclaw:new OpenClawAdapter(options)};
  let authority;
  try {
    authority=createPersistentDockerAuthority({...config,...adapter,nativeToken:options.token});
    return await authority.ready(AbortSignal.timeout(10000));
  } finally {
    if (authority) authority.close();
    else (adapter.octop??adapter.opencode??adapter.openclaw).close();
  }
}

function credentials(root,role) {
  const files={caFile:join(root,'ca.pem'),certFile:join(root,role+'.pem'),keyFile:join(root,role+'.key')};
  const cert=new X509Certificate(privateFile(files.certFile));
  const ca=new X509Certificate(privateFile(files.caFile));
  requireValue(ca.ca && !cert.ca && cert.verify(ca.publicKey) && cert.checkPrivateKey(createPrivateKey(privateFile(files.keyFile)))
    && [cert,ca].every(c=>Date.parse(c.validFrom)<=Date.now() && Date.now()<Date.parse(c.validTo))
    && (role!=='connector' || cert.checkIP('127.0.0.1')),'INVALID_MTLS');
  return {files,pin:cert.fingerprint256};
}

// Fresh private directory per deployment. No generated file, device, container
// or existing ledger may be silently replaced on a retry.
export async function provision(harness,root,{run=docker,pair=pairOffline,verify=inspectStopped}={}) {
  const code=harness==='opencode';
  await privateDirectory(root);
  const octop=harness==='octop';
  requireValue(code || octop || harness==='openclaw','INVALID_DEDICATED_HARNESS');
  const dedicatedSession=code || octop;
  const seed=await privateJson(join(root,dedicatedSession?'seed-input.json':'seed.json'));
  validateSeed(seed,{beforeOpenCodeProvision:code,beforeOctopProvision:octop});
  const p=seed.profile;
  const profileError=octop?'INVALID_OCTOP_PROFILE':code?'INVALID_OPENCODE_PROFILE':'INVALID_OPENCLAW_PROFILE';
  requireValue(p.harness===harness && process.getuid() && process.getgid(),profileError);
  const spec=await privateJson(join(root,'deployment.json'));
  const {nativePort,connectorPort,imageId,networkId}=spec;
  const privateCa=dedicatedSession && Object.hasOwn(spec,'gatewayCaSha256');
  requireValue(Object.keys(spec).length===(privateCa?5:4) && port(nativePort) && port(connectorPort) && connectorPort!==nativePort
    && (octop?imageId===octopImage:code?imageId===openCodeImage:openClawImages.includes(imageId)) && sha(networkId),profileError);
  const binding=Object.fromEntries(bindingKeys.map(k=>[k,k==='instanceGeneration'?1:p[k]]));
  const approval=p.outputApproval===true;
  const flags=approval?{outputApproval:true}:{};
  const server=credentials(root,'connector'),controller=credentials(root,'worker');
  requireValue(server.pin!==controller.pin,'INVALID_MTLS');
  const target=parseWorkerTarget({binding,harness,...flags,origin:'https://127.0.0.1:'+connectorPort,...controller.files});
  const rawModel=privateFile(join(root,'model.json'));
  const model=JSON.parse(rawModel);
  const token=randomBytes(48).toString('base64url');
  const key=privateFile(join(root,'model-api-key'),8192).trim();
  if (octop) {
    const endpoint=URL.parse(model.base_url);
    requireValue(key && !/\s/u.test(key) && typeof model.model==='string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(model.model)
      && endpoint?.protocol==='https:' && !endpoint.username && !endpoint.password && !endpoint.hash && !endpoint.search);
  } else if (code) requireValue(key && !/\s/u.test(key) && typeof model.model==='string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(model.model)
    && typeof model.base_url==='string' && URL.parse(model.base_url)?.protocol==='https:');
  else runtime(model,key,token,model.model,approval);
  let ca;
  if (privateCa) {
    ca=privateFile(join(root,'gateway-ca.pem'));
    requireValue(sha(spec.gatewayCaSha256) && createHash('sha256').update(ca).digest('hex')===spec.gatewayCaSha256,'GATEWAY_CA_MISMATCH');
    const cert=new X509Certificate(ca);
    requireValue(cert.ca && cert.toString().trim()===ca.trim().replaceAll('\r\n','\n'),'INVALID_GATEWAY_CA');
  }
  const plan={root,harness,model:model.model,approval,binding,networkId,nativePort,imageId,privateCa,modelDigest:dedicatedModelDigest(rawModel,ca)};
  const offline=dedicatedSession?null:containerArgs(plan,true);
  const reserved=[...(dedicatedSession?['seed.json']:[]),...(octop?['octop-admin-password']:[]),'home','workspace','evidence','connector-state','native-api-token','connector.json','worker-target.json','container-id'];
  requireValue(!(await readdir(root)).some(name=>reserved.includes(name)),'DEPLOYMENT_ALREADY_INITIALIZED');
  requireValue(await run('image','inspect','--format','{{.Id}} {{.Os}} {{.Architecture}}',imageId)===imageId+' linux amd64',
    'IMAGE_IDENTITY_MISMATCH');
  requireValue(await run('network','inspect','--format','{{.Id}} {{.Driver}}',networkId)===networkId+' bridge',
    'NETWORK_IDENTITY_MISMATCH');
  const stateDirectory=join(root,'connector-state');
  await mkdir(stateDirectory,{mode:0o700});
  initializeConnectorState(stateDirectory);
  initializePersistentDockerState(stateDirectory);
  for (const dir of dedicatedSession?['home','workspace']:['home','workspace','evidence']) await mkdir(join(root,dir),{mode:0o700});
  const nativeTokenFile=join(root,'native-api-token');
  await writeFile(nativeTokenFile,token,{mode:0o600,flag:'wx',flush:true});
  const options={binding,stateDirectory,origin:'http://127.0.0.1:'+nativePort,token,model:model.model,timeoutMs:120000,...flags};
  const deviceId=dedicatedSession?undefined:await pair(offline,options);
  requireValue(dedicatedSession || sha(deviceId),'PAIRING_FAILED');
  const containerId=await run(...containerArgs({...plan,deviceId},false));
  requireValue(sha(containerId),'CREATE_UNCONFIRMED');
  await writeFile(join(root,'container-id'),containerId+'\n',{flag:'wx',mode:0o600,flush:true});
  if (code) {
    p.opencodeSessionId=await provisionSession(run,containerId,options);
    validateSeed(seed);
  }
  const expert=octop?await provisionOctop(run,containerId,options,root,model,key):undefined;
  if (octop) {
    p.octopThreadId=expert.thread;
    validateSeed(seed);
  }
  const profile=octop?{octop:expert}:code?{opencodeModel:model.model,opencodeSessionId:p.opencodeSessionId}:{openclawModel:model.model};
  const config={binding,stateDirectory,containerId,imageId,workspaceDirectory:join(root,'workspace'),
    nativeTokenFile,nativeOrigin:options.origin,...profile,runDeadlineMs:options.timeoutMs,...flags,
    host:'127.0.0.1',port:connectorPort,tls:server.files,controllerFingerprint256:controller.pin};
  requireValue(await verify(config,options),'CONTAINER_BINDING_REJECTED');
  if (dedicatedSession) await writeAtomic(join(root,'seed.json'),JSON.stringify(seed));
  await writeAtomic(join(root,'connector.json'),JSON.stringify(config));
  await writeAtomic(join(root,'worker-target.json'),JSON.stringify(target));
  if (octop) return {runtimeInstanceId:binding.runtimeInstanceId,containerId,nativeSessionId:'octop:'+expert.thread};
  if (code) return {runtimeInstanceId:binding.runtimeInstanceId,containerId,nativeSessionId:p.opencodeSessionId};
  return {runtimeInstanceId:binding.runtimeInstanceId,deviceId,containerId,outputApproval:approval};
}

// Provider-side enrollment. Never start, reconfigure or stop the server.
// Reserve the local ledger before creating the session. An interrupted POST
// requires reconciliation by the provider, never an automatic second POST.
export async function connectOpenCode(root) {
  await privateDirectory(root);
  const seed=await privateJson(join(root,'seed-input.json'));
  validateSeed(seed,{beforeOpenCodeProvision:true});
  const p=seed.profile;
  const spec=await privateJson(join(root,'deployment.json'));
  const {nativePort,connectorPort,model}=spec;
  requireValue(p.harness==='opencode' && !p.outputApproval && Object.keys(spec).length===3
    && port(nativePort) && port(connectorPort) && nativePort!==connectorPort,'INVALID_EXTERNAL_OPENCODE');
  const reserved=['seed.json','connector-state','connector.json','worker-target.json','container-id'];
  requireValue(!(await readdir(root)).some(name=>reserved.includes(name)),'DEPLOYMENT_ALREADY_INITIALIZED');
  const binding=Object.fromEntries(bindingKeys.map(k=>[k,k==='instanceGeneration'?1:p[k]]));
  const server=credentials(root,'connector'),controller=credentials(root,'worker');
  requireValue(server.pin!==controller.pin,'INVALID_MTLS');
  const target=parseWorkerTarget({binding,harness:'opencode',origin:'https://127.0.0.1:'+connectorPort,...controller.files});
  const nativeOrigin='http://127.0.0.1:'+nativePort;
  const nativeTokenFile=join(root,'native-api-token'),modelKeyFile=join(root,'model-api-key');
  const password=privateFile(nativeTokenFile,1024).trim();
  requireValue(privateFile(modelKeyFile,8192).trim(),'INVALID_EXTERNAL_OPENCODE');
  const api=new OpenCodeServer({binding,origin:nativeOrigin,password,model});
  await api.requireModelGuard(AbortSignal.timeout(10000));
  const stateDirectory=join(root,'connector-state');
  await mkdir(stateDirectory,{mode:0o700});
  initializeConnectorState(stateDirectory);
  p.opencodeSessionId=await api.createSession(AbortSignal.timeout(30000));
  validateSeed(seed);
  const config={external:true,binding,stateDirectory,nativeOrigin,nativeTokenFile,modelKeyFile,
    opencodeModel:model,opencodeSessionId:p.opencodeSessionId,host:'127.0.0.1',port:connectorPort,
    tls:server.files,controllerFingerprint256:controller.pin};
  await writeAtomic(join(root,'seed.json'),JSON.stringify(seed));
  await writeAtomic(join(root,'connector.json'),JSON.stringify(config));
  await writeAtomic(join(root,'worker-target.json'),JSON.stringify(target));
  return {runtimeInstanceId:binding.runtimeInstanceId,nativeSessionId:p.opencodeSessionId};
}

async function checkedPlugin(root,p) {
  const spec=await privateJson(join(root,'deployment.json'));
  const {nativeOrigin,connectorPort,manifestSha256}=spec;
  const raw=privateFile(join(root,'plugin.json'),8192);
  requireValue(Object.keys(spec).length===3 && createHash('sha256').update(raw).digest('hex')===manifestSha256,'PLUGIN_PIN_MISMATCH');
  const plugin=parseManifest(JSON.parse(raw));
  const url=new URL(nativeOrigin);
  requireValue(!JSON.stringify(plugin).includes('REPLACE') && p.harness===plugin.id && !p.outputApproval && port(connectorPort) && url.origin===nativeOrigin
    && (url.protocol==='https:' || (url.protocol==='http:' && url.hostname==='127.0.0.1' && port(Number(url.port))
    && Number(url.port)!==connectorPort)), 'INVALID_EXTERNAL_PLUGIN');
  return {plugin,nativeOrigin,connectorPort,manifestSha256};
}

// A plugin occupies one existing external target. All paths and the origin
// come from the provider, never from a project request or a release manifest.
export async function connectPlugin(root) {
  await privateDirectory(root);
  const seed=await privateJson(join(root,'seed-input.json'));
  validateSeed(seed);
  const p=seed.profile;
  const {plugin,nativeOrigin,connectorPort,manifestSha256}=await checkedPlugin(root,p);
  const reserved=['seed.json','connector-state','connector.json','worker-target.json','container-id'];
  requireValue(!(await readdir(root)).some(name=>reserved.includes(name)),'DEPLOYMENT_ALREADY_INITIALIZED');
  const binding=Object.fromEntries(bindingKeys.map(k=>[k,k==='instanceGeneration'?1:p[k]]));
  const server=credentials(root,'connector'),controller=credentials(root,'worker');
  requireValue(server.pin!==controller.pin,'INVALID_MTLS');
  const target=parseWorkerTarget({binding,harness:p.harness,origin:'https://127.0.0.1:'+connectorPort,...controller.files});
  const nativeTokenFile=join(root,'native-api-token');
  // Some external services never expose a model credential to their callers.
  // Always guard the service credential, plus a separately mounted one if available.
  const modelKeyFile=(await readdir(root)).includes('model-api-key')?join(root,'model-api-key'):nativeTokenFile;
  requireValue(privateFile(nativeTokenFile,1024).trim() && privateFile(modelKeyFile,8192).trim(),'INVALID_PLUGIN_CREDENTIALS');
  const stateDirectory=join(root,'connector-state');
  await mkdir(stateDirectory,{mode:0o700});
  initializeConnectorState(stateDirectory);
  const config={external:true,binding,stateDirectory,nativeOrigin,nativeTokenFile,modelKeyFile,
    plugin,pluginSessionId:p.sessionId,host:'127.0.0.1',port:connectorPort,
    tls:server.files,controllerFingerprint256:controller.pin};
  await writeAtomic(join(root,'seed.json'),JSON.stringify(seed));
  await writeAtomic(join(root,'connector.json'),JSON.stringify(config));
  await writeAtomic(join(root,'worker-target.json'),JSON.stringify(target));
  return {runtimeInstanceId:binding.runtimeInstanceId,harness:plugin.id,manifestSha256};
}

async function checkedDeployment(harness,root) {
  const plugin=isPluginHarness(harness);
  const octop=harness==='octop';
  const code=harness==='opencode';
  await privateDirectory(root);
  const target=parseWorkerTarget(await privateJson(join(root,'worker-target.json')));
  const config=await privateJson(join(root,'connector.json'));
  const seed=await privateJson(join(root,'seed.json'));
  validateSeed(seed);
  const p=seed.profile;
  const external=config.external===true;
  let manifestSha256;
  if (plugin) {
    const spec=await checkedPlugin(root,p);
    manifestSha256=spec.manifestSha256;
    requireValue(external && config.pluginSessionId===p.sessionId && isDeepStrictEqual(config.plugin,spec.plugin)
      && spec.nativeOrigin===config.nativeOrigin && spec.connectorPort===config.port
      && isDeepStrictEqual(config.tls,credentials(root,'connector').files),'PLUGIN_PIN_MISMATCH');
  }
  requireValue((!external || ((code || plugin) && !p.outputApproval && config.containerId===undefined && config.imageId===undefined
      && config.runDeadlineMs===undefined && config.workspaceDirectory===undefined
      && config.nativeTokenFile===join(root,'native-api-token')
      && (config.modelKeyFile===join(root,'model-api-key') || (plugin && config.modelKeyFile===config.nativeTokenFile
        && !(await readdir(root)).includes('model-api-key')))))
    && p.harness===harness && target.harness===harness
    && (!octop || (config.octop?.thread===p.octopThreadId && config.imageId===octopImage))
    && (!code || (config.opencodeSessionId===p.opencodeSessionId && (external || config.imageId===openCodeImage)))
    && target.outputApproval===p.outputApproval
    && target.outputApproval===config.outputApproval && isDeepStrictEqual(target.binding,config.binding)
    && bindingKeys.every(k=>target.binding[k]===(k==='instanceGeneration'?1:p[k]))
    && config.host==='127.0.0.1' && port(config.port) && target.origin==='https://127.0.0.1:'+config.port
    && config.stateDirectory===join(root,'connector-state') && (external || config.workspaceDirectory===join(root,'workspace'))
    && config.controllerFingerprint256===credentials(root,'worker').pin
    && target.keyFile===join(root,'worker.key') && target.certFile===join(root,'worker.pem') && target.caFile===join(root,'ca.pem'),
    'TARGET_BINDING_MISMATCH');
  return {target,config,p,manifestSha256};
}

// Registration consumes the same sealed files as publication. Never forward
// upstream locations or credentials to the database or the desktop.
export async function pluginWorker(root,slot) {
  await privateDirectory(root);
  const id=(await privateJson(join(root,'seed.json'))).profile?.harness;
  requireValue(isPluginHarness(id),'INVALID_EXTERNAL_PLUGIN');
  const a=await checkedDeployment(id,root);
  const b=await checkedDeployment(id,slot);
  const distinct=['sessionId','workspaceId','inputSnapshotId','runtimeInstanceId'];
  const pins=[root,slot].flatMap(path=>['connector','worker'].map(role=>credentials(path,role).pin));
  const [mainToken,slotToken]=[a,b].map(({config})=>privateFile(config.nativeTokenFile,1024).trim());
  requireValue(a.manifestSha256===b.manifestSha256 && distinct.every(k=>a.p[k]!==b.p[k])
    && [...bindingKeys,'deploymentId'].every(k=>distinct.includes(k)||a.p[k]===b.p[k])
    && a.config.port!==b.config.port && a.config.nativeOrigin!==b.config.nativeOrigin
    && new Set(pins).size===4 && mainToken && slotToken && mainToken!==slotToken,
    'PLUGIN_ISOLATION_REQUIRED');
  const digest=origin=>createHash('sha256').update(origin).digest('hex');
  return {session:a.p.sessionId,child:b.p,proof:{rootWorkspace:a.p.workspaceId,rootInstance:a.p.runtimeInstanceId,
    rootOrigin:digest(a.config.nativeOrigin),origin:digest(b.config.nativeOrigin),manifest:a.manifestSha256}};
}

export async function publish(harness,root,directory) {
  const {target,p}=await checkedDeployment(harness,root);
  const plugin=isPluginHarness(harness),octop=harness==='octop',code=harness==='opencode';
  const client=await loadHermesConnector(target);
  const status=await client.ready(AbortSignal.timeout(5000));
  requireValue(status.ready && (plugin || octop || status.supportsNativeEvents) && (plugin || octop || code?status.acceptsInputs===!!p.outputApproval:status.acceptsInputs)
    && isDeepStrictEqual(status.binding,target.binding),'TARGET_NOT_READY');
  await publishWorkerTarget(directory,target);
  return {runtimeInstanceId:p.runtimeInstanceId,registered:true};
}

export async function main(harness) {
  try {
    process.umask(0o077);
    const [action,root,registry]=process.argv.slice(2);
    const connect=action==='connect' && harness==='opencode';
    requireValue(process.platform==='linux' && process.arch==='x64' && root
      && (((connect || action==='prepare') && process.argv.length===4) || (action==='publish' && registry && process.argv.length===5)));
    console.log(JSON.stringify(connect?await connectOpenCode(resolve(root)):action==='prepare'?await provision(harness,resolve(root)):await publish(harness,resolve(root),resolve(registry))));
  } catch (error) {
    console.error(/^[A-Z_]{2,60}$/u.test(error.message)?error.message:harness.toUpperCase()+'_PROVISION_FAILED');
    process.exitCode=1;
  }
}
