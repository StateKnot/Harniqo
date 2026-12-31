// Host-only entry point. The child holds the kernel lock across every host mutation.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(new URL('./managed-host-cli.mjs',import.meta.url));
export const hostCodes = new Set(['capacity_unavailable','configuration_unavailable','resource_conflict','host_unavailable','instance_busy']);
export const hostError = code => Object.assign(new Error(code), {code});
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const port = value => Number.isInteger(value) && value >= 10000 && value <= 10100 && value !== 10023;
const path = value => typeof value === 'string' && isAbsolute(value) && normalize(value) === value && !/[\x00-\x1f\x7f]/u.test(value);

export async function privateJson(file, maximum=65536) {
  return JSON.parse((await privateBytes(file, maximum)).toString('utf8'));
}

export async function privateBytes(file, maximum=65536) {
  if (!path(file) || await realpath(file) !== file) throw hostError('configuration_unavailable');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > maximum)
      throw hostError('configuration_unavailable');
    return await handle.readFile();
  } finally { await handle.close(); }
}
export async function privateDirectory(directory) {
  if (!path(directory) || await realpath(directory) !== directory) throw hostError('configuration_unavailable');
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw hostError('configuration_unavailable');
  return stat;
}

export function validateProfile(p) {
  if (!p || ![p.organizationId,p.projectId,p.executionTargetId].every(x=>typeof x==='string' && uuid.test(x)) ||
      ![p.stateRoot,p.referenceDirectory,p.caFile,p.controllerCertFile,p.controllerKeyFile].every(path) ||
      !/^[a-f0-9]{64}$/u.test(p.networkId) || !Array.isArray(p.slots) || p.slots.length < 1 || p.slots.length > 50)
    throw hostError('configuration_unavailable');
  const ports = new Set(), names = new Set(), storage = new Set();
  for (const s of p.slots) {
    if (!s || !/^[a-z][a-z0-9-]{0,39}$/u.test(s.name) || ![s.storageRoot,s.serverCertFile,s.serverKeyFile].every(path)
        || ![s.nativePort,s.connectorPort].every(port) || s.nativePort===s.connectorPort || ports.has(s.nativePort)
        || ports.has(s.connectorPort) || names.has(s.name) || storage.has(s.storageRoot))
      throw hostError('configuration_unavailable');
    ports.add(s.nativePort); ports.add(s.connectorPort); names.add(s.name); storage.add(s.storageRoot);
  }
  return p;
}

export async function loadProfile(file) {
  const p=await privateJson(file);
  if (p?.kind==='workspace-vm') return (await import('./managed-vm.mjs')).validateVmHost(p);
  return validateProfile(p);
}

const jobLimit=65536;

// Only pass the projection the materializer consumes. Lease tokens stay in the daemon.
export function encodePreparationJob({preparation_id,option,configuration_revision_id,configuration_sha256,binding,vm,skill_documents,installation}) {
  const input=JSON.stringify({preparation_id,option,configuration_revision_id,configuration_sha256,binding,vm,skill_documents,installation});
  if (Buffer.byteLength(input)>jobLimit) throw hostError('configuration_unavailable');
  return input;
}

export async function readPreparationJob(stream) {
  const chunks=[];
  let length=0;
  for await (const bytes of stream) {
    length+=bytes.length;
    if (length>jobLimit) throw hostError('configuration_unavailable');
    chunks.push(bytes);
  }
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
}

async function locked(action, profilePath, claim, signal) {
  signal?.throwIfAborted();
  if (process.platform !== 'linux' || !process.getuid()) throw hostError('host_unavailable');
  const profile = await loadProfile(profilePath);
  if ((profile.kind==='workspace-vm')!==!!claim.vm) throw hostError('configuration_unavailable');
  await privateDirectory(profile.stateRoot);
  const input=encodePreparationJob(claim);
  const run = spawn('/usr/bin/flock',['--exclusive','--no-fork',profile.stateRoot,process.execPath,self,
    action,profilePath,profile.stateRoot],{stdio:['pipe','pipe','ignore']});
  // After dispatch the leased command is reconciled by stable identity. Let the lock owner finish
  // a bounded host operation even if the daemon loses its claim while waiting.
  let result = '', dispatched=false;
  const abortQueued=()=>{ if (!dispatched) run.kill('SIGTERM'); };
  signal?.addEventListener('abort',abortQueued,{once:true});
  if (signal?.aborted) abortQueued();
  run.stdout.setEncoding('utf8').on('data',s=>{
    if (result.length < 16384) result += s;
    if (!dispatched && result.startsWith('locked\n') && !signal?.aborted) {
      result=result.slice(7); dispatched=true; run.stdin.end(input);
    }
  });
  const done = new Promise((resolve,reject)=>{
    run.once('error',()=>reject(hostError('host_unavailable')));
    run.once('close',code=>{
      try {
        const receipt=JSON.parse(result);
        if (code === 0 && receipt.ok) return resolve(receipt.target);
        reject(hostError(hostCodes.has(receipt.code) ? receipt.code : 'host_unavailable'));
      } catch { reject(hostError('host_unavailable')); }
    });
  });
  run.stdin.on('error',()=>{});
  return done.finally(()=>signal?.removeEventListener('abort',abortQueued));
}

export const prepareManagedHost = (profilePath,claim,signal) => locked('prepare',profilePath,claim,signal);
export const cleanupManagedHost = (profilePath,claim,signal) => locked('cleanup',profilePath,claim,signal);
export const prepareManagedVm=prepareManagedHost;
export const cleanupManagedVm=cleanupManagedHost;
