import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export type ModelAttempt = {
  organizationId: string; workspaceId: string; runtimeInstanceId: string; runId: string;
  attemptId: string; platformEpoch: string; leaseGeneration: number; configurationSha256?: string;
};

// The Harness receives only a credential for its own Attempt. The two privileged
// ends share a slot-specific model key, independent of all VM and Runner authority.
export function workspaceModelCredential(key: Buffer, a: ModelAttempt): string {
  const ids = [a.organizationId, a.workspaceId, a.runtimeInstanceId, a.runId, a.attemptId, a.platformEpoch];
  if (key.length !== 32 || !ids.every(id => typeof id === 'string' && /^[0-9a-f]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id))
    || !Number.isSafeInteger(a.leaseGeneration) || a.leaseGeneration < 1 || !a.configurationSha256
    || !/^[0-9a-f]{64}$/u.test(a.configurationSha256)) throw Error('invalid_workspace_model_scope');
  return createHmac('sha256', key).update(['harniqo.workspace-model.v2', ...ids,
    String(a.leaseGeneration), a.configurationSha256].join('\n')).digest('hex');
}

export function matchesModelCredential(key: Buffer, a: ModelAttempt, supplied: string): boolean {
  return /^[0-9a-f]{64}$/u.test(supplied) &&
    timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(workspaceModelCredential(key,a), 'hex'));
}

// Called only after independently inspecting a stopped container and serializing
// admission. Docker binds the new inode at the subsequent container start.
export async function installModelCredential(path: string, value: string): Promise<void> {
  if (await realpath(path) !== path) throw Error('invalid_workspace_credential_path');
  const temp = path + '.' + randomUUID();
  const file = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
    await rename(temp, path);
    const directory = await open(dirname(path),'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
