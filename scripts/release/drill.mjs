import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { releaseIdentity } from '../../apps/desktop/scripts/installed-smoke.mjs';
import { verifyInventory } from '../../apps/desktop/scripts/distribution.mjs';
import format from '../../apps/desktop/src/main/update-format.js';

const sha=data=>createHash('sha256').update(data).digest('hex');

async function matchFile(path,expected) {
  const stat=await lstat(path);
  assert.ok(stat.isFile() && stat.size>0);
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  assert.equal(hash.digest('hex'),expected,'FILE_DIGEST_MISMATCH');
  return stat.size;
}

export async function checkDesktop(dir,target,plan,pin) {
  const [platform,arch]=target.split('-');
  const data=await readFile(join(dir,'receipt.json'));
  assert.equal(sha(data),pin.receipt_sha256);
  const receipt=JSON.parse(data);
  const identity=releaseIdentity(receipt,platform,arch);
  assert.equal(identity.sourceCommit,plan.source);
  assert.equal(identity.version,plan.version);
  await verifyInventory(platform==='linux' ? dir : join(dir,receipt.sha256),identity,'flat');
  const result={receipt_sha256:pin.receipt_sha256,installer_sha256:receipt.sha256,
    sbom_sha256:identity.sbomSha256,notice_sha256:identity.noticeSha256};
  assert.ok(Number.isSafeInteger(pin.previous_sequence) && pin.previous_sequence>=0);
  if (platform==='linux') {
    const revision=Number(/-([1-9][0-9]*)_amd64\.deb$/u.exec(receipt.package)?.[1]);
    assert.ok(Number.isSafeInteger(revision) && revision>pin.previous_sequence);
    assert.equal(receipt.package,'harniqo-desktop_'+identity.version+'-'+revision+'_amd64.deb');
    assert.match(receipt.fingerprint,/^[0-9A-F]{40}$/u);
    await matchFile(join(dir,'InRelease'),receipt.inReleaseSha256);
    await matchFile(join(dir,receipt.package),receipt.sha256);
    return {...result,sequence:revision,manifest_sha256:receipt.inReleaseSha256};
  }
  assert.equal(identity.updateChannel,plan.channel);
  const manifest=await readFile(join(dir,'manifest.json'));
  const key=format.validatePolicy(receipt.updatePolicy);
  const base=format.feed(receipt.updatePolicy,platform,arch);
  const {release}=format.authenticateManifest(manifest,key,base,receipt.appId);
  const now=Date.now();
  assert.ok(release.issued<=now+300_000 && release.expires>now);
  assert.ok(release.sequence>pin.previous_sequence);
  assert.equal(release.sourceCommit,plan.source);
  assert.equal(release.version,plan.version);
  assert.equal(release.sha256,receipt.sha256);
  assert.equal(await matchFile(join(dir,receipt.sha256,receipt.file),receipt.sha256),release.size);
  return {...result,sequence:release.sequence,manifest_sha256:sha(manifest)};
}

export async function checkBundle(dir,identity,source,expected) {
  // Only execute our checked-out verifier. Never execute code from the read-back directory.
  const tool=fileURLToPath(new URL('../../deploy/private/bundle.py',import.meta.url));
  execFileSync('python3',['-I','-B',tool,'verify',resolve(dir),expected],{stdio:'pipe'});
  const data=await readFile(join(dir,'release.json'));
  assert.equal(sha(data),expected);
  const manifest=JSON.parse(data);
  assert.equal(manifest.identity,identity);
  assert.equal(manifest.revision,source);
  return {release_sha256:expected,runtime_sha256:manifest.files['runtime.tar.gz'],
    images:Object.fromEntries(Object.keys(manifest.images).sort().map(name=>[name,manifest.files[name+'.tar']]))};
}

const desktopTargets=['darwin-arm64','darwin-x64','linux-x64','win32-x64'];
const bundleTargets=['external','runner','standalone'];

export async function readBack(dir,expected) {
  const data=await readFile(join(dir,'plan.json'));
  assert.equal(sha(data),expected,'PLAN_DIGEST_MISMATCH');
  const plan=JSON.parse(data);
  assert.match(plan.source,/^[a-f0-9]{40}$/u);
  format.versionNumber(plan.version);
  assert.ok(['preview','stable'].includes(plan.channel));
  assert.deepEqual(Object.keys(plan.desktop).sort(),desktopTargets,'DESKTOP_TARGETS');
  assert.deepEqual(Object.keys(plan.bundles).sort(),bundleTargets,'BUNDLE_TARGETS');
  await matchFile(join(dir,'Harniqo-'+plan.source+'.tar.gz'),plan.source_sha256);
  const desktop={},bundles={};
  for (const target of desktopTargets) {
    try {
      desktop[target]=await checkDesktop(join(dir,target),target,plan,plan.desktop[target]);
    } catch (cause) {
      throw Error('DESKTOP_'+target.replace('-','_').toUpperCase(),{cause});
    }
  }
  for (const identity of bundleTargets) {
    try {
      assert.match(plan.bundles[identity],/^[0-9a-f]{64}$/u);
      bundles[identity]=await checkBundle(join(dir,identity),identity,plan.source,plan.bundles[identity]);
    } catch (cause) {
      throw Error('BUNDLE_'+identity.toUpperCase(),{cause});
    }
  }
  return {schema:'harniqo.release-readback.v1',plan_sha256:expected,source:plan.source,source_sha256:plan.source_sha256,
    version:plan.version,channel:plan.channel,desktop,bundles,approved_for_distribution:false};
}

if (import.meta.main) {
  try {
    const [dir,expected,...extra]=process.argv.slice(2);
    assert.ok(dir && !extra.length && /^[0-9a-f]{64}$/u.test(expected));
    console.log(JSON.stringify(await readBack(dir,expected),null,2));
  } catch (error) {
    // Keep local paths, environment details and receipt contents out of shared logs.
    const reason=error instanceof Error && /^[A-Z0-9_]{3,64}$/u.test(error.message)?error.message:'CHECK_INPUT_AND_RECEIPTS';
    console.error('Release read-back failed',reason);
    process.exitCode=1;
  }
}
