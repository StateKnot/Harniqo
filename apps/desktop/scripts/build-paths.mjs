import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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

// Files outside the desktop tree are shared by the build and the native CI
// baseline. Keep the workflow path filters in sync when adding a dependency.
export const workspaceBuildInputs = [
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.node-version', 'LICENSE',
  'packages/client/experiment-reader.mjs', 'packages/client/experiment-reader.d.mts',
  'packages/client/execution-requirements.ts', 'packages/client/experiment-ledger.mjs', 'packages/client/experiment-ledger.d.mts',
  'packages/client/package.json', 'packages/client/discovery.ts', 'packages/client/runtime.ts',
  'packages/contracts/package.json', 'packages/contracts/discovery.ts', 'packages/contracts/validation.ts',
  'packages/contracts/compatibility.ts', 'packages/contracts/schemas/contract.schema.json',
  ...['.nvmrc', 'tsconfig.base.json'].filter(name => existsSync(path.resolve(desktop, '../..', name))),
];
