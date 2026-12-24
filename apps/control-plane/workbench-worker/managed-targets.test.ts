import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { publishWorkerTarget, readManagedTargets, retireWorkerTarget } from './managed-targets.ts';
import type { WorkerTarget } from './managed-targets.ts';

async function registry(t: TestContext) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'harniqo-managed-targets-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function target(): WorkerTarget {
  return {
    binding: {
      organizationId: randomUUID(), projectId: randomUUID(), principalId: randomUUID(), workspaceId: randomUUID(),
      executionTargetId: randomUUID(), deploymentRevisionId: randomUUID(), configurationRevisionId: randomUUID(),
      budgetPolicyId: randomUUID(), runtimeInstanceId: randomUUID(), harnessReleaseId: randomUUID(),
      platformEpoch: randomUUID(), instanceGeneration: 1,
    },
    origin: 'https://127.0.0.1:10062', caFile: '/test/ca.pem',
    certFile: '/test/worker.pem', keyFile: '/test/worker.key',
  };
}

test('a delayed publication cannot reopen a retired runtime after restart', async t => {
  const directory = await registry(t);
  const old = target(), current = target();
  await publishWorkerTarget(directory, old);
  await publishWorkerTarget(directory, current);
  await retireWorkerTarget(directory, old.binding);
  await retireWorkerTarget(directory, old.binding);
  await assert.rejects(publishWorkerTarget(directory, old), { message: 'managed_target_retired' });
  // Model a crash between linking an old entry and removing it after discovery of the durable fence.
  await writeFile(join(directory, old.binding.runtimeInstanceId + '.json'), JSON.stringify(old), { mode: 0o600 });
  assert.deepEqual(await readManagedTargets(directory), [current]);
  await retireWorkerTarget(directory, old.binding);
  assert.deepEqual(await readManagedTargets(directory), [current]);
});

test('retiring with the wrong member or revision preserves the exact binding', async t => {
  const directory = await registry(t);
  const original = target();
  await publishWorkerTarget(directory, original);
  for (const altered of [{ principalId: randomUUID() }, { deploymentRevisionId: randomUUID() }, { instanceGeneration: 2 }]) {
    await assert.rejects(retireWorkerTarget(directory, { ...original.binding, ...altered }), { message: 'invalid_hermes_worker_target' });
    assert.deepEqual(await readManagedTargets(directory), [original]);
  }
  // The wrong request did not write a tombstone; re-publishing the same immutable target remains valid.
  await publishWorkerTarget(directory, original);
  await assert.rejects(publishWorkerTarget(directory, { ...original, origin: 'https://127.0.0.1:10063' }));
  assert.deepEqual(await readManagedTargets(directory), [original]);
});

test('a damaged entry is reported independently of other registered members', async t => {
  const directory = await registry(t);
  const damaged = target(), healthy = target();
  await publishWorkerTarget(directory, healthy);
  const path = join(directory, damaged.binding.runtimeInstanceId + '.json');
  await writeFile(path, '{', { mode: 0o600 });
  let invalid = 0;
  assert.deepEqual(await readManagedTargets(directory, () => { invalid++; }), [healthy]);
  assert.equal(invalid, 1);
  assert.equal(await readFile(path, 'utf8'), '{');
  await writeFile(path, JSON.stringify(damaged));
  const ids = (await readManagedTargets(directory)).map(entry => entry.binding.runtimeInstanceId).sort();
  assert.deepEqual(ids, [damaged.binding.runtimeInstanceId, healthy.binding.runtimeInstanceId].sort());
});
