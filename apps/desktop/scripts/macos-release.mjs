import { stageInventory, verifyInventory } from './distribution.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const desktop = path.resolve(import.meta.dirname, '..');
const artifacts = path.join(desktop, 'artifacts');
const packager = createRequire(createRequire(import.meta.url).resolve('@electron/packager'));
const id = 'org.harniqo.desktop';
const jit = 'com.apple.security.cs.allow-jit';

function run(tool, args, options = {}) {
  const result = spawnSync(tool, args, { cwd: desktop, encoding: 'utf8', timeout: 300000,
    env: { ...process.env, LC_ALL: 'C' }, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(tool)} failed (${result.status}): ${result.stderr?.slice(-600) ?? ''}`);
  return (result.stdout || '').trim();
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function target(arch, major, appleSilicon) {
  if (arch === 'arm64' && appleSilicon && major === '26') return 'arm64';
  if (arch === 'x64' && !appleSilicon && major === '15') return 'x86_64';
  throw new Error('Use native macOS 26 arm64 or macOS 15 Intel; translated builds are unsupported');
}

export function identity(listing, kind, team) {
  assert.match(team, /^[A-Z0-9]{10}$/);
  const matches = [...listing.matchAll(/^\s*\d+\) ([0-9A-F]{40}) "([^"]+)"\s*$/gm)]
    .filter(([, , name]) => name.startsWith(`Developer ID ${kind}: `) && name.endsWith(` (${team})`));
  assert.equal(matches.length, 1, `Expected exactly one valid Developer ID ${kind} identity for this team`);
  return { fingerprint: matches[0][1], name: matches[0][2] };
}

function credentials({ team, profile }) {
  assert.match(profile, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
  const list = policy => run('/usr/bin/security', ['find-identity', '-v', '-p', policy]);
  return { team, profile, application: identity(list('codesigning'), 'Application', team),
    installer: identity(list('basic'), 'Installer', team) };
}

export function accepted(response) {
  assert.match(response.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
  assert.equal(response.status, 'Accepted', `Notarization incomplete for ${response.id}`);
  return response.id;
}

function notarize(file, ticketTarget, profile) {
  const outcome = run('/usr/bin/xcrun', ['notarytool', 'submit', file, '--keychain-profile', profile,
    '--wait', '--timeout', '60m', '--no-progress', '--output-format', 'json'], { timeout: 3700000 });
  const submission = accepted(JSON.parse(outcome));
  run('/usr/bin/xcrun', ['stapler', 'staple', ticketTarget]);
  assess(ticketTarget, ticketTarget.endsWith('.pkg') ? 'install' : 'execute');
  return submission;
}

function assess(file, type) {
  run('/usr/bin/xcrun', ['stapler', 'validate', file]);
  run('/usr/sbin/spctl', ['--assess', '--type', type, '--verbose=4', file]);
}

function verifyApp(app, cpu, version, signing) {
  const plist = path.join(app, 'Contents/Info.plist');
  const value = key => run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]);
  assert.equal(value('CFBundleIdentifier'), id);
  assert.equal(value('CFBundleShortVersionString'), version);
  assert.equal(value('CFBundleExecutable'), 'Harniqo');
  assert.equal(run('/usr/bin/lipo', ['-archs', path.join(app, 'Contents/MacOS/Harniqo')]), cpu);
  run('/usr/bin/codesign', ['--verify', '--strict', '--deep', app]);
  const details = spawnSync('/usr/bin/codesign', ['-dvvv', app], { encoding: 'utf8' });
  assert.equal(details.status, 0);
  assert.match(details.stderr, /flags=.*\bruntime\b/);
  const entitlements = run('/usr/bin/codesign', ['--display', '--xml', '--entitlements', '-', app]);
  const rights = run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: entitlements });
  assert.deepEqual(JSON.parse(rights), { [jit]: true });
  if (signing) {
    const fields = details.stderr.split('\n');
    assert.ok(fields.includes('Authority=' + signing.application.name));
    assert.ok(fields.includes('TeamIdentifier=' + signing.team));
    assert.match(details.stderr, /^Timestamp=.+/m);
  } else {
    assert.match(details.stderr, /^Signature=adhoc$/m);
  }
}

async function installer(stage, cpu, version, signing) {
  const root = path.join(stage, 'root');
  const scripts = path.join(stage, 'scripts');
  const components = path.join(stage, 'components.plist');
  const distribution = path.join(stage, 'Distribution');
  const pkg = path.join(stage, `Harniqo-${version}-macos-${process.arch}.pkg`);
  await mkdir(scripts);
  // A translated Intel installer process must never select the Intel payload on Apple Silicon.
  await writeFile(path.join(scripts, 'preinstall'), `#!/bin/sh
set -eu
[ "$3" = / ] || exit 1
arch=$(/usr/bin/uname -m)
if [ "$(/usr/sbin/sysctl -in hw.optional.arm64)" = 1 ] || [ "$(/usr/sbin/sysctl -in sysctl.proc_translated)" = 1 ]; then arch=arm64; fi
[ "$arch" = "${cpu}" ] && [ "$(/usr/bin/sw_vers -productVersion | /usr/bin/cut -d. -f1)" = "${cpu === 'arm64' ? '26' : '15'}" ] || exit 1
`, { mode: 0o755 });
  await writeFile(components, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><array><dict>
<key>RootRelativeBundlePath</key><string>Harniqo.app</string>
<key>BundleIsRelocatable</key><false/>
<key>BundleHasStrictIdentifier</key><true/>
<key>BundleIsVersionChecked</key><true/>
<key>BundleOverwriteAction</key><string>upgrade</string>
</dict></array></plist>`);
  run('/usr/bin/pkgbuild', ['--root', root, '--component-plist', components, '--ownership', 'recommended',
    '--identifier', id, '--version', version, '--scripts', scripts,
    '--install-location', '/Applications', path.join(stage, 'Desktop.pkg')]);
  await writeFile(distribution, `<?xml version="1.0" encoding="UTF-8"?>
<installer-gui-script minSpecVersion="2">
<title>Harniqo</title>
<options customize="never" hostArchitectures="${cpu}"/>
<domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
<choices-outline><line choice="desktop"/></choices-outline>
<choice id="desktop" visible="false"><pkg-ref id="${id}"/></choice>
<pkg-ref id="${id}" version="${version}">#Desktop.pkg</pkg-ref>
<pkg-ref id="${id}"><must-close><app id="${id}"/></must-close></pkg-ref>
</installer-gui-script>`);
  run('/usr/bin/productbuild', ['--distribution', distribution, '--package-path', stage,
    ...(signing ? ['--sign', signing.installer.name, '--timestamp'] : []), pkg]);
  return pkg;
}

