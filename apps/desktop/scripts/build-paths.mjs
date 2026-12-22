import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import path from 'node:path';

const desktop = path.resolve(import.meta.dirname, '..');
const artifacts = path.join(desktop, 'artifacts');

// Release jobs must never consume an old engineering build or overwrite it.
// A stage is always a fresh child allocated by the platform packaging script.
export async function buildPaths(stage = process.env.HARNIQO_RELEASE_STAGE) {
  if (!stage) return { dist: path.join(desktop, 'dist'), artifacts };
  assert.match(stage, /^release-[A-Za-z0-9]{6}$/);
  const root = path.join(artifacts, stage);
  assert.equal(await realpath(root), root, 'Refusing redirected release stage');
  return { dist: path.join(root, 'dist'), artifacts: path.join(root, 'artifacts') };
}
