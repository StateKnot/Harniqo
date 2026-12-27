// Preserve the original arm64-only command for existing installations.
import assert from 'node:assert/strict';
assert.equal(process.arch, 'arm64');
await import('./install-macos.mjs');
