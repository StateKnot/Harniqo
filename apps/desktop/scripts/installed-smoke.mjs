import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { documents, verifyInventory } from './distribution.mjs';
import format from '../src/main/update-format.js';

async function digest(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

// The operator supplies the trusted native job receipt separately from the installed app.
export function releaseIdentity(receipt, platform, arch) {
  const {appId, appName, sourceDirty, sourceCommit, sourceInputHash, version, packageFormat} = receipt;
  assert.equal(appId, 'org.harniqo.desktop');
  assert.equal(appName, 'Harniqo');
  assert.equal(sourceDirty, false);
  assert.equal(receipt.platform, platform);
  assert.equal(receipt.arch, arch);
  assert.match(sourceCommit, /^[a-f0-9]{40}$/);
  assert.match(sourceInputHash, /^[a-f0-9]{64}$/);
  assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
  assert.match(platform === 'darwin' ? receipt.asarHash : receipt.asarSha256, /^[a-f0-9]{64}$/);
  format.versionNumber(version);
  const identity = {appId, appName, sourceDirty, sourceCommit, sourceInputHash, version, packageFormat, platform, arch};
  for (const key of Object.values(documents)) {
    assert.match(receipt[key],/^[a-f0-9]{64}$/);
    identity[key] = receipt[key];
  }
  if (platform === 'linux') {
    assert.equal(arch, 'x64');
    assert.equal(packageFormat, 'deb');
    assert.equal(receipt.commit, sourceCommit);
    assert.match(receipt.inReleaseSha256, /^[a-f0-9]{64}$/);
    return identity;
  }
  assert.equal(receipt.file, format.installerName(platform, arch, version));
  format.validatePolicy(receipt.updatePolicy);
  if (platform === 'darwin') {
    assert.equal(packageFormat, 'pkg');
    for (const id of [receipt.appSubmission, receipt.installerSubmission]) {
      assert.match(id, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    }
  } else {
    assert.equal(packageFormat, 'msix');
    assert.equal(receipt.packageName, 'StateKnot.Harniqo');
    assert.equal(receipt.packageVersion, version + '.0');
    assert.equal(receipt.checkOnly, false);
    assert.equal(receipt.timestampVerified, true);
  }
  return {...identity, updateChannel:receipt.updatePolicy.channel};
}

export async function installedBuild(receiptPath, installer, executable) {
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  const expected = releaseIdentity(receipt, process.platform, process.arch);
  const app = await realpath(executable);
  let archive;
  if (process.platform === 'darwin') {
    assert.equal(app, '/Applications/Harniqo.app/Contents/MacOS/Harniqo');
    archive = path.resolve(path.dirname(app), '../Resources/app.asar');
  } else {
    if (process.platform === 'linux') assert.equal(app, '/opt/harniqo-desktop/Harniqo');
    else {
      assert.equal(path.basename(app), 'Harniqo.exe');
      assert.ok(path.basename(path.dirname(app)).startsWith('StateKnot.Harniqo_' + receipt.packageVersion + '_x64__'));
    }
    archive = path.join(path.dirname(app), 'resources', 'app.asar');
  }
  await verifyInventory(path.dirname(archive), receipt);
  return {expected, app, evidence:await verifyFiles(receipt, installer, archive)};
}

export async function verifyFiles(receipt, installer, archive) {
  const asarSha256 = receipt.platform === 'darwin' ? receipt.asarHash : receipt.asarSha256;
  assert.equal(await digest(installer), receipt.sha256, 'Installer differs from approved release');
  assert.equal(await digest(archive), asarSha256, 'Installed application differs from approved release');
  return {installerSha256:receipt.sha256, asarSha256};
}
