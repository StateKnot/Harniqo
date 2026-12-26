import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { desktopUpdater, pendingUpdate } from '../src/main/updates';
import { feed, installerName, lifetime, validatePolicy, versionNumber } from '../src/main/update-format';
import type { MainRuntimeInfo } from '../src/shared/interface';

async function fixture(t: TestContext, platform = 'darwin') {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'harniqo-update-'));
  t.after(() => rm(userData, {recursive:true, force:true}));
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const policy = {origin:'https://updates.example.org', channel:'stable' as const,
    publicKey: publicKey.export({format:'der', type:'spki'}).toString('base64')};
  const arch = platform === 'darwin' ? 'arm64' : 'x64';
  const runtime: MainRuntimeInfo = {
    appId:'org.harniqo.desktop', appName:'Harniqo', platform, arch, packageFormat:platform === 'darwin' ? 'pkg' : 'msix',
    isPackaged:true, sourceDirty:false, sourceCommit:'b'.repeat(40), sourceInputHash:'c'.repeat(64),
    version:'1.2.9', appVersion:'1.2.9', node:'24', electron:'45', chrome:'1'
  };
  const version = '1.2.10';
  const binary = 'harniqo-package';
  const sha256 = createHash('sha256').update(binary).digest('hex');
  const filename = installerName(platform, arch, version);
  const base = feed(policy, platform, arch);
  const issued = Date.now();
  const release = {schema:1, appId:runtime.appId, feed:base, version, sourceCommit:'a'.repeat(40),
    size:binary.length, sha256, sequence:5, issued, expires:issued + lifetime};
  function envelope(fields = {}) {
    const payload = Buffer.from(JSON.stringify({...release, ...fields}));
    return JSON.stringify({payload:payload.toString('base64'), signature:sign(null,payload,privateKey).toString('base64')});
  }
  const state = {manifest:envelope(), bytes:binary, opened:'', downloads:0, checks:0, prompts:[] as string[], allow:true, error:''};
  const host: Parameters<typeof desktopUpdater>[0] = {
    runtime, userData, progress:() => {},
    request:async (url, init) => {
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.headers, undefined);
      if (url === base + '/manifest.json') {
        state.checks++;
        return new Response(state.manifest);
      }
      assert.equal(url, base + '/' + sha256 + '/' + filename);
      state.downloads++;
      return new Response(state.bytes);
    },
    confirm: async step => {
      state.prompts.push(step);
      return step === 'download' || state.allow;
    },
    launch: async file => { state.opened = file; return state.error; }
  };
  const cached = async () => path.join(userData, (await readdir(userData)).find(f=>f.startsWith('updates-'))!, filename);
  return {host, policy, state, binary, release, envelope, privateKey, filename, cached, check:() => desktopUpdater(host,policy)()};
}

test('canonical release target and bounded numeric version', async t => {
  const {policy} = await fixture(t);
  for (const origin of ['http://localhost','https://x/a','https://user@x','https://x?query','https://x/#fragment']) {
    assert.throws(() => validatePolicy({...policy,origin}));
  }
  assert.throws(() => validatePolicy({...policy, publicKey:'not-a-key'}));
  assert.throws(() => installerName('win32','arm64','1.0.0'));
  assert.throws(() => installerName('linux','x64','1.0.0'));
  assert.equal(installerName('darwin','x64','1.0.0'),'Harniqo-1.0.0-macos-x64.pkg');
  for (const version of ['1.0.01','1.65536.0','1.2.3/../x','1.2.3-alpha']) assert.throws(() => versionNumber(version));
});

test('reject damaged or stale metadata, cross-channel, wrong target and same-version rebuilds', async t => {
  const {state, envelope, check, release} = await fixture(t);
  for (const fields of [{schema:0}, {appId:'other'}, {feed:release.feed.replace('stable','preview')},
    {feed:release.feed.replace('arm64','x64')}, {issued:0,expires:1}, {expires:release.expires+1},
    {issued:Date.now()+600000}, {size:2**31}, {version:'1.2.9'}, {version:'../evil'}, {sequence:0}]) {
    state.manifest = envelope(fields);
    assert.equal(await check(),'check_failed');
  }
  for (const invalid of ['x'.repeat(16385), '{}', JSON.stringify({...JSON.parse(envelope()),signature:'invalid'})]) {
    state.manifest = invalid;
    assert.equal(await check(),'check_failed');
  }
  assert.equal(state.downloads,0);
  assert.deepEqual(state.prompts,[]);
});

