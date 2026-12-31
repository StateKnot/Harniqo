import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { ProjectPrincipal } from '../workbench-store/index.ts';
import { recordAttemptModelUsage } from './index.ts';
import type { AttemptModelObservation } from './index.ts';

export async function verifyRunUsage(worker: Kysely<unknown>, scope: ProjectPrincipal & { runId: string; attemptId: string },
  nativeRunId: string, read: () => Promise<Response>) {
  const get = async () => {
    const response = await read();
    assert.equal(response.status, 200);
    return response.json() as Promise<{ run_id: string; environments: { attempt_id: string; duration_ms: number }[]; records: { usage_id: string; model?: string }[]; next_cursor: null }>;
  };
  const initial = await get();
  assert.equal(initial.environments.length, 1);
  assert.equal(initial.environments[0]!.attempt_id, scope.attemptId);
  assert.ok(initial.environments[0]!.duration_ms >= 0);
  assert.equal(initial.records.length, 1);
  assert.equal(initial.next_cursor, null);
  assert.partialDeepStrictEqual(initial, { run_id: scope.runId, records: [{
    attempt_id: scope.attemptId, source_id: nativeRunId, source: 'unavailable', category: 'model',
    precision: 'unknown', cost: { precision: 'unknown' },
  }] });
  const unknown = initial.records[0]!;
  assert.ok(!Object.hasOwn(unknown, 'tokens'));
  const observation: AttemptModelObservation = { nativeRunId, ...(unknown.model && { servedModel: unknown.model }) };
  const write = (value: AttemptModelObservation) => worker.transaction().execute(async tx => {
    await sql`SELECT set_config('app.organization_id', ${scope.organizationId}, true),
      set_config('app.project_id', ${scope.projectId}, true), set_config('app.principal_id', ${scope.principalId}, true)`.execute(tx);
    await recordAttemptModelUsage(tx, scope, value);
  });
  const tokens = { input: 73, output: 0 };
  await assert.rejects(write({ ...observation, nativeRunId: 'run_' + randomBytes(16).toString('hex'), tokens }), { code: '23503' });
  await Promise.all([write({ ...observation, tokens }), write({ ...observation, tokens })]);
  const reported = await get();
  assert.deepEqual(reported.environments, initial.environments, 'late model reports preserve the allocation');
  assert.equal(reported.records.length, 1);
  assert.partialDeepStrictEqual(reported.records[0], {
    attempt_id: scope.attemptId, source_id: nativeRunId, source: 'hermes_admission_usage', precision: 'actual',
    tokens, cost: { precision: 'unknown' },
  });
  assert.notEqual(reported.records[0]!.usage_id, unknown.usage_id);
  assert.deepEqual((reported.records[0] as { tokens?: unknown }).tokens, tokens, 'partial report preserves missing totals');
  await write(observation);
  await assert.rejects(write({ ...observation, tokens: { ...tokens, output: 1 } }), /native_run_usage_replay_conflict/u);
  assert.deepEqual(await get(), reported, 'conflicts and an older unavailable receipt cannot overwrite the observation');
  assert.equal((await sql`SELECT usage_id FROM harniqo.attempt_model_usage`.execute(worker)).rows.length, 0);
}
