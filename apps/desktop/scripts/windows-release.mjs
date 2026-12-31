import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { arch as nativeArch } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { stageInventory, verifyInventory } from './distribution.mjs';

const desktop = path.resolve(import.meta.dirname, '..');
const artifacts = path.join(desktop, 'artifacts');
const packageName = 'StateKnot.Harniqo';
const testPublisher = 'CN=Harniqo Packaging Test';

export function signingOptions(args) {
  const { values } = parseArgs({ args, options: {
    check: { type: 'boolean' }, certificate: { type: 'string' },
    publisher: { type: 'string' }, timestamp: { type: 'string' },
  } });
  if (values.check) {
    assert.equal(Object.keys(values).length, 1, 'Do not mix test and distribution credentials');
    return { check: true, publisher: testPublisher };
  }
  assert.match(values.certificate, /^[a-fA-F0-9]{64}$/, 'Supply the approved certificate SHA-256');
  assert.match(values.publisher, /^(?=.*\bCN=)[^\x00-\x1f]{1,8192}$/u);
  assert.notEqual(values.publisher, testPublisher);
  const url = new URL(values.timestamp);
  assert.ok(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash,
    'Use a public HTTPS timestamp URL without credentials');
  return { ...values, check: false, timestamp: url.href, certificate: values.certificate.toUpperCase() };
}

export function msixVersion(version) {
  assert.match(version, /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/);
  assert.ok(version.split('.').every(part => Number(part) <= 65535) && version !== '0.0.0');
  return version + '.0';
}

export function manifest(version, publisher) {
  const subject = publisher.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
 xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
 xmlns:uap10="http://schemas.microsoft.com/appx/manifest/uap/windows10/10"
 xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
 IgnorableNamespaces="uap uap10 rescap">
  <Identity Name="${packageName}" Publisher="${subject}" Version="${msixVersion(version)}" ProcessorArchitecture="x64"/>
  <Properties>
    <DisplayName>Harniqo</DisplayName>
    <PublisherDisplayName>StateKnot</PublisherDisplayName>
    <Logo>Assets\\Store.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.26200.0" MaxVersionTested="10.0.26200.0"/>
  </Dependencies>
  <Resources><Resource Language="zh-CN"/><Resource Language="en-US"/></Resources>
  <Applications>
    <Application Id="Harniqo" Executable="Harniqo.exe" uap10:RuntimeBehavior="packagedClassicApp" uap10:TrustLevel="mediumIL">
      <uap:VisualElements DisplayName="Harniqo" Description="Harniqo desktop client" BackgroundColor="#1F3A37"
        Square150x150Logo="Assets\\Medium.png" Square44x44Logo="Assets\\Small.png"/>
    </Application>
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust"/></Capabilities>
</Package>\n`;
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function release(stage, signing) {
  const git = (...args) => execFileSync('git', args, { cwd: desktop, encoding: 'utf8' }).trim();
  const commit = git('rev-parse', 'HEAD');
  const clean = () => {
    assert.equal(git('status', '--porcelain'), '', 'Use a clean checkout');
    assert.equal(git('rev-parse', 'HEAD'), commit);
  };
  clean();
  if (process.env.HARNIQO_SOURCE_SHA) assert.equal(process.env.HARNIQO_SOURCE_SHA, commit);
  if (!signing.check) assert.ok(process.env.HARNIQO_UPDATE_CONFIG, 'Provide HARNIQO_UPDATE_CONFIG for signed releases');
  const env = { ...process.env, CI: 'true', HARNIQO_RELEASE_STAGE: path.basename(stage), HARNIQO_SOURCE_SHA: commit };
  for (const script of ['build.mjs', 'package.mjs']) {
    execFileSync(process.execPath, [path.join(import.meta.dirname, script)], { cwd: desktop, env, stdio: 'inherit' });
  }
  const info = JSON.parse(await readFile(path.join(stage, 'dist/build-info.json'), 'utf8'));
  if (!signing.check) assert.ok(info.updatePolicy, 'Missing signed update policy');
  const payload = path.join(stage, 'artifacts/native/Harniqo-win32-x64');
  assert.equal(await realpath(payload), payload);
  assert.equal(info.appId, 'org.harniqo.desktop');
  assert.equal(info.packageFormat, 'msix');
  assert.equal(info.sourceDirty, false);
  assert.equal(info.sourceCommit, commit);
  const packager = createRequire(createRequire(import.meta.url).resolve('@electron/packager'));
  const { extractFile } = await import(pathToFileURL(packager.resolve('@electron/asar')).href);
  const archive = path.join(payload, 'resources/app.asar');
  assert.deepEqual(JSON.parse(extractFile(archive, 'dist/build-info.json')), info);
  const asarHash = await sha256(archive);
  const file = `Harniqo-${info.version}-windows-x64.msix`;
  const version = msixVersion(info.version);
  await writeFile(path.join(payload, 'AppxManifest.xml'), manifest(info.version, signing.publisher), { flag: 'wx' });
  await writeFile(path.join(stage, 'request.json'), JSON.stringify({ ...signing, file, version, packageName }), { flag: 'wx' });
  clean();
  execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', path.join(import.meta.dirname, 'windows-msix.ps1'),
    '-Stage', stage], { cwd: desktop, stdio: 'inherit' });
  const pkg = path.join(stage, file);
  const verified = JSON.parse(await readFile(path.join(stage, 'verified.json'), 'utf8'));
  assert.equal(verified.checkOnly, signing.check);
  assert.equal(verified.publisher, signing.publisher);
  assert.equal(verified.packageVersion, version);
  assert.equal(verified.asarSha256, asarHash);
  const inventory = await verifyInventory(path.join(stage,'unpacked/resources'),info);
  assert.equal(verified.sha256, await sha256(pkg));
  clean();
  const result = { ...info, platform: 'win32', arch: 'x64', packageName, ...verified };
  if (signing.check) return result;
  assert.equal(verified.signerSha256, signing.certificate);
  assert.equal(verified.timestampVerified, true);
  const ready = path.join(stage, 'verified');
  await mkdir(ready);
  await stageInventory(ready,inventory);
  await rename(pkg, path.join(ready, file));
  await writeFile(path.join(ready, 'receipt.json'), JSON.stringify({ ...result, file }, null, 2) + '\n');
  const out = path.join(artifacts, 'windows', info.version);
  await mkdir(out, { recursive: true });
  assert.equal(await realpath(out), out);
  await rename(ready, path.join(out, 'x64'));
  return result;
}

if (import.meta.main) {
  const signing = signingOptions(process.argv.slice(2));
  assert.equal(process.platform, 'win32');
  assert.equal(process.arch, 'x64');
  assert.equal(nativeArch(), 'x64');
  assert.equal(process.version, 'v24.22.1');
  await mkdir(artifacts, { recursive: true });
  assert.equal(await realpath(artifacts), artifacts);
  const stage = await mkdtemp(path.join(artifacts, 'release-'));
  try {
    console.log(JSON.stringify(await release(stage, signing)));
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}
