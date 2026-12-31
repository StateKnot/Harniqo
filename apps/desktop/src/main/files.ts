import { createHash, randomUUID } from 'node:crypto';
import { constants, rmSync } from 'node:fs';
import { chmod, lstat, mkdtemp, open, realpath, rename, rm } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SelectedFile } from '../shared/interface';

export const maxFiles = 16;
export const maxFileBytes = 64 * 1024 * 1024;
export const maxTotalBytes = 256 * 1024 * 1024;

// Electron rejects a caller-supplied Content-Length before sending the PUT.
// Its network stack sets the byte count. Node fetch still needs the explicit header.
export function electronUploadInit(init?: RequestInit): RequestInit | undefined {
  if (init?.method !== 'PUT' || !(init.body instanceof ReadableStream)) return init;
  const headers = new Headers(init.headers);
  headers.delete('content-length');
  return { ...init, headers };
}

export class FileInputError extends Error {}
export class DuplicateFileName extends FileInputError {
  constructor(readonly duplicateName: string) { super('duplicate_file_name'); }
}
export type FrozenFile = SelectedFile & { path: string; sha256: string; mediaType: 'application/octet-stream'; scope: string };
const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size
  && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
// Remote names are labels. A native path component has stricter byte and character limits.
export const validFileLabel = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && value.length <= 510 && [...value].length <= 255 && !/[\\/:\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
  && !/[. ]$/.test(value) && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value);
export const safeFilename = (value: unknown): value is string => validFileLabel(value)
  && Buffer.byteLength(value, 'utf8') <= 255 && !/[*?"<>|]/u.test(value);

/** Avoid suggesting launchers, shell profiles or other auto-interpreted names to the save dialog. */
export function suggestedDownload(name: string) {
  if (!safeFilename(name) || name.startsWith('.') || /^desktop\.ini$/iu.test(name)
    || /\.(?:exe|msi|msp|scr|pif|com|reg|bat|cmd|ps1|vbs|vbe|wsf|hta|js|jse|mjs|cjs|lnk|scf|url|webloc|inetloc|desktop|app|command|workflow|sh|bash|zsh|html?|svg)$/iu.test(name)) {
    return 'download.bin';
  }
  return name;
}

/** Main-process only. Paths enter exclusively from the owning native file dialog. */
export class FrozenFileStore {
  private directory: string | undefined;
  private closed = false;
  private busy = false;
  private readonly files = new Map<string, FrozenFile>();

  list(): SelectedFile[] { return [...this.files.values()].map(({ handle, name, sizeBytes }) => ({ handle, name, sizeBytes })); }
  get(handle: string, scope: string): FrozenFile {
    const file = this.files.get(handle);
    if (!file || file.scope !== scope || this.closed) throw new FileInputError('file_selection_changed');
    return file;
  }
  async add(paths: string[], scope: string, signal: AbortSignal): Promise<SelectedFile[]> {
    if (this.closed || this.busy) throw new FileInputError('file_selection_busy');
    if (paths.length + this.files.size > maxFiles) throw new FileInputError('file_limit_exceeded');
    if (paths.length === 0) return this.list();
    this.busy = true;
    const added: FrozenFile[] = [];
    try {
      signal.throwIfAborted();
      // Match the control plane's input snapshot rule before copying any bytes.
      const key = (name: string) => name.normalize('NFC').toLowerCase();
      const names = new Set(this.list().map(file => key(file.name)));
      const selections = paths.map(source => {
        const name = path.basename(source);
        if (!path.isAbsolute(source) || !safeFilename(name)) throw new FileInputError('invalid_file_name');
        const normalized = key(name);
        if (names.has(normalized)) throw new DuplicateFileName(name);
        names.add(normalized);
        return { source, name };
      });
      if (!this.directory) {
        const directory = await mkdtemp(path.join(tmpdir(), 'harniqo-input-'));
        if (this.closed) { await rm(directory, { recursive: true, force: true }); throw new FileInputError('file_selection_changed'); }
        this.directory = directory;
        await chmod(directory, 0o700);
      }
      let total = [...this.files.values()].reduce((sum, file) => sum + file.sizeBytes, 0);
      for (const { source, name } of selections) {
        signal.throwIfAborted();
        const initial = await lstat(source, { bigint: true });
        if (!initial.isFile() || initial.isSymbolicLink()) throw new FileInputError('file_type_rejected');
        const sizeBytes = Number(initial.size);
        if (sizeBytes > maxFileBytes || total + sizeBytes > maxTotalBytes) throw new FileInputError('file_limit_exceeded');
        const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const handle = randomUUID();
        const destination = path.join(this.directory, handle);
        try {
          const before = await input.stat({ bigint: true });
          if (!before.isFile() || !sameFile(initial, before)) throw new FileInputError('file_changed');
          const output = await open(destination, 'wx', 0o600);
          const hash = createHash('sha256');
          let count = 0;
          try {
            const buffer = Buffer.alloc(64 * 1024);
            for (;;) {
              signal.throwIfAborted();
              const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
              if (!bytesRead) break;
              count += bytesRead;
              if (count > sizeBytes) throw new FileInputError('file_changed');
              hash.update(buffer.subarray(0, bytesRead));
              let written = 0;
              while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written)).bytesWritten;
            }
            if (count !== sizeBytes || !sameFile(before, await input.stat({ bigint: true }))
              || !sameFile(before, await lstat(source, { bigint: true }))) throw new FileInputError('file_changed');
            await output.sync();
          } finally { await output.close(); }
          added.push({ handle, name, sizeBytes, scope, path: destination, sha256: hash.digest('hex'), mediaType: 'application/octet-stream' });
          total += sizeBytes;
        } catch (error) { await rm(destination, { force: true }); throw error; }
        finally { await input.close(); }
      }
      signal.throwIfAborted();
      if (this.closed) throw new FileInputError('file_selection_changed');
      for (const file of added) this.files.set(file.handle, file);
      return this.list();
    } catch (error) {
      await Promise.all(added.map(file => rm(file.path, { force: true })));
      if (error instanceof FileInputError) throw error;
      throw new FileInputError('file_read_failed');
    } finally { this.busy = false; }
  }
  remove(handle: string): void {
    if (this.busy) throw new FileInputError('file_selection_busy');
    const file = this.files.get(handle);
    if (!file) throw new FileInputError('file_selection_changed');
    rmSync(file.path, { force: true });
    this.files.delete(handle);
  }
  clear(): void {
    if (this.busy) throw new FileInputError('file_selection_busy');
    for (const handle of this.files.keys()) this.remove(handle);
  }
  close(): void {
    this.closed = true;
    this.files.clear();
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
  }
}

