import assert from 'node:assert/strict';
import test from 'node:test';
import { manifest, msixVersion, signingOptions } from './windows-release.mjs';

test('MSIX identity binds x64, desktop executable, publisher and exact numeric version', () => {
  const xml = manifest('0.1.0', 'CN="Example & Team", O=A<B>');
  assert.match(xml, /Name="StateKnot\.Harniqo" Publisher="CN=&quot;Example &amp; Team&quot;, O=A&lt;B&gt;" Version="0.1.0.0" ProcessorArchitecture="x64"/);
  assert.ok(xml.includes('Executable="Harniqo.exe"'));
  assert.ok(xml.includes('Name="Windows.Desktop" MinVersion="10.0.26200.0"'));
  assert.ok(xml.includes('Square44x44Logo="Assets\\Small.png"'));
  for (const bad of ['0.0.0', '01.0.1', '2.3.65536', '1.0', '1.0.1-rc', '1.0.1.0']) {
    assert.throws(() => msixVersion(bad));
  }
});

test('test identity cannot be combined with distribution or timestamp settings', () => {
  const cert = 'a'.repeat(64);
  assert.equal(signingOptions(['--check']).check, true);
  assert.throws(() => signingOptions(['--check', '--certificate', cert]));
  const args = ['--certificate', cert, '--publisher', 'CN=Example', '--timestamp'];
  const stamp = 'https://tsa.example.invalid/service';
  assert.equal(signingOptions([...args, stamp]).certificate, cert.toUpperCase());
  assert.throws(() => signingOptions(['--certificate', 'a'.repeat(40), ...args.slice(2), stamp]));
  for (const bad of ['http://tsa.example.invalid', 'https://user@tsa.example.invalid', stamp+'?token=x']) {
    assert.throws(() => signingOptions([...args, bad]));
  }
  assert.throws(() => signingOptions([]));
});
