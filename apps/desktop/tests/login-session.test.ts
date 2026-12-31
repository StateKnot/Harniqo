import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DesktopLogin, CredentialStore } from '../src/main/login-session.js';
import type { LoginSession } from '../src/main/oidc.js';

const issuer = 'https://issuer.example.invalid';
const metadata = { issuer, client_id: 'desktop', required_scopes: ['openid'] };
const provider = { issuer, token_endpoint: issuer + '/token', revocation_endpoint: issuer + '/revoke', jwks_uri: issuer + '/keys' };
const expired: LoginSession = {
  account: { issuer, subject: 'me', displayName: 'Name', expiresAt: 1 },
  provider, accessToken: 'old', expiresAt: 1, refreshToken: 'first',
};
const facade = {
  async isAsyncEncryptionAvailable() { return true; },
  getSelectedStorageBackend() { return 'gnome_libsecret' as const; },
  async encryptStringAsync(s: string) { return Buffer.from(Buffer.from(s).toString('base64')); },
  async decryptStringAsync(b: Buffer) { return { result: Buffer.from(b.toString(), 'base64').toString(), shouldReEncrypt: false }; },
};

test('parallel operations rotate once, restart needs the same API binding, logout revokes both tokens', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'harniqo-login-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const store = new CredentialStore(dir, facade, 'http://lab', 'https://api', metadata);
  const calls: string[] = [];
  const transport: typeof fetch = async (url, options) => {
    const body = new URLSearchParams(String(options?.body));
    assert.equal(body.get('client_id'), 'desktop');
    assert.equal(options?.redirect, 'manual');
    if (String(url) === provider.token_endpoint) {
      calls.push('rotate ' + body.get('refresh_token'));
      return Response.json({access_token:'current', token_type:'Bearer', refresh_token:'second', expires_in:300});
    }
    assert.equal(String(url), provider.revocation_endpoint);
    calls.push('revoke ' + body.get('token'));
    return new Response(null, {status:200});
  };
  const login = new DesktopLogin(expired, metadata, transport, store);
  const [one,two] = await Promise.all([login.current(),login.current()]);
  assert.equal(one?.accessToken,'current');
  assert.equal(one,two);
  assert.deepEqual(calls,['rotate first']);
  const data = readFileSync(path.join(dir,readdirSync(dir)[0]!));
  assert(!data.includes('second'));
  assert(!Buffer.from(data.toString(),'base64').includes('current'));
  assert.equal(await new CredentialStore(dir,facade,'http://lab','https://other',metadata).load(), undefined);
  const saved = await store.load();
  assert(saved && saved.expiresAt === 0 && saved.refreshToken === 'second' && !saved.accessToken);
  const restored = new DesktopLogin(saved,metadata,transport,store);
  assert.equal((await restored.current())?.account.subject,'me');
  assert.equal(await restored.logout(),'revoked');
  assert.equal(await restored.current(),undefined);
  assert.deepEqual(calls,['rotate first','rotate second','revoke second','revoke current']);
  assert.deepEqual(readdirSync(dir),[]);
});

test('unavailable or weak storage does not persist a refresh token; corrupted records cannot sign in', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'harniqo-storage-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const unavailable = new CredentialStore(dir,{...facade,async isAsyncEncryptionAvailable(){return false;}},issuer,issuer,metadata);
  const weak = new CredentialStore(dir,{...facade,getSelectedStorageBackend(){return 'basic_text';}},issuer,issuer,metadata);
  assert.equal(await weak.available('linux'),false);
  assert.equal(await unavailable.save(expired),false);
  assert.deepEqual(readdirSync(dir),[]);
  const good = new CredentialStore(dir,facade,issuer,issuer,metadata);
  assert(await good.save(expired));
  const other = new CredentialStore(dir,{...facade, async decryptStringAsync(){ throw new Error('locked'); }},issuer,issuer,metadata);
  assert.equal(await other.load(),undefined);
  assert.equal(await unavailable.load(),undefined);
  assert.equal(await good.clear(),true);
});

test('expiry without refresh or a rejected refresh terminates the watch, no secrets in notification', async () => {
  for (const value of [expired, {accessToken:'expired', expiresAt:0, account:expired.account}]) {
    let calls = 0;
    const login = new DesktopLogin(value,metadata,async () => {
      calls++;
      return Response.json({error:'invalid_grant',error_description:'sensitive'},{status:400});
    });
    const events: unknown[] = [];
    login.watch(account => events.push(account));
    assert.equal(await login.current(),undefined);
    assert.equal(await login.current(),undefined);
    assert.deepEqual(events,[undefined]);
    assert.equal(calls,value === expired ? 1 : 0);
  }
});