type Download = (offset: number) => Promise<Response>;

export async function verifiedContent(file: { sha256: string; sizeBytes: number },
  download: Download, signal: AbortSignal, consume: (bytes: Uint8Array) => Promise<void>) {
  const hash = createHash('sha256');
  const etag = '"' + file.sha256 + '"';
  let count = 0;
  // Never carry temporary bytes across actions or sessions. A second request
  // goes through normal authorization and must cover exactly the missing tail.
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const response = await download(count);
    const headers = response.headers;
    const identity = !headers.has('content-encoding') || headers.get('content-encoding') === 'identity';
    const matching = identity && headers.get('etag') === etag;
    if (!response.body || (attempt && (response.status !== 206 || !matching
      || headers.get('content-range') !== 'bytes ' + count + '-' + (file.sizeBytes - 1) + '/' + file.sizeBytes
      || headers.get('content-length') !== String(file.sizeBytes - count)))) {
      await response.body?.cancel().catch(() => {});
      throw new FileInputError('download_integrity_failed');
    }
    const canResume = !attempt && response.status === 200 && matching && headers.get('accept-ranges') === 'bytes'
      && headers.get('content-length') === String(file.sizeBytes);
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted();
        let part: ReadableStreamReadResult<Uint8Array>;
        try { part = await reader.read(); }
        catch {
          signal.throwIfAborted();
          if (canResume && count > 0 && count < file.sizeBytes) break;
          throw new FileInputError('download_unavailable');
        }
        signal.throwIfAborted();
        if (part.done) break;
        if (count + part.value.byteLength > file.sizeBytes) throw new FileInputError('download_integrity_failed');
        await consume(part.value);
        hash.update(part.value);
        count += part.value.byteLength;
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!canResume || !count || count === file.sizeBytes) break;
  }
  signal.throwIfAborted();
  if (count !== file.sizeBytes || hash.digest('hex') !== file.sha256) throw new FileInputError('download_integrity_failed');
}

/** Publish only verified bytes at the exact native save-dialog choice. */
export async function saveVerifiedDownload(destination: string, file: { sha256: string; sizeBytes: number },
  download: Download, signal: AbortSignal): Promise<void> {
  return publishDownload(destination,signal,consume=>verifiedContent(file,download,signal,consume));
}

export async function publishDownload<T>(destination:string,signal:AbortSignal,
  write:(consume:(bytes:Uint8Array)=>Promise<void>)=>Promise<T>,beforePublish?:()=>Promise<void>):Promise<T> {
  let temporary: string | undefined;
  try {
    if (!path.isAbsolute(destination) || !safeFilename(path.basename(destination))) throw new FileInputError('invalid_file_name');
    const parent = await realpath(path.dirname(destination));
    const outputPath = path.join(parent, path.basename(destination));
    const original = await lstat(outputPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (original && (!original.isFile() || original.isSymbolicLink())) throw new FileInputError('file_type_rejected');
    temporary = await mkdtemp(path.join(parent, '.harniqo-download-'));
    await chmod(temporary, 0o700);
    const staged = path.join(temporary, 'content');
    let result:T;
    const output = await open(staged, 'wx', 0o600);
    try {
      result=await write(async value => {
        let written = 0;
        while (written < value.length) {
          const {bytesWritten}=await output.write(value,written,value.length-written);
          if(!bytesWritten) throw new FileInputError('download_integrity_failed');
          written+=bytesWritten;
        }
      });
      await output.sync();
    } finally { await output.close(); }
    signal.throwIfAborted();
    await beforePublish?.();
    signal.throwIfAborted();
    if (await realpath(path.dirname(destination)) !== parent) throw new FileInputError('file_changed');
    const current = await lstat(outputPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (original ? !current || !sameFile(original, current) : current !== undefined) throw new FileInputError('file_changed');
    await rename(staged, outputPath);
    return result;
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
}
