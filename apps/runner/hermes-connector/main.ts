import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { outputGuard } from './output-credentials.ts';
import { HermesAdapter } from '../../../packages/adapters/hermes/adapter.ts';
import { parseAssignmentIdentity } from '../../control-plane/workbench-connector/protocol.ts';
import { createDockerHermesAuthority, openHermesConnector } from './index.ts';
import type { ConnectorBinding, HermesConnector } from './index.ts';
import { parseMaterialization } from './configuration.ts';
import { createPersistentDockerAuthority } from './persistent.ts';

async function configFile(path: unknown, secret: boolean, maxBytes: number): Promise<Buffer> {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('invalid_connector_file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maxBytes
      || (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & (secret ? 0o077 : 0o022)) !== 0))) {
      throw new Error('invalid_connector_file');
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error('invalid_connector_configuration');
  }
  return value as Record<string, unknown>;
}

// Standalone Hermes predates configuration profiles. Use the exact read-only
// model bind of its pinned container, never a filename supplied by the guest.
type Mount = {Type:string; Source:string; Destination:string; RW:boolean};
async function containerMounts(containerId:string):Promise<Mount[]> {
  if (!/^[0-9a-f]{64}$/u.test(containerId)) throw Error('invalid_container');
  const {stdout}=await promisify(execFile)('/usr/bin/docker',['--host','unix:///var/run/docker.sock',
    'container','inspect','--format','{{json .Mounts}}',containerId],{timeout:3000,maxBuffer:32768});
  return JSON.parse(stdout);
}

async function responseSource(containerId:string, workspace:string) {
  const mounts=await containerMounts(containerId);
  const bind=(destination:string,writable:boolean)=>{
    const found=mounts.filter(m=>m.Destination===destination);
    const mount=found[0];
    if (found.length===1 && mount?.Type==='bind' && mount.RW===writable && isAbsolute(mount.Source)) return mount.Source;
  };
  const home=bind('/data/hermes',true);
  const modelPath=bind('/run/config/model.json',false);
  if (!home || !modelPath || bind('/data/workspace',true)!==workspace) return;
  const expected=JSON.parse((await configFile(modelPath,false,131072)).toString('utf8')).model;
  if (typeof expected==='string') return {home,expected};
}

async function standaloneModelFile(containerId:string):Promise<string> {
  const mounts=(await containerMounts(containerId)).filter(m=>m.Destination==='/run/secrets/model-api-key');
  if (mounts.length!==1 || mounts[0]?.Type!=='bind' || mounts[0].RW!==false) throw Error('missing_model_bind');
  return mounts[0].Source;
}