test('persist sequence across restarts, reject equivocation and rollback, withhold older versions', async t => {
  const {state,envelope,check,host} = await fixture(t);
  host.confirm = async () => false;
  assert.equal(await check(),'cancelled');
  for (const fields of [{sequence:4}, {sha256:'b'.repeat(64)}]) {
    state.manifest = envelope(fields);
    assert.equal(await check(),'check_failed');
  }
  state.manifest = envelope({sequence:6, version:'0.9.0'});
  assert.equal(await check(),'current');
  assert.equal(state.downloads,0);
});

test('a newer sequence cannot silently replace a version, including after withdrawal', async t => {
  const {check,state,release,envelope,cached,binary}=await fixture(t);
  state.allow=false;
  assert.equal(await check(),'deferred');
  const previous=await cached();
  for (const replacement of [{sourceCommit:'d'.repeat(40)}, {sha256:'e'.repeat(64)}, {size:release.size+1}]) {
    state.manifest=envelope({...replacement,sequence:6});
    assert.equal(await check(),'check_failed');
    assert.equal(await readFile(previous,'utf8'),binary);
  }
  state.manifest=envelope({sequence:6});
  assert.equal(await check(),'deferred');
  assert.equal(state.downloads,1);
  state.manifest=envelope({sequence:7,version:'1.2.8'});
  assert.equal(await check(),'current');
  await assert.rejects(readFile(previous),{code:'ENOENT'});
  state.manifest=envelope({sequence:8,sourceCommit:'d'.repeat(40)});
  assert.equal(await check(),'check_failed');
  assert.equal(state.downloads,1);
  assert.equal(state.opened,'');
});

test('a conflicting release of the running version cannot poison the cache',async t=>{
  const {check,state,envelope,host}=await fixture(t);
  state.allow=false;
  assert.equal(await check(),'deferred');
  state.manifest=envelope({sequence:10,version:host.runtime.version});
  assert.equal(await check(),'check_failed');
  state.manifest=envelope({sequence:6});
  assert.equal(await check(),'deferred');
  assert.equal(state.downloads,1);
});

test('restart hints require authentic local metadata for a higher version, never launch or fetch', async t=>{
  const {check,state,host,policy,release,cached,binary}=await fixture(t,'win32');
  const pending=()=>pendingUpdate(host.runtime,policy,host.userData);
  assert.equal(await pending(),undefined);
  state.allow=false;
  assert.equal(await check(),'deferred');
  const installer=await cached();
  assert.deepEqual(await pending(),{version:release.version,stage:'staged'});
  assert.equal(await pendingUpdate(host.runtime,{...policy,channel:'preview'},host.userData),undefined);
  await writeFile(installer,'short');
  assert.deepEqual(await pending(),{version:release.version,stage:'interrupted'});
  await rm(installer);
  assert.equal(await pending(),undefined);
  await writeFile(path.join(path.dirname(installer),'download.part'),binary.slice(0,4));
  assert.deepEqual(await pending(),{version:release.version,stage:'interrupted'});
  assert.equal(await pendingUpdate({...host.runtime,version:release.version,appVersion:release.version},policy,host.userData),undefined);
  host.request=async()=>{throw Error('offline')};
  assert.equal(await check(),'check_failed');
  assert.deepEqual(await pending(),{version:release.version,stage:'interrupted'});
  await writeFile(path.join(path.dirname(installer),'manifest.json'),'bad');
  assert.equal(await pending(),undefined);
  assert.equal(state.checks,1);
  assert.equal(state.downloads,1);
  assert.equal(state.opened,'');
});

test('a failed OS handoff is retried only after a fresh check and confirmation',async t=>{
  const {check,state,host,policy,cached,release,binary}=await fixture(t);
  state.error='installer refused';
  assert.equal(await check(),'launch_failed');
  assert.deepEqual(await pendingUpdate(host.runtime,policy,host.userData),{version:release.version,stage:'staged'});
  await writeFile(await cached(),binary.replace('h','z'));
  state.opened='';
  state.error='';
  host.confirm=async()=>false;
  assert.equal(await check(),'cancelled');
  assert.equal(state.downloads,1);
  assert.equal(state.opened,'');
  host.confirm=async()=>true;
  assert.equal(await check(),'opened');
  assert.equal(state.downloads,2);
  assert.equal(await readFile(state.opened,'utf8'),binary);
});

test('failed download has no install effect, retry interrupted updates and recheck local bytes on launch', async t => {
  const {check,state,host,binary,cached} = await fixture(t);
  for (const bytes of ['short',binary+'x',binary.replace('h','z')]) {
    state.bytes = bytes;
    assert.equal(await check(),'download_failed');
    assert.deepEqual(await readdir(path.dirname(await cached())),['manifest.json']);
  }
  state.bytes = binary;
  await writeFile(path.join(path.dirname(await cached()),'download.part'),'interrupted');
  host.confirm = async step => {
    if (step === 'install') await writeFile(await cached(),'tampered');
    return true;
  };
  assert.equal(await check(),'download_failed');
  assert.equal(state.opened,'');
});

