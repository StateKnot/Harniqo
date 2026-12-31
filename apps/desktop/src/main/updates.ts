import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { feed, installerName, authenticateManifest, metadataLimit, validatePolicy, versionNumber, type UpdatePolicy } from './update-format';
import type { MainRuntimeInfo, UpdateResult } from '../shared/interface';

interface Release {
  schema: number; appId: string; feed: string; sequence: number; issued: number; expires: number;
  version: string; sourceCommit: string; sha256: string; size: number;
}
interface Host {
  runtime: MainRuntimeInfo;
  userData: string;
  request: typeof fetch;
  confirm: (step: 'download'|'install', version: string, size: number) => Promise<boolean>;
  progress: (fraction: number) => void;
  launch: (file: string) => Promise<string>;
}
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

async function* chunks(request: typeof fetch, url: string, limit: number, timeout: number) {
  const response = await request(url, {redirect:'error', credentials:'omit', cache:'no-store', signal:AbortSignal.timeout(timeout)});
  assert.ok(response.status === 200 && response.body);
  const reader = response.body.getReader();
  let count = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      count += part.value.byteLength;
      assert.ok(count <= limit);
      yield part.value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function regularFile(file: string) {
  try {
    const stat = await lstat(file);
    assert.ok(stat.isFile() && stat.nlink === 1);
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function remove(file: string) {
  if (await regularFile(file)) await unlink(file);
}

async function intact(file: string, release: Release) {
  if ((await regularFile(file))?.size !== release.size) return false;
  const hash = createHash('sha256');
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest('hex') === release.sha256;
}

async function download(host: Host, dir: string, file: string, release: Release) {
  const temp = path.join(dir, 'download.part');
  const handle = await open(temp, 'wx', 0o600);
  try {
    let total = 0;
    const url = release.feed + '/' + release.sha256 + '/' + path.basename(file);
    for await (const chunk of chunks(host.request, url, release.size, 15 * 60_000)) {
      await handle.writeFile(chunk);
      total += chunk.byteLength;
      host.progress(total / release.size);
    }
    await handle.sync();
    await handle.close();
    assert.ok(await intact(temp, release));
    await rename(temp, file);
  } finally {
    await handle.close();
    await remove(temp);
    host.progress(-1);
  }
}

function localUpdates(runtime: MainRuntimeInfo, policy: UpdatePolicy, userData: string) {
  const {platform, arch} = runtime;
  const key = validatePolicy(policy);
  const base = feed(policy, platform, arch);
  const dir = path.join(userData, 'updates-' + digest(base));
  const cache = path.join(dir, 'manifest.json');
  const filename = (r: Release) => path.join(dir, installerName(platform, arch, r.version));
  const authenticate = (data: Buffer): {release: Release; id: string} =>
    authenticateManifest(data, key, base, runtime.appId);
  async function readSigned(file:string) {
    const stat = await regularFile(file);
    if (!stat) return;
    assert.ok(stat.size <= metadataLimit);
    const data = await readFile(file);
    return {...authenticate(data), data};
  }
  return {base,dir,cache,filename,authenticate,readSigned};
}

// Startup only offers a recheck. Never contact the channel, read a large
// installer or launch anything until the user acts.
export async function pendingUpdate(runtime:MainRuntimeInfo, policy:UpdatePolicy, userData:string):
  Promise<MainRuntimeInfo['updateRecovery']> {
  try {
    if (!runtime.isPackaged || runtime.sourceDirty || runtime.version !== runtime.appVersion) return;
    const {dir,cache,filename,readSigned}=localUpdates(runtime,policy,userData);
    if (!(await lstat(dir)).isDirectory()) return;
    const saved=await readSigned(cache);
    if (!saved || versionNumber(saved.release.version)<=versionNumber(runtime.version)) return;
    const {version,size}=saved.release;
    const installer=await regularFile(filename(saved.release));
    if (installer?.size===size) return {version,stage:'staged'};
    if (installer || await regularFile(path.join(dir,'download.part'))) return {version,stage:'interrupted'};
  } catch { /* Unreadable cache cannot prevent the workbench from opening. */ }
}

async function replaceManifest(file:string, data:Buffer) {
  const temp = file + '.part';
  await remove(temp);
  try {
    await writeFile(temp, data, {flag:'wx', mode:0o600, flush:true});
    await rename(temp, file);
  } finally { await remove(temp); }
}

function samePackage(a:Release, b:Release) {
  assert.ok(a.version === b.version && a.sourceCommit === b.sourceCommit &&
    a.sha256 === b.sha256 && a.size === b.size);
}

export function desktopUpdater(host: Host, policy: UpdatePolicy) {
  const {runtime, userData, request} = host;
  const {platform} = runtime;
  const {base,dir,cache,filename,authenticate,readSigned} = localUpdates(runtime,policy,userData);
  const archived = (r:Release) => path.join(dir, 'release-' + r.version + '.json');

  async function latest() {
    const parts = [];
    for await (const part of chunks(request, base + '/manifest.json', metadataLimit, 20_000)) parts.push(part);
    const data = Buffer.concat(parts);
    const {release, id} = authenticate(data);
    const now = Date.now();
    assert.ok(release.issued <= now + 300_000 && release.expires > now);
    if (release.version === runtime.version) assert.equal(release.sourceCommit, runtime.sourceCommit);

    // Renewal may change dates and sequence, never the package behind a version.
    // Preserve the signed binding even if a withdrawal points at an older version.
    const previous = await readSigned(cache);
    if (previous) {
      assert.ok(release.sequence > previous.release.sequence || previous.id === id);
      if (previous.id === id) return release;
      if (previous.release.version === release.version) samePackage(previous.release,release);
    }
    const known = await readSigned(archived(release));
    if (known) samePackage(known.release,release);
    if (previous && previous.release.version !== release.version) {
      await replaceManifest(archived(previous.release), previous.data);
      await remove(filename(previous.release));
    }
    await replaceManifest(cache, data);
    return release;
  }

  let busy = false;
  return async (): Promise<UpdateResult> => {
    if (busy) return 'busy';
    busy = true;
    let failure: UpdateResult = 'check_failed';
    try {
      assert.ok(runtime.isPackaged && !runtime.sourceDirty && runtime.version === runtime.appVersion);
      assert.equal(runtime.packageFormat, platform === 'darwin' ? 'pkg' : 'msix');
      await mkdir(dir, {recursive:true, mode:0o700});
      assert.ok((await lstat(dir)).isDirectory());
      const release = await latest();
      await remove(path.join(dir, 'download.part'));
      const file = filename(release);
      const difference = versionNumber(release.version) - versionNumber(runtime.version);
      if (difference <= 0) {
        await remove(file);
        return 'current';
      }
      failure = 'download_failed';
      if (!await intact(file, release)) {
        await remove(file);
        if (!await host.confirm('download', release.version, release.size)) return 'cancelled';
        await download(host, dir, file, release);
      }
      if (!await host.confirm('install', release.version, release.size)) return 'deferred';
      // Do not launch withdrawn or changed releases after an open-ended confirmation.
      failure = 'check_failed';
      if ((await latest()).sequence !== release.sequence) return 'changed';
      failure = 'download_failed';
      assert.ok(await intact(file, release) && release.expires > Date.now());
      failure = 'launch_failed';
      return await host.launch(file) === '' ? 'opened' : 'launch_failed';
    } catch {
      return failure;
    } finally {
      busy = false;
    }
  };
}
