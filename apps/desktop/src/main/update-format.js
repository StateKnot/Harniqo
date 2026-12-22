// @ts-check
// Shared by the release tools and Electron. No host or filename comes from a feed.
const assert = require('node:assert/strict');
const { createPublicKey } = require('node:crypto');

/** @typedef {{origin:string,channel:'stable'|'preview',publicKey:string}} UpdatePolicy */
/** @param {UpdatePolicy} p */
function validatePolicy(p) {
  assert.deepEqual(Object.keys(p).sort(), ['channel', 'origin', 'publicKey']);
  assert.ok(p.channel === 'stable' || p.channel === 'preview');
  const url = new URL(p.origin);
  assert.ok(url.protocol === 'https:' && p.origin === url.origin);
  assert.equal(typeof p.publicKey, 'string');
  const key = createPublicKey({format:'der', type:'spki', key:Buffer.from(p.publicKey, 'base64')});
  assert.equal(key.asymmetricKeyType, 'ed25519');
  assert.equal(key.export({format:'der', type:'spki'}).toString('base64'), p.publicKey);
  return key;
}

/** @param {string} version */
function versionNumber(version) {
  assert.ok(typeof version === 'string' && /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(version));
  return version.split('.').reduce((n, part) => {
    assert.ok(Number(part) <= 65535);
    return n * 65536 + Number(part);
  }, 0);
}

/** @param {string} platform @param {string} arch @param {string} version */
function installerName(platform, arch, version) {
  versionNumber(version);
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) return 'Harniqo-' + version + '-macos-' + arch + '.pkg';
  assert.ok(platform === 'win32' && arch === 'x64');
  return 'Harniqo-' + version + '-windows-x64.msix';
}

/** @param {UpdatePolicy} policy @param {string} platform @param {string} arch */
function feed(policy, platform, arch) {
  installerName(platform, arch, '0.0.0');
  return policy.origin + '/harniqo/' + policy.channel + '/' + platform + '-' + arch;
}
module.exports = { validatePolicy, versionNumber, installerName, feed,
  lifetime: 14 * 86400_000, maxBytes: 1024 ** 3 };