test('logout during rotation waits for the new refresh token and cannot resurrect a session',async () => {
  let release!: (r: Response) => void;
  const wait = new Promise<Response>(resolve => { release = resolve; });
  const seen:string[]=[];
  const login = new DesktopLogin(expired,metadata,async (url,init) => {
    if (String(url)===provider.token_endpoint) return wait;
    seen.push(new URLSearchParams(String(init?.body)).get('token')!);
    return new Response(null,{status:200});
  });
  login.watch(() => { throw new Error('revived'); });
  const rotation = login.current();
  const logout = login.logout();
  release(Response.json({token_type:'Bearer',refresh_token:'rotated',access_token:'updated',expires_in:3600}));
  assert.equal(await rotation,undefined);
  assert.equal(await logout,'revoked');
  assert.deepEqual(seen,['rotated','updated']);
  assert.equal(await login.current(),undefined);
});

test('a missing, insecure or unavailable revocation endpoint cannot claim remote logout',async () => {
  let sent = 0;
  for (const revocation_endpoint of ['', 'http://issuer.example.invalid/revoke',provider.revocation_endpoint]) {
    const login = new DesktopLogin({...expired,provider:{...provider,revocation_endpoint}},metadata,async url => {
      assert.equal(String(url),provider.revocation_endpoint);
      sent++;
      throw new Error('offline');
    });
    assert.equal(await login.logout(),'local_only');
    assert.equal(await login.current(),undefined);
  }
  assert.equal(sent,2);
});

test('workbench uses the refreshed token, refuses repeated calls after a 401 and never resends',async () => {
  const { DesktopWorkbench } = await import('../src/main/workbench.js');
  let count = 0;
  const login = new DesktopLogin(expired,metadata,async () =>
    Response.json({token_type:'Bearer',access_token:'new',expires_in:300}));
  const events:unknown[]=[];
  login.watch(account => events.push(account));
  const workbench = new DesktopWorkbench('https://api', 'old', 1, async (_url,init) => {
    count++;
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer new');
    return new Response(null,{status:401});
  },{sourceCommit:'a'.repeat(40),appVersion:'0.1.0'},undefined,login);
  const denied = {ok:false,error:'sign_in_required'};
  assert.deepEqual(await workbench.list(),denied);
  assert.deepEqual(await workbench.list(),denied);
  assert.equal(count,1);
  assert.equal(events.length,2);
  assert.equal(events[1],undefined);
  assert.deepEqual(Object.keys(events[0] as object).sort(), ['displayName','expiresAt','issuer','subject']);
});

test('idle workbench expiry reaches the UI even without another API request', { timeout: 2000 }, async () => {
  const value = { account:expired.account,accessToken:'old',expiresAt:Date.now()+30 };
  const login = new DesktopLogin(value,metadata,async () => { throw new Error('unexpected'); });
  const notice = await new Promise(resolve => login.watch(resolve));
  assert.equal(notice,undefined);
  assert.equal(await login.current(),undefined);
});

test('leaving a remembered environment during rotation preserves only its rotated credential', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'harniqo-switch-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const store = new CredentialStore(dir,facade,'http://lab','https://lab',metadata);
  assert(await store.save(expired));
  let release!: (response:Response) => void;
  const wait = new Promise<Response>(resolve => { release = resolve; });
  const login = new DesktopLogin(expired,metadata,async () => wait,store);
  const events:unknown[]=[];
  login.watch(account => events.push(account));
  const pending=login.current();
  const leaving=login.leave();
  release(Response.json({access_token:'rotated',token_type:'Bearer',expires_in:300,refresh_token:'new'}));
  await leaving;
  assert.equal(await pending,undefined);
  assert.equal(await login.current(),undefined);
  assert.deepEqual(events,[]);
  assert.equal((await store.load())?.refreshToken,'new');
  assert.equal(await new CredentialStore(dir,facade,'http://other','https://lab',metadata).load(),undefined);
});

test('leaving an in-memory environment revokes tokens and stops further use', async () => {
  const seen:string[]=[];
  const login=new DesktopLogin({...expired,expiresAt:Date.now()+300_000},metadata,async (url,init)=>{
    assert.equal(String(url),provider.revocation_endpoint);
    seen.push(new URLSearchParams(String(init?.body)).get('token')!);
    return new Response(null,{status:200});
  });
  await login.leave();
  assert.deepEqual(seen.sort(),['first','old']);
  assert.equal(await login.current(),undefined);
});