async function verifyPayload(stage, pkg, cpu, version, signing, asarHash, build) {
  const unpacked = path.join(stage, 'expanded');
  if (signing) {
    const result = run('/usr/sbin/pkgutil', ['--check-signature', pkg]);
    assert.ok(result.split('\n').some(line => line.trim() === '1. ' + signing.installer.name),
      'Installer signing identity mismatch');
  }
  run('/usr/sbin/pkgutil', ['--expand-full', pkg, unpacked]);
  const component = path.join(unpacked, 'Desktop.pkg');
  const info = await readFile(path.join(component, 'PackageInfo'), 'utf8');
  assert.ok(info.includes(`identifier="${id}"`) && info.includes(`version="${version}"`));
  assert.match(info, /install-location="\/Applications"/);
  assert.doesNotMatch(info, /<relocate>\s*<bundle/);
  const spec = await readFile(path.join(unpacked, 'Distribution'), 'utf8');
  assert.ok(spec.includes(`hostArchitectures="${cpu}"`) && spec.includes('<must-close>'));
  const gate = path.join(component, 'Scripts/preinstall');
  run('/bin/sh', [gate, pkg, '/Applications', '/']);
  assert.throws(() => run('/bin/sh', [gate, pkg, '/Applications', '/Volumes/Other']));
  const app = path.join(component, 'Payload/Harniqo.app');
  verifyApp(app, cpu, version, signing);
  if (signing) assess(app, 'execute');
  assert.equal(await digest(path.join(app, 'Contents/Resources/app.asar')), asarHash);
  return verifyInventory(path.join(app,'Contents/Resources'), build);
}