test('deferred or failed OS handoff survives restart, installed version clears cache', async t => {
  const {check,state,host,release,filename,cached} = await fixture(t,'win32');
  state.allow = false;
  assert.equal(await check(),'deferred');
  state.allow = true;
  state.error = 'not installed';
  assert.equal(await check(),'launch_failed');
  state.error = '';
  assert.equal(await check(),'opened');
  assert.equal(path.basename(state.opened),filename);
  assert.equal(state.downloads,1);
  assert.deepEqual(state.prompts,['download','install','install','install']);
  host.runtime = {...host.runtime,version:release.version,appVersion:release.version,sourceCommit:release.sourceCommit};
  assert.equal(await check(),'current');
  await assert.rejects(readFile(await cached()),{code:'ENOENT'});
});

test('prevent concurrent checks, refuse withdrawal during user confirmation', async t => {
  const {host,policy,envelope,state} = await fixture(t);
  const check = desktopUpdater(host,policy);
  host.confirm = async step => {
    assert.equal(await check(),'busy');
    if (step === 'install') state.manifest = envelope({sequence:6,version:'1.2.8'});
    return true;
  };
  assert.equal(await check(),'changed');
  assert.equal(state.opened,'');
});

for (const platform of ['darwin','win32']) test('release CLI to desktop for ' + platform, {skip:process.platform==='win32'}, async t => {
  const {host,policy,privateKey,release,state,filename,check,binary} = await fixture(t,platform);
  const root = host.userData;
  const config = path.join(root,'config.json'), key = path.join(root,'key.pem');
  const receiptPath = path.join(root,'receipt.json'), output = path.join(root,'out');
  const team = 'ABCDEFGHIJ', cert = 'A'.repeat(64);
  const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
  const sbom=JSON.stringify({components:[{name:'electron',properties:[
    {name:'harniqo:target',value:platform+'-'+host.runtime.arch},
    {name:'harniqo:license-sha256',value:hash('license')},
    {name:'harniqo:chromium-notice-sha256',value:hash('chromium')},
  ]}]});
  await writeFile(path.join(root,'sbom.cdx.json'),sbom);
  await writeFile(path.join(root,'NOTICE.txt'),'notice');
  await writeFile(path.join(root,'LICENSE'),'license');
  await writeFile(path.join(root,'LICENSES.chromium.html'),'wrong');
  const receipt = {...host.runtime, sbomSha256:hash(sbom), noticeSha256:hash('notice'), updatePolicy:policy, ...release, file:filename, team, appSubmission:randomUUID(),
    installerSubmission:randomUUID(), packageName:'StateKnot.Harniqo', packageVersion:release.version+'.0',
    checkOnly:false, timestampVerified:true, signerSha256:cert};
  await writeFile(config,JSON.stringify(policy));
  await writeFile(key,privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  await writeFile(path.join(root,filename),binary);
  const publish = (dir=output) => spawnSync(process.execPath,['scripts/sign-update.mjs',receiptPath,'7',dir],
    {env:{...process.env,HARNIQO_UPDATE_CONFIG:config,HARNIQO_UPDATE_KEY:key,HARNIQO_UPDATE_SIGNER:platform==='darwin'?team:cert}});
  await writeFile(receiptPath,JSON.stringify({...receipt, team:'0000000000', checkOnly:true}));
  assert.equal(publish().status,1);
  await writeFile(receiptPath,JSON.stringify({...receipt,sbomSha256:undefined}));
  assert.equal(publish().status,1);
  await writeFile(receiptPath,JSON.stringify(receipt));
  const refused = path.join(root,'refused');
  assert.equal(publish(refused).status,1);
  await assert.rejects(readFile(path.join(refused,'manifest.json')),{code:'ENOENT'});
  await writeFile(path.join(root,'LICENSES.chromium.html'),'chromium');
  const result = publish();
  assert.equal(result.status,0,result.stderr.toString());
  for (const name of ['sbom.cdx.json','NOTICE.txt','LICENSE','LICENSES.chromium.html']) {
    assert.deepEqual(await readFile(path.join(output,release.sha256,name)),await readFile(path.join(root,name)));
  }
  state.manifest = await readFile(path.join(output,'manifest.json'),'utf8');
  state.bytes = await readFile(path.join(output,release.sha256,filename),'utf8');
  assert.equal(await check(),'opened');
  assert.equal(state.checks,2);
});
