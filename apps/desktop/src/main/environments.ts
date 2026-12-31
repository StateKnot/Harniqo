import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SavedEnvironment } from '../shared/interface';
import { credentialBinding } from './login-session';
import { httpsEndpoint, type LoginMetadata } from './oidc';

export type ActiveEnvironment = { origin: string; apiOrigin: string | undefined; metadata: LoginMetadata };
type Entry = SavedEnvironment & { scopes: readonly string[] };
const limit = 32;
const maxBytes = 512 * 1024;
const plain = (value: unknown, max: number): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);

function originValid(value: string) {
  return plain(value, 2048) && /^https?:\/\/[^/@?#\\\s]+\/?$/u.test(value) && !!URL.parse(value)?.hostname;
}

function entry(name: string, {origin, apiOrigin, metadata}: ActiveEnvironment): Entry {
  const { issuer, client_id: clientId, required_scopes: scopes } = metadata;
  if (!plain(name,64) || !originValid(origin) || !plain(issuer,2048) || issuer.includes('?')
    || !httpsEndpoint(issuer) || !plain(clientId,256)
    || (apiOrigin !== undefined && (!originValid(apiOrigin) || !apiOrigin.startsWith('https://')))
    || (origin.startsWith('https:') && new URL(origin).origin !== apiOrigin)
    || !Array.isArray(scopes) || scopes.length > 64 || !scopes.includes('openid') || !scopes.every(s => plain(s,256))) {
    throw Error('invalid_environment');
  }
  return { id: credentialBinding(origin,apiOrigin,metadata), name:name.trim(), origin, issuer, clientId,
    ...(apiOrigin && { apiOrigin }), scopes };
}

function connection(item: Entry): ActiveEnvironment {
  return { origin:item.origin, apiOrigin:item.apiOrigin,
    metadata:{issuer:item.issuer,client_id:item.clientId,required_scopes:item.scopes} };
}

/** One writer in the desktop main process. Never accept endpoint fields from the save IPC. */
export class EnvironmentStore {
  private readonly file: string;
  constructor(dir: string) { this.file = join(dir,'environments.json'); }

  private read(): Entry[] {
    let fd: number | undefined;
    try {
      fd = openSync(this.file,constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes || (process.platform !== 'win32' &&
        (stat.uid !== process.getuid?.() || (stat.mode & 0o077)))) throw Error('environment_storage');
      const data:unknown = JSON.parse(readFileSync(fd,'utf8'));
      if (!Array.isArray(data) || data.length > limit) throw Error('environment_storage');
      const seen = new Set<string>();
      return data.map(item => {
        const parsed = entry(item.name,connection(item));
        if (parsed.id !== item.id || seen.has(parsed.id)) throw Error('environment_storage');
        seen.add(parsed.id);
        return parsed;
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw Error('environment_storage');
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private write(entries: Entry[]) {
    const tmp = this.file + '.' + randomUUID();
    const data = JSON.stringify(entries);
    if (entries.length > limit || Buffer.byteLength(data) > maxBytes) throw Error('environment_limit');
    try {
      writeFileSync(tmp,data,{flag:'wx',mode:0o600,flush:true});
      renameSync(tmp,this.file);
    } catch {
      try { unlinkSync(tmp); } catch { /* The original directory remains authoritative. */ }
      throw Error('environment_storage');
    }
  }

  list(): SavedEnvironment[] {
    return this.read().map(({scopes: _scopes,...item}) => item);
  }

  save(name:string, active:ActiveEnvironment) {
    const item = entry(name,active);
    const rest = this.read().filter(record => record.id !== item.id);
    if (rest.some(record => record.name === item.name)) throw Error('environment_name_taken');
    this.write([item,...rest]);
  }

  matches(id:unknown, active:ActiveEnvironment) {
    return credentialBinding(active.origin,active.apiOrigin,active.metadata) === id && this.read().some(item => item.id === id);
  }

  async forget(id:string, clear:(active:ActiveEnvironment)=>Promise<boolean>) {
    const item = this.read().find(saved => saved.id === id);
    if (!item) throw Error('invalid_environment');
    if (!await clear(connection(item))) throw Error('environment_storage');
    this.write(this.read().filter(saved => saved.id !== id));
  }
}
