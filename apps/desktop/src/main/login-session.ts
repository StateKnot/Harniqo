import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SafeStorage } from 'electron';
import * as oauth from 'oauth4webapi';
import { httpsEndpoint, type LoginSession, type LoginMetadata } from './oidc';

type Storage = Pick<SafeStorage, 'isAsyncEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptStringAsync' | 'decryptStringAsync'>;

export function credentialBinding(origin: string, api: string | undefined, metadata: LoginMetadata) {
  return createHash('sha256').update(JSON.stringify([origin,api,metadata.issuer,metadata.client_id,metadata.required_scopes])).digest('hex');
}

export class CredentialStore {
  private readonly binding: string;
  private readonly file: string;

  constructor(dir: string, private storage: Storage, origin: string, api: string | undefined, private metadata: LoginMetadata) {
    this.binding = credentialBinding(origin,api,metadata);
    this.file = path.join(dir, 'login-' + this.binding + '.bin');
  }

  async available(platform = process.platform) {
    try {
      return await this.storage.isAsyncEncryptionAvailable() && (platform !== 'linux' ||
        ['gnome_libsecret','kwallet','kwallet5','kwallet6'].includes(this.storage.getSelectedStorageBackend()));
    } catch { return false; }
  }

  async load(): Promise<LoginSession | undefined> {
    if (!await this.available()) return;
    try {
      const record = JSON.parse((await this.storage.decryptStringAsync(await readFile(this.file))).result);
      const { account, refreshToken, provider } = record;
      if (record.binding !== this.binding || account.issuer !== this.metadata.issuer || provider.issuer !== account.issuer
        || !account.subject || typeof account.subject !== 'string' || typeof account.displayName !== 'string'
        || !refreshToken || typeof refreshToken !== 'string') return;
      httpsEndpoint(provider.token_endpoint);
      httpsEndpoint(provider.jwks_uri);
      return { account: { issuer: account.issuer, subject: account.subject, displayName: account.displayName, expiresAt: 0 },
        refreshToken, provider, expiresAt: 0, accessToken: '' };
    } catch { return; }
  }

  async save({ account, refreshToken, provider }: LoginSession) {
    if (!provider || !refreshToken || !await this.available()) return false;
    const tmp = this.file + '.' + randomUUID();
    try {
      const encrypted = await this.storage.encryptStringAsync(JSON.stringify({ binding: this.binding, account, provider, refreshToken }));
      await writeFile(tmp, encrypted, { flag: 'wx', mode: 0o600 });
      await rename(tmp, this.file);
      return true;
    } catch {
      await unlink(tmp).catch(() => {});
      return false;
    }
  }

  async clear() {
    try { await unlink(this.file); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  }
}

export class DesktopLogin {
  private renewing?: Promise<void>;
  private stopped = false;
  private leaving = false;
  private renewAt: number;
  private timer: NodeJS.Timeout | undefined;
  private notify: ((account?: LoginSession['account']) => void) | undefined;

  watch(notify: (account?: LoginSession['account']) => void) {
    this.notify = notify;
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.notify || this.stopped) return;
    this.timer = setTimeout(() => {
      if (Date.now() < this.renewAt) this.schedule();
      else void this.current();
    }, Math.max(1, Math.min(2_147_483_647, this.renewAt - Date.now())));
  }

  detach() {
    clearTimeout(this.timer);
    this.notify = undefined;
  }

  constructor(private value: LoginSession, private metadata: LoginMetadata, private transport: typeof fetch,
    private store?: CredentialStore) {
    this.renewAt = this.deadline();
  }

  private deadline() {
    const { expiresAt, refreshToken } = this.value;
    return refreshToken ? expiresAt - Math.min(60_000, Math.max(0, (expiresAt - Date.now()) / 5)) : expiresAt;
  }

  private options(timeout: number) {
    const options: oauth.HttpRequestOptions<'GET' | 'POST', URLSearchParams | undefined> = {
      signal: AbortSignal.timeout(timeout),
      [oauth.customFetch]: (url, init) => this.transport(url, { ...init, body: init.body ?? null }),
    };
    return options;
  }

  private async renew() {
    const { provider, refreshToken, account } = this.value;
    if (!provider || !refreshToken || provider.issuer !== this.metadata.issuer) throw new Error('login_expired');
    httpsEndpoint(provider.token_endpoint);
    const client = { client_id: this.metadata.client_id };
    const options = this.options(12_000);
    const response = await oauth.refreshTokenGrantRequest(provider,client,oauth.None(),refreshToken,options);
    const result = await oauth.processRefreshTokenResponse(provider,client,response);
    const claims = oauth.getValidatedIdTokenClaims(result);
    if (claims) {
      httpsEndpoint(provider.jwks_uri);
      await oauth.validateApplicationLevelSignature(provider,response,options);
      if (claims.sub !== account.subject || claims.iss !== account.issuer) throw new Error('identity_mismatch');
    }
    const expiresAt = Math.min(claims ? claims.exp * 1000 : Infinity,
      result.expires_in === undefined ? Infinity : Date.now() + result.expires_in * 1000);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || result.token_type !== 'bearer'
      || result.access_token.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/u.test(result.access_token)) throw new Error('login_expired');
    this.value = { account: { ...account, expiresAt }, expiresAt, accessToken: result.access_token,
      refreshToken: result.refresh_token ?? refreshToken, provider };
    this.renewAt = this.deadline();
    if (!this.stopped && this.store && !await this.store.save(this.value)) await this.store.clear();
    if (!this.stopped) {
      this.notify?.(this.value.account);
      this.schedule();
    }
  }

  async current(): Promise<LoginSession | undefined> {
    if (this.stopped || this.leaving) return;
    if (Date.now() >= this.renewAt || this.renewing) {
      this.renewing ??= this.renew().catch(async () => {
        this.stopped = true;
        this.notify?.();
        await this.store?.clear();
      }).finally(() => { delete this.renewing; });
      await this.renewing;
    }
    if (!this.stopped && !this.leaving && Date.now() < this.value.expiresAt) return this.value;
    return;
  }

  async rejected(token: string) {
    if (token !== this.value.accessToken || this.stopped) return;
    this.notify?.();
    await this.invalidate();
  }

  private async invalidate() {
    this.detach();
    this.stopped = true;
    await this.renewing;
    return !this.store || await this.store.clear();
  }

  async leave() {
    if (!this.store) return this.logout();
    this.detach();
    this.leaving = true;
    // A rotation already in flight must finish saving the replacement token.
    // No caller can acquire a new token for this workbench after leaving.
    await this.renewing;
    this.stopped = true;
    return 'remembered' as const;
  }

  async logout() {
    const cleared = await this.invalidate();
    const { provider, refreshToken, accessToken } = this.value;
    let revoked = false;
    if (provider?.revocation_endpoint && provider.issuer === this.metadata.issuer) {
      const results = await Promise.all([refreshToken,accessToken].filter(Boolean).map(async token => {
        try {
          httpsEndpoint(provider.revocation_endpoint);
          const response = await oauth.revocationRequest(provider,{client_id:this.metadata.client_id},oauth.None(),token!,
            { ...this.options(5000), additionalParameters:{token_type_hint:token === refreshToken ? 'refresh_token' : 'access_token'} });
          await oauth.processRevocationResponse(response);
          return true;
        } catch { return false; }
      }));
      revoked = results.length > 0 && results.every(Boolean);
    }
    return !cleared ? 'clear_failed' : revoked ? 'revoked' : 'local_only';
  }
}
