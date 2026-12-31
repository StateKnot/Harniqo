import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, writeFile, mkdir, copyFile, constants } from 'node:fs/promises';
import path from 'node:path';
import format from '../src/main/update-format.js';
import { stageInventory, verifyInventory } from './distribution.mjs';

// Only consume receipts transported directly from the trusted native signing jobs.
async function publish(receiptPath, sequence, output) {
  assert.ok(Number.isSafeInteger(sequence) && sequence > 0);
  const policy = JSON.parse(await readFile(process.env.HARNIQO_UPDATE_CONFIG, 'utf8'));
  const publicKey = format.validatePolicy(policy);
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  const { appId, version, platform, arch, sourceCommit, sha256, file } = receipt;
  assert.deepEqual(receipt.updatePolicy, policy);
  assert.equal(appId, 'org.harniqo.desktop');
  assert.equal(receipt.sourceDirty, false);
  assert.match(sourceCommit, /^[0-9a-f]{40}$/);
  assert.match(receipt.sbomSha256, /^[0-9a-f]{64}$/);
  assert.match(receipt.noticeSha256, /^[0-9a-f]{64}$/);
  assert.match(sha256, /^[0-9a-f]{64}$/);
  assert.equal(file, format.installerName(platform, arch, version));
  if (platform === 'darwin') {
    assert.equal(receipt.packageFormat, 'pkg');
    assert.match(receipt.team, /^[A-Z0-9]{10}$/);
    assert.equal(receipt.team, process.env.HARNIQO_UPDATE_SIGNER);
    for (const id of [receipt.appSubmission, receipt.installerSubmission]) {
      assert.match(id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
    }
  } else {
    assert.equal(receipt.packageFormat, 'msix');
    assert.equal(receipt.packageName, 'StateKnot.Harniqo');
    assert.equal(receipt.packageVersion, version + '.0');
    assert.equal(receipt.checkOnly, false);
    assert.equal(receipt.timestampVerified, true);
    assert.match(receipt.signerSha256, /^[0-9A-F]{64}$/);
    assert.equal(receipt.signerSha256, process.env.HARNIQO_UPDATE_SIGNER);
  }

  const inventory = await verifyInventory(path.dirname(receiptPath),receipt,'flat');
  const keyPath = process.env.HARNIQO_UPDATE_KEY;
  const permissions = await lstat(keyPath);
  assert.ok(permissions.isFile() && permissions.uid === process.getuid() && !(permissions.mode & 0o077));
  const key = createPrivateKey(await readFile(keyPath));
  assert.ok(publicKey.equals(createPublicKey(key)));
  const source = path.join(path.dirname(receiptPath), file);
  const stat = await lstat(source);
  assert.ok(stat.isFile() && stat.size > 0 && stat.size <= format.maxBytes);
  await mkdir(output);
  await mkdir(path.join(output, sha256));
  await stageInventory(path.join(output,sha256),inventory);
  const destination = path.join(output, sha256, file);
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(destination)) hash.update(chunk);
  assert.equal(hash.digest('hex'), sha256);
  assert.equal((await lstat(destination)).size, stat.size);
  const issued = Date.now();
  const feed = format.feed(policy, platform, arch);
  const payload = Buffer.from(JSON.stringify({ schema: 1, appId, feed, sequence, issued,
    expires: issued + format.lifetime, version, sourceCommit, sha256, size: stat.size }));
  const envelope = { payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') };
  await writeFile(path.join(output, 'manifest.json'), JSON.stringify(envelope) + '\n', {flag:'wx'});
  console.log(JSON.stringify({feed, version, sequence, sha256, expires: issued + format.lifetime}));
}

process.umask(0o077);
try {
  assert.equal(process.argv.length, 5);
  await publish(process.argv[2], Number(process.argv[3]), process.argv[4]);
} catch {
  console.error('Update signing failed. Check the trusted receipt, distribution materials, installer, channel, sequence, signing identity, key permissions and new output directory.');
  process.exitCode = 1;
}
