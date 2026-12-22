import assert from 'node:assert/strict';
import test from 'node:test';
import { accepted, identity, target } from './macos-release.mjs';
import { buildPaths } from './build-paths.mjs';

test('release builds require the matching native host and OS', () => {
  assert.equal(target('arm64', '26', true), 'arm64');
  assert.equal(target('x64', '15', false), 'x86_64');
  assert.throws(() => target('x64', '15', true));
  assert.throws(() => target('arm64', '15', true));
  assert.throws(() => target('x64', '26', false));
});

test('application and installer identities are distinct, exact and unambiguous', () => {
  const team = 'A123456789';
  const app = `Developer ID Application: Example (${team})`;
  const installer = `Developer ID Installer: Example (${team})`;
  const listing = `  1) ${'A'.repeat(40)} "${app}"
  2) ${'B'.repeat(40)} "${installer}"
  3) ${'C'.repeat(40)} "Apple Development: Example (${team})"
     3 valid identities found`;
  assert.equal(identity(listing, 'Application', team).fingerprint, 'A'.repeat(40));
  assert.equal(identity(listing, 'Installer', team).name, installer);
  assert.throws(() => identity(listing, 'Installer', 'B123456789'));
  assert.throws(() => identity(listing + '\n' + listing, 'Application', team));
  assert.throws(() => identity('', 'Installer', team));
});

test('only an accepted, identified submission can be stapled', () => {
  const id = '35ad330f-62ac-4b21-98f2-48be0ef49d57';
  assert.equal(accepted({ id, status: 'Accepted' }), id);
  for (const status of ['Invalid', 'In Progress', 'Rejected', undefined]) {
    assert.throws(() => accepted({ id, status }));
  }
  assert.throws(() => accepted({ status: 'Accepted', id: '' }));
});

test('release staging cannot select an arbitrary deletion target', async () => {
  await assert.rejects(buildPaths('../../dist'));
  await assert.rejects(buildPaths('native'));
  const regular = await buildPaths('');
  assert.ok(regular.dist.endsWith('dist') && regular.artifacts.endsWith('artifacts'));
});