async function build(stage, signing, cpu) {
  const commit = run('/usr/bin/git', ['rev-parse', 'HEAD']);
  const clean = () => assert.equal(run('/usr/bin/git', ['status', '--porcelain']), '', 'Use a clean checkout');
  if (signing) clean();
  if (signing) assert.ok(process.env.HARNIQO_UPDATE_CONFIG, 'Provide HARNIQO_UPDATE_CONFIG for signed releases');
  const env = { ...process.env, HARNIQO_RELEASE_STAGE: path.basename(stage), HARNIQO_SOURCE_SHA: commit };
  if (signing) env.CI = 'true';
  for (const file of ['build.mjs', 'package.mjs']) {
    run(process.execPath, [path.join(import.meta.dirname, file)], { env, stdio: 'inherit' });
  }
  const bundle = path.join(stage, 'artifacts/native', 'Harniqo-darwin-' + process.arch);
  const info = JSON.parse(await readFile(path.join(stage, 'dist/build-info.json'), 'utf8'));
  if (signing) assert.ok(info.updatePolicy, 'Missing signed update policy');
  assert.equal(info.sourceCommit, commit);
  assert.equal(info.packageFormat, 'pkg');
  assert.equal(info.appId, id);
  assert.match(info.version, /^\d+\.\d+\.\d+$/);
  if (signing) {
    clean();
    assert.equal(info.sourceDirty, false);
  }
  const app = path.join(stage, 'root/Harniqo.app');
  await mkdir(path.dirname(app));
  await rename(path.join(bundle, 'Harniqo.app'), app);
  const resources = path.join(app, 'Contents/Resources');
  const archive = path.join(resources, 'app.asar');
  const { extractFile } = await import(pathToFileURL(packager.resolve('@electron/asar')).href);
  assert.deepEqual(JSON.parse(extractFile(archive, 'dist/build-info.json')), info);
  const asarHash = await digest(archive);
  const { sign } = await import(pathToFileURL(packager.resolve('@electron/osx-sign')).href);
  const entitlements = path.join(stage, 'jit.plist');
  await writeFile(entitlements, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>${jit}</key><true/></dict></plist>`);
  await sign({
    app, identity: signing?.application.fingerprint ?? '-', identityValidation: Boolean(signing),
    preAutoEntitlements: false, preEmbedProvisioningProfile: false, strictVerify: true,
    optionsForFile: () => ({ hardenedRuntime: true, entitlements, ...(signing ? {} : { timestamp: 'none' }) }),
  });
  verifyApp(app, cpu, info.version, signing);
  let appSubmission, installerSubmission;
  if (signing) {
    const zip = path.join(stage, 'Harniqo.zip');
    run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, zip]);
    appSubmission = notarize(zip, app, signing.profile);
  }
  const pkg = await installer(stage, cpu, info.version, signing);
  if (signing) installerSubmission = notarize(pkg, pkg, signing.profile);
  const inventory = await verifyPayload(stage, pkg, cpu, info.version, signing, asarHash, info);
  if (!signing) return { checkOnly: true, notarized: false, cpu, asarHash, ...info };
  clean();
  assert.equal(run('/usr/bin/git', ['rev-parse', 'HEAD']), commit);
  const receipt = { ...info, platform: 'darwin', arch: process.arch, team: signing.team, asarHash,
    appSubmission, installerSubmission, file: path.basename(pkg), sha256: await digest(pkg) };
  const result = path.join(stage, 'verified');
  await mkdir(result);
  await stageInventory(result,inventory);
  await rename(pkg, path.join(result, receipt.file));
  await writeFile(path.join(result, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  const output = path.join(artifacts, 'macos', info.version);
  await mkdir(output, { recursive: true });
  assert.equal(await realpath(output), output);
  await rename(result, path.join(output, process.arch));
  return receipt;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { check: { type: 'boolean' }, team: { type: 'string' }, profile: { type: 'string' } } });
  assert.equal(process.platform, 'darwin');
  assert.equal(process.version, 'v24.22.1');
  assert.ok(!values.check || Object.keys(values).length === 1, 'Use --check alone');
  assert.notEqual(run('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated']), '1', 'Use native Node.js');
  const appleSilicon = run('/usr/sbin/sysctl', ['-in', 'hw.optional.arm64']) === '1';
  const cpu = target(process.arch, run('/usr/bin/sw_vers', ['-productVersion']).split('.')[0], appleSilicon);
  const signing = values.check ? null : credentials(values);
  // The staging directory is private. The installed root-owned payload must
  // still be readable and executable by unprivileged desktop users.
  process.umask(0o022);
  await mkdir(artifacts, { recursive: true });
  assert.equal(await realpath(artifacts), artifacts);
  const stage = await mkdtemp(path.join(artifacts, 'release-'));
  try {
    console.log(JSON.stringify(await build(stage, signing, cpu)));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
