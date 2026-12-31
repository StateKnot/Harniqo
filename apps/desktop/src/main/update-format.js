// @ts-check
// Shared by the release tools and Electron. No host or filename comes from a feed.
const assert = require('node:assert/strict');
const { createPublicKey, createHash, verify } = require('node:crypto');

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

const lifetime = 14 * 86400_000;
const maxBytes = 1024 ** 3;
const metadataLimit = 16384;

// Cached, expired manifests still supply a sequence floor. Check freshness at the call site.
/** @param {Buffer} data @param {import('node:crypto').KeyObject} key @param {string} base @param {string} appId */
function authenticateManifest(data, key, base, appId) {
  assert.ok(data.length <= metadataLimit);
  const envelope = JSON.parse(data.toString('utf8'));
  assert.ok(typeof envelope.payload === 'string' && typeof envelope.signature === 'string');
  const bytes = Buffer.from(envelope.payload, 'base64');
  assert.ok(verify(null, bytes, key, Buffer.from(envelope.signature, 'base64')));
  const r = JSON.parse(bytes.toString('utf8'));
  assert.ok(r.schema === 1 && r.feed === base && r.appId === appId);
  assert.ok(Number.isSafeInteger(r.sequence) && r.sequence > 0);
  assert.ok(Number.isSafeInteger(r.size) && r.size > 0 && r.size <= maxBytes);
  assert.ok(Number.isSafeInteger(r.issued) && Number.isSafeInteger(r.expires));
  assert.ok(r.expires > r.issued && r.expires - r.issued <= lifetime);
  assert.match(r.sourceCommit, /^[a-f0-9]{40}$/);
  assert.match(r.sha256, /^[a-f0-9]{64}$/);
  versionNumber(r.version);
  return {release:r, id:createHash('sha256').update(bytes).digest('hex')};
}

module.exports = { validatePolicy, versionNumber, installerName, feed,
  lifetime, maxBytes, metadataLimit, authenticateManifest };
