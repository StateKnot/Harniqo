import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AssignmentIdentity } from '../workbench-execution/index.ts';

export const bindingKeys = [
  'organizationId', 'projectId', 'principalId', 'workspaceId', 'executionTargetId',
  'deploymentRevisionId', 'configurationRevisionId', 'budgetPolicyId',
  'runtimeInstanceId', 'harnessReleaseId', 'platformEpoch', 'instanceGeneration',
] as const;
export type WorkerTarget = {
  harness?: 'hermes'|'openclaw'|'opencode'|'octop';
  outputApproval?:true;
  binding: Pick<AssignmentIdentity, typeof bindingKeys[number]>;
  origin: string; caFile: string; certFile: string; keyFile: string;
};
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const invalid = () => new Error('invalid_hermes_worker_target');
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function parseWorkerTarget(value: unknown): WorkerTarget {
  if (!object(value) || Object.keys(value).length !== (Object.hasOwn(value,'harness') ? 6 : 5)+(Object.hasOwn(value,'outputApproval')?1:0)
    || (Object.hasOwn(value,'outputApproval') && (value.outputApproval!==true || (value.harness!=='openclaw' && value.harness!=='opencode' && value.harness!=='octop')))
    || (Object.hasOwn(value,'harness') && value.harness!=='hermes' && value.harness!=='openclaw' && value.harness!=='opencode' && value.harness!=='octop') || !object(value.binding)
    || !['origin', 'caFile', 'certFile', 'keyFile'].every(k => typeof value[k] === 'string')) throw invalid();
  const binding = value.binding;
  if (bindingKeys.some(k => k === 'instanceGeneration'
    ? typeof binding[k] !== 'number' || !Number.isSafeInteger(binding[k]) || binding[k] < 1
    : typeof binding[k] !== 'string' || !uuid.test(binding[k]))) throw invalid();
  if (Object.keys(binding).some(k => k !== 'inputSnapshotId' && !(bindingKeys as readonly string[]).includes(k))
    || ('inputSnapshotId' in binding && (typeof binding.inputSnapshotId !== 'string' || !uuid.test(binding.inputSnapshotId)))) throw invalid();
  return value as WorkerTarget;
}
export async function checkManagedDirectory(path: string) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw invalid();
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw invalid();
}
async function readTarget(path: string): Promise<WorkerTarget> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 16384) throw invalid();
    return parseWorkerTarget(JSON.parse(await handle.readFile('utf8')));
  } finally { await handle.close(); }
}
async function retired(directory: string, id: string) {
  try {
    await lstat(join(directory, 'retired', id));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
export async function readManagedTargets(directory: string, onInvalid?: () => void): Promise<WorkerTarget[]> {
  await checkManagedDirectory(directory);
  const files = (await readdir(directory)).filter(file => file.endsWith('.json'));
  const targets = await Promise.all(files.map(async file => {
    try {
      const id = file.slice(0, -5);
      if (!uuid.test(id)) throw invalid();
      if (await retired(directory, id)) return;
      const target = await readTarget(join(directory, file));
      if (target.binding.runtimeInstanceId !== id) throw invalid();
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (!onInvalid) throw error;
        onInvalid();
      }
      return undefined;
    }
  }));
  return targets.filter(target => target !== undefined);
}
async function syncDirectory(directory: string) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}
// Publish complete immutable entries. A restart between link and unlink can leave only a harmless staging file.
export async function publishWorkerTarget(directory: string, target: WorkerTarget) {
  parseWorkerTarget(target);
  await checkManagedDirectory(directory);
  const id = target.binding.runtimeInstanceId;
  if (await retired(directory, id)) throw new Error('managed_target_retired');
  const path = join(directory, id + '.json');
  const staging = join(directory, '.' + randomUUID() + '.tmp');
  const handle = await open(staging, 'wx', 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(target)); await handle.sync(); }
    finally { await handle.close(); }
    try { await link(staging, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !isDeepStrictEqual(await readTarget(path), target)) throw error;
    }
    // Cleanup can win after the initial check. Readers also honor this durable fence after a crash.
    if (await retired(directory, id)) {
      await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      throw new Error('managed_target_retired');
    }
    await syncDirectory(directory);
  } finally { await unlink(staging); }
}
export async function retireWorkerTarget(directory: string, binding: WorkerTarget['binding']) {
  if (!uuid.test(binding.runtimeInstanceId)) throw invalid();
  await checkManagedDirectory(directory);
  const path = join(directory, binding.runtimeInstanceId + '.json');
  try {
    const existing = await readTarget(path);
    if (!bindingKeys.every(key => existing.binding[key] === binding[key])) throw invalid();
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const tombstones = join(directory, 'retired');
  await mkdir(tombstones, { recursive: true, mode: 0o700 });
  await checkManagedDirectory(tombstones);
  try {
    const fence = await open(join(tombstones, binding.runtimeInstanceId), 'wx', 0o600);
    try { await fence.sync(); } finally { await fence.close(); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  await syncDirectory(tombstones);
  await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  await syncDirectory(directory);
}