async function start(): Promise<HermesConnector> {
  const input = JSON.parse((await configFile(process.env.HARNIQO_CONNECTOR_FILE, true, 16 * 1024)).toString('utf8')) as Record<string, unknown>;
  const persistent = !!input && Object.hasOwn(input, 'binding');
  // Provider-side only. A separate, closed configuration shape prevents
  // mixing an external session with Docker or workspace authority.
  const external = input?.external === true;
  const pluginConfig=external && Object.hasOwn(input,'plugin');
  const config = record(input, external ? [
    'external', 'binding', 'nativeOrigin', 'nativeTokenFile', 'modelKeyFile', ...(pluginConfig?['plugin','pluginSessionId']:['opencodeModel','opencodeSessionId']),
    'tls', 'controllerFingerprint256', 'stateDirectory', 'host', 'port',
  ] : [
    ...(persistent ? ['binding', 'runDeadlineMs'] : ['assignment', 'expiresAt']),
    'containerId', 'imageId', 'nativeOrigin', 'nativeTokenFile',
    'tls', 'controllerFingerprint256', 'stateDirectory', 'host', 'port',
    ...(persistent && (input.openclawModel || input.opencodeModel || input.octop) && input.outputApproval===true ? ['outputApproval'] : []),
    ...(persistent && Object.hasOwn(input, 'octop') ? ['octop'] : []),
    ...(persistent && Object.hasOwn(input, 'opencodeModel') ? ['opencodeModel','opencodeSessionId'] : []),
    ...(persistent && Object.hasOwn(input, 'openclawModel') ? ['openclawModel'] : []),
    ...(persistent && Object.hasOwn(input, 'configurationProfile') ? ['configurationProfile'] : []),
    ...(persistent && Object.hasOwn(input, 'workspaceModelKeyFile') ? ['workspaceModelKeyFile'] : []),
    ...(Object.hasOwn(input, 'workspaceDirectory') ? ['workspaceDirectory'] : []),
  ]);
  const tlsConfig = record(config.tls, ['keyFile', 'certFile', 'caFile']);
  const assignment = persistent ? undefined : parseAssignmentIdentity(config.assignment);
  if ((external ? pluginConfig ? typeof config.pluginSessionId!=='string' : typeof config.opencodeModel !== 'string' || !config.opencodeModel
    : (persistent ? typeof config.runDeadlineMs !== 'number' : typeof config.expiresAt !== 'number')
      || typeof config.containerId !== 'string' || typeof config.imageId !== 'string')
    || typeof config.nativeOrigin !== 'string'
    || typeof config.controllerFingerprint256 !== 'string'
    || typeof config.stateDirectory !== 'string' || !isAbsolute(config.stateDirectory)
    || typeof config.host !== 'string' || isIP(config.host) === 0
    || typeof config.port !== 'number' || !Number.isInteger(config.port)
    || config.port < 10000 || config.port > 10100 || config.port === 10023) {
    throw new Error('invalid_connector_configuration');
  }
  const [key, cert, ca, token] = await Promise.all([
    configFile(tlsConfig.keyFile, true, 32 * 1024), configFile(tlsConfig.certFile, false, 64 * 1024),
    configFile(tlsConfig.caFile, false, 256 * 1024), configFile(config.nativeTokenFile, true, 1024),
  ]);
  const nativeToken = new TextDecoder('utf-8', { fatal: true }).decode(token).trim();
  if (config.workspaceDirectory !== undefined && (typeof config.workspaceDirectory !== 'string' || !isAbsolute(config.workspaceDirectory))) throw new Error('invalid_connector_configuration');
  const files = typeof config.workspaceDirectory === 'string' ? { workspaceDirectory: config.workspaceDirectory } : {};
  const configurationProfile = config.configurationProfile === undefined ? undefined : parseMaterialization(config.configurationProfile);
  if (configurationProfile && !files.workspaceDirectory) throw new Error('configured_workspace_required');
  if (config.openclawModel !== undefined && (typeof config.openclawModel !== 'string' || configurationProfile
    || config.workspaceModelKeyFile !== undefined || !files.workspaceDirectory)) throw Error('invalid_openclaw_profile');
  if (config.opencodeModel !== undefined && (typeof config.opencodeModel !== 'string' || typeof config.opencodeSessionId !== 'string'
    || config.openclawModel !== undefined || configurationProfile || config.workspaceModelKeyFile !== undefined
    || (!external && !files.workspaceDirectory))) throw Error('invalid_opencode_profile');
  if (config.octop!==undefined && (configurationProfile || config.workspaceModelKeyFile!==undefined || config.openclawModel!==undefined
    || config.opencodeModel!==undefined || !files.workspaceDirectory)) throw Error('invalid_octop_profile');
  const workspaceModelKey = config.workspaceModelKeyFile === undefined ? undefined
    : await configFile(config.workspaceModelKeyFile, true, 32);
  const modelFile=external ? config.modelKeyFile : workspaceModelKey ? undefined : configurationProfile ?
    join(configurationProfile.referenceDirectory,'secrets',configurationProfile.secretRef) :
    (config.openclawModel || config.opencodeModel || config.octop) ? join(dirname(files.workspaceDirectory!),'model-api-key') :
    await standaloneModelFile(config.containerId as string);
  const modelCredential=workspaceModelKey ??
    new TextDecoder('utf-8',{fatal:true}).decode(await configFile(modelFile,true,8192)).trim();
  const {secrets,sensitive}=outputGuard(nativeToken,modelCredential,!!config.opencodeModel);
  const plugin=pluginConfig?new (await import('../../../packages/adapters/plugin/adapter.ts')).PluginAdapter({
    manifest:config.plugin,sessionId:config.pluginSessionId as string,origin:config.nativeOrigin,token:nativeToken,
    stateDirectory:config.stateDirectory,sensitive,
  }):undefined;
  const octop=config.octop===undefined?undefined:(await import('./octop-runtime.ts')).openOctopRuntime(config.octop,{
    sensitive,binding:config.binding as ConnectorBinding,stateDirectory:config.stateDirectory,origin:config.nativeOrigin,
    ...(config.outputApproval===true?{outputApproval:true,...files}:{}),token:nativeToken,timeoutMs:config.runDeadlineMs as number,
  });
  const opencode = typeof config.opencodeModel === 'string' ? new (await import('../../../packages/adapters/opencode/adapter.ts')).OpenCodeAdapter({
    sensitive,binding:config.binding as ConnectorBinding, stateDirectory:config.stateDirectory, origin:config.nativeOrigin,
    ...(config.outputApproval===true?{outputApproval:true,...files}:{}),
    password:nativeToken, model:config.opencodeModel, nativeSessionId:config.opencodeSessionId as string,
  }) : undefined;
  const openclaw = typeof config.openclawModel === 'string' ? new (await import('../../../packages/adapters/openclaw/adapter.ts')).OpenClawAdapter({
    sensitive,binding: config.binding as ConnectorBinding, stateDirectory:config.stateDirectory, origin:config.nativeOrigin,
    evidenceDirectory:join(dirname(files.workspaceDirectory!),'evidence'),
    ...(config.outputApproval===true?{outputApproval:true}:{}),token:nativeToken, model:config.openclawModel, timeoutMs:config.runDeadlineMs as number,
  }) : undefined;
  const common = {
    ...(octop ? {octop} : {}),
    ...(opencode ? {opencode} : {}),
    ...(openclaw ? {openclaw} : {}),
    ...files,
    containerId: config.containerId as string, imageId: config.imageId as string,
    nativeOrigin: config.nativeOrigin, nativeToken, nativeTokenFile:config.nativeTokenFile as string, deadlineDirectory: config.stateDirectory,
  };
  const authority = plugin ? (await import('./external-plugin.ts')).externalPlugin(plugin) : external ? (await import('./external-opencode.ts')).externalOpenCode(opencode!) : persistent ? createPersistentDockerAuthority({
    ...common, ...(workspaceModelKey ? {workspaceModelKey} : {}), ...(configurationProfile ? { configurationProfile } : {}), binding: config.binding as ConnectorBinding, runDeadlineMs: config.runDeadlineMs as number,
    stateDirectory: config.stateDirectory,
  }) : createDockerHermesAuthority({ ...common, assignment: assignment!, expiresAt: config.expiresAt as number });
  let binding: ConnectorBinding;
  if (assignment) {
    if (!await authority.authorize(assignment, AbortSignal.timeout(5000))) throw new Error('connector_grant_unavailable');
    const { runId: _run, commandId: _command, attemptId: _attempt, leaseGeneration: _lease,
      nativeSessionId: _session, ...fixed } = assignment;
    binding = fixed;
  } else {
    binding = config.binding as ConnectorBinding;
  }
  const connector = openHermesConnector({
    tls: { key, cert, ca }, controllerFingerprint256: config.controllerFingerprint256,
    stateDirectory: config.stateDirectory, binding, authority, outputSecrets:secrets, ...((octop || opencode) && !config.outputApproval ? {} : files), ...(configurationProfile ? { maxOutputBytes: configurationProfile.maxOutputBytes } : {}),
    ...(!openclaw && !opencode && !octop && files.workspaceDirectory ?
      {responseSource:()=>responseSource(config.containerId as string, files.workspaceDirectory!)} : {}),
    ...(openclaw ? {harness:'openclaw' as const} : {}),
    ...(opencode ? {harness:'opencode' as const} : {}),
    ...(octop ? {harness:'octop' as const} : {}),
    ...(plugin ? {harness:plugin.manifest.id} : {}),
    hermes: plugin ?? octop ?? opencode ?? openclaw ?? new HermesAdapter({ origin: config.nativeOrigin, token: nativeToken, timeoutMs: 8000 }),
  });
  try {
    await new Promise<void>((resolve, reject) => {
      connector.server.once('error', reject);
      connector.server.listen(config.port as number, config.host as string, resolve);
    });
    connector.server.on('error', () => {
      process.exitCode = 1;
      console.error('Harniqo connector listener failed.');
      void connector.close().catch(() => { process.exitCode = 1; });
    });
    let closing: Promise<void> | undefined;
    return { server: connector.server, close: () => closing ??= (async () => {
      try { await connector.close(); }
      finally { if ('close' in authority && typeof authority.close === 'function') await authority.close(); }
    })() };
  } catch (error) {
    await connector.close();
    if ('close' in authority && typeof authority.close === 'function') await authority.close();
    throw error;
  }
}

try {
  const connector = await start();
  const shutdown = () => { void connector.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  console.log('Harniqo dedicated connector ready');
} catch {
  console.error('Harniqo connector startup failed. Check its private configuration, runtime grant, existing ledger and certificates.');
  process.exitCode = 1;
}
