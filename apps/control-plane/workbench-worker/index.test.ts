import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { applySchema } from '../release-schema.ts';
import { registerFixture } from '../workbench-store/runtime-catalog.integration.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { fromKysely, PgBoss } from 'pg-boss';
import type { HermesJob, OpenAuthorizedExecution } from '../workbench-execution/index.ts';
import { createWorkbenchQueue, startWorkbenchProducer, WORKBENCH_QUEUE_SCHEMA, WORKBENCH_RUN_QUEUE } from '../workbench-queue/index.ts';
import { acceptRun, readRunSnapshot, requestRunStop } from '../workbench-store/index.ts';
import { startHermesWorker } from './index.ts';
import type { HermesWorker, WorkerIssue } from './index.ts';

function database(url: URL) {
  return new Kysely<unknown>({ dialect: new PostgresDialect({
    pool: new Pool({ connectionString: url.href, max: 3, connectionTimeoutMillis: 3000, statement_timeout: 5000 }),
  }) });
}

async function eventually(condition: () => Promise<boolean>) {
  const deadline = Date.now() + 6000;
  while (!await condition()) {
    assert.ok(Date.now() < deadline, 'worker did not reach the expected durable state');
    await sleep(25);
  }
}

test('PostgreSQL worker resumes ACKed assignments, lost start receipts and orphaned queue claims', { timeout: 25_000 }, async () => {
  const adminUrl = new URL(process.env.HARNIQO_TEST_POSTGRES_URL!);
  assert.equal(adminUrl.protocol, 'postgresql:');
  assert.equal(adminUrl.hostname, '127.0.0.1');
  assert.equal(adminUrl.pathname, '/harniqo_workbench_worker_test');
  assert.equal(adminUrl.search, '');
  const roleUrls = ['harniqo_migrator', 'harniqo_control', 'harniqo_worker', 'harniqo_provisioner',
    'harniqo_runner_api', 'harniqo_runner_operator', 'harniqo_model_gateway'].map(username => {
    const url = new URL(adminUrl);
    url.username = username;
    url.password = randomBytes(32).toString('hex');
    return url;
  });
  const [ownerUrl, controlUrl, workerUrl] = roleUrls as [URL, URL, URL];
  const admin = database(adminUrl);
  const owner = database(ownerUrl);
  const control = database(controlUrl);
  const worker = database(workerUrl);
  const scope = { organizationId: randomUUID(), projectId: randomUUID(), principalId: randomUUID() };
  const session = randomUUID();
  const workspace = randomUUID();
  const releaseId = randomUUID();
  const target = randomUUID();
  const request = {
    deployment_revision_id: randomUUID(), configuration_revision_id: randomUUID(), input_snapshot_id: randomUUID(),
    budget_policy_id: randomUUID(), prompt: 'worker recovery test', required_capabilities: [],
  };
  let producer: PgBoss | undefined;
  let consumer: PgBoss | undefined;
  let loop: HermesWorker | undefined;
  const issues: WorkerIssue[] = [];
  let starts = 0;
  let allowTerminal = false;
  let stops = 0;
  let opens = 0;
  let lookups = 0;
  let loseStartReceipt = false;
  let exposeStartReceipt = false;
  const receipts = new Map<string, {
    identity: Parameters<OpenAuthorizedExecution>[0]; requestSha256: string; nativeRunId: string;
  }>();
  const open: OpenAuthorizedExecution = async identity => {
    opens++;
    const nativeRunId = 'run_' + identity.runId.replaceAll('-', '');
    return {
      identity,
      async assertLive() { return true; },
      async hasNativeSession() { return true; },
      async confirmTerminal(id) {
        return allowTerminal ? { nativeRunId: id, writerExited: true, servedModel: 'fixture-model' } : null;
      },
      async requestStop(id) {
        assert.equal(id, nativeRunId);
        stops++;
        return { nativeRunId: id, writerExited: true };
      },
      hermes: {
        async attach(nativeSessionId) { return { nativeSessionId }; },
        async start(input) {
          starts++;
          assert.equal(input.idempotencyKey, identity.attemptId);
          assert.equal(receipts.has(identity.attemptId), false, 'an assignment must never start twice');
          receipts.set(identity.attemptId, { identity, nativeRunId, requestSha256: createHash('sha256')
            .update(JSON.stringify([input.nativeSessionId, input.text, input.idempotencyKey])).digest('hex') });
          if (loseStartReceipt) throw new Error('start response lost after the native identity was recorded');
          return { nativeRunId, replayed: false };
        },
        async inspect(id, nativeSessionId) {
          assert.equal(id, nativeRunId);
          return allowTerminal ? { nativeRunId: id, nativeSessionId, status: 'completed', output: 'persisted worker reply' }
            : { nativeRunId: id, nativeSessionId, status: 'running' };
        },
        async readReply() { return 'persisted worker reply'; },
      },
    };
  };
  open.lookupStart = async (identity, requestSha256, signal) => {
    signal.throwIfAborted();
    const receipt = receipts.get(identity.attemptId);
    assert.ok(receipt);
    assert.deepEqual(identity, receipt.identity);
    assert.equal(requestSha256, receipt.requestSha256);
    lookups++;
    return { nativeRunId: exposeStartReceipt ? receipt.nativeRunId : null };
  };
  const state = async (runId: string) => (await readRunSnapshot(control, scope, runId) as { run: { state: string } }).run.state;
  try {
    const version = await sql<{ version: number }>`SELECT current_setting('server_version_num')::int AS version`.execute(admin);
    assert.ok(version.rows[0]!.version >= 170000 && version.rows[0]!.version < 180000);
    for (const role of roleUrls) {
      await sql`CREATE ROLE ${sql.id(role.username)} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${sql.lit(role.password)}`.execute(admin);
    }
    await sql`GRANT CREATE ON DATABASE harniqo_workbench_worker_test TO harniqo_migrator`.execute(admin);
    const migrationPool = new Pool({ connectionString: ownerUrl.href, max: 1 });
    const migrator = await migrationPool.connect();
    try {
      await migrator.query('BEGIN');
      await applySchema(migrator, () => {});
      await migrator.query('COMMIT');
    } finally {
      migrator.release(true);
      await migrationPool.end();
    }
    await owner.transaction().execute(async tx => {
      await sql`INSERT INTO harniqo.project_memberships VALUES
        (${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, true, true)`.execute(tx);
      await sql`INSERT INTO harniqo.run_targets VALUES
        (${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${session}, ${workspace}, ${randomUUID()},
          'Hermes', ${request.deployment_revision_id}, ${request.configuration_revision_id}, ${request.input_snapshot_id},
          ${request.budget_policy_id}, ${target}, true, false)`.execute(tx);
      await sql`INSERT INTO harniqo.workbench_organization_budgets VALUES (${scope.organizationId}, 10, 1, 0)`.execute(tx);
      await sql`INSERT INTO harniqo.workbench_project_budgets VALUES
        (${scope.organizationId}, ${scope.projectId}, ${request.budget_policy_id}, 10, 1, 0)`.execute(tx);
      await sql`INSERT INTO harniqo.hermes_execution_bindings VALUES
        (${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${target}, ${request.deployment_revision_id},
          ${workspace}, ${randomUUID()}, ${releaseId}, ${randomUUID()}, 1, true, statement_timestamp() + interval '3 minutes')`.execute(tx);
    });
    await registerFixture(ownerUrl, {
      harness_release_id: releaseId, adapter_release_id: randomUUID(), image_digest: 'sha256:' + 'b'.repeat(64),
    }, 'dedicated', [scope.organizationId, scope.projectId, session, request.deployment_revision_id]);
    producer = await startWorkbenchProducer(controlUrl.href);
    consumer = new PgBoss({ connectionString: workerUrl.href, schema: WORKBENCH_QUEUE_SCHEMA, migrate: false,
      createSchema: false, supervise: false, schedule: false, registerInstance: false });
    consumer.on('error', () => assert.fail('queue connection error'));
    await consumer.start();
    const options = { db: worker, queue: consumer, scopes: [scope], open, concurrency: 2, pollIntervalMs: 100,
      onIssue: (issue: WorkerIssue) => issues.push(issue) };
    await assert.rejects(startHermesWorker({ ...options, db: owner }), { code: 'worker_unavailable' });
    const reserve = createWorkbenchQueue(producer);
    const first = await acceptRun(control, scope, session, randomUUID(), request, reserve);
    loop = await startHermesWorker(options);
    await eventually(async () => await state(first.run_id) === 'running');
    await loop.stop();
    assert.equal(starts, 1);
    const queueEntry = await sql<{ state: string }>`SELECT state FROM harniqo_queue.job WHERE id = ${first.run_id}`.execute(owner);
    assert.equal(queueEntry.rows[0]?.state, 'completed');
    allowTerminal = true;
    loop = await startHermesWorker(options);
    await eventually(async () => await state(first.run_id) === 'succeeded');
    await loop.stop();
    assert.equal(starts, 1, 'restart must query the persisted native Run rather than submit a second one');

    allowTerminal = false;
    const second = await acceptRun(control, scope, session, randomUUID(), request, reserve);
    const [orphaned] = await consumer.fetch<HermesJob>(WORKBENCH_RUN_QUEUE);
    assert.equal(orphaned?.id, second.run_id);
    assert.equal(orphaned.retryCount, 0);
    loop = await startHermesWorker(options);
    await eventually(async () => await state(second.run_id) === 'running');
    await loop.stop();
    assert.equal(starts, 2, 'recover the accepted Run despite an active queue claim from another process');

    // AC-28. The original activation was lost, but recovery has already
    // started its writer. An old ACK must not settle the replacement claim.
    // The Worker may claim and ACK, but only the fixture maintainer may
    // requeue failed claims through the parent table.
    const requeue = (claim: { id: string; retryCount: number }) => owner.transaction().execute(tx =>
      options.queue.fail(WORKBENCH_RUN_QUEUE, claim, {}, { db: fromKysely(tx) }));
    assert.equal((await requeue(orphaned)).affected, 1);
    const [replacement] = await consumer.fetch<HermesJob>(WORKBENCH_RUN_QUEUE, { ignoreStartAfter: true });
    assert.equal(replacement?.id, second.run_id);
    assert.equal(replacement.retryCount, 1);
    assert.deepEqual(replacement.data, orphaned.data);
    assert.equal((await consumer.complete(WORKBENCH_RUN_QUEUE, orphaned)).affected, 0);
    assert.equal((await requeue(replacement)).affected, 1);
    // Advance only this fixture's retry deadline. The real Worker fetches
    // and acknowledges the next delivery through the production queue API.
    const due = await sql`UPDATE harniqo_queue.job SET start_after = now() - interval '1 second'
      WHERE id = ${second.run_id} AND state = 'retry' AND retry_count = 1 RETURNING id`.execute(owner);
    assert.equal(due.rows.length, 1);
    allowTerminal = true;
    loop = await startHermesWorker(options);
    await eventually(async () => await state(second.run_id) === 'succeeded');
    await loop.stop();
    const delivered = await sql`SELECT state, retry_count FROM harniqo_queue.job WHERE id = ${second.run_id}`.execute(owner);
    assert.deepEqual(delivered.rows, [{ state: 'completed', retry_count: 2 }]);
    const attempts = await sql<{ attempt_id: string }>`SELECT attempt_id FROM harniqo.hermes_attempts
      WHERE run_id = ${second.run_id}`.execute(owner);
    assert.equal(attempts.rows.length, 1);
    assert.equal(receipts.get(attempts.rows[0]!.attempt_id)?.identity.runId, second.run_id);
    assert.equal(starts, 2, 'redelivery must reconcile the original writer without another start');

    const third = await acceptRun(control, scope, session, randomUUID(), request, reserve);
    const wrongScope = { ...scope, projectId: randomUUID() };
    loop = await startHermesWorker({ ...options, scopes: [wrongScope] });
    await eventually(async () => issues.some(issue => issue.code === 'scope_not_served' && issue.runId === third.run_id));
    await loop.stop();
    assert.equal(starts, 2, 'an unserved project must never reach the native authority');
    assert.equal(await state(third.run_id), 'accepted');
    loop = await startHermesWorker(options);
    await eventually(async () => await state(third.run_id) === 'succeeded');
    await Promise.all([loop.stop(), loop.stop()]);
    assert.equal(starts, 3);

    allowTerminal = false;
    const fourth = await acceptRun(control, scope, session, randomUUID(), request, reserve);
    loop = await startHermesWorker(options);
    await eventually(async () => await state(fourth.run_id) === 'running');
    await loop.stop();
    const running = await readRunSnapshot(control, scope, fourth.run_id) as { run: { revision: number } };
    await requestRunStop(control, scope, fourth.run_id, randomUUID(), {
      reason: 'user_requested', expected_run_revision: running.run.revision,
    });
    assert.equal(await state(fourth.run_id), 'stopping');
    loop = await startHermesWorker(options);
    await eventually(async () => await state(fourth.run_id) === 'cancelled');
    await loop.stop();
    assert.equal(starts, 4, 'a persisted stop survives worker restart without restarting native execution');
    assert.equal(stops, 1);

    for (const terminal of ['succeeded', 'cancelled'] as const) {
      allowTerminal = false;
      loseStartReceipt = true;
      exposeStartReceipt = false;
      const startsBefore: number = starts;
      const lost = await acceptRun(control, scope, session, randomUUID(), request, reserve);
      loop = await startHermesWorker(options);
      await eventually(async () => await state(lost.run_id) === 'reconciling');
      await loop.stop();
      const opensBeforeRecovery = opens;
      const lookupsBeforeRecovery = lookups;
      const activation = await sql<{ state: string }>`SELECT state FROM harniqo_queue.job
        WHERE id = ${lost.run_id}`.execute(owner);
      assert.equal(activation.rows[0]?.state, 'completed');

      // The new worker has only the durable Assignment; its queue ACK and lost
      // receipt cannot authorize another start or release the workspace claim.
      loop = await startHermesWorker(options);
      await eventually(async () => lookups >= lookupsBeforeRecovery + 2);
      await loop.stop();
      assert.equal(await state(lost.run_id), 'reconciling');
      assert.equal(starts, startsBefore + 1);
      assert.equal(opens, opensBeforeRecovery, 'an unresolved receipt must use only read-only lookup');
      const unknown = await sql<{ authorized: boolean; native_run_id: string | null; released: boolean }>`
        SELECT start_authorized_at IS NOT NULL AS authorized, native_run_id,
          released_at IS NOT NULL AS released FROM harniqo.hermes_attempts WHERE run_id = ${lost.run_id}`.execute(owner);
      assert.deepEqual(unknown.rows, [{ authorized: true, native_run_id: null, released: false }]);

      if (terminal === 'cancelled') {
        const snapshot = await readRunSnapshot(control, scope, lost.run_id) as { run: { revision: number } };
        await requestRunStop(control, scope, lost.run_id, randomUUID(), {
          reason: 'user_requested', expected_run_revision: snapshot.run.revision,
        });
      }
      exposeStartReceipt = true;
      allowTerminal = terminal === 'succeeded';
      loop = await startHermesWorker(options);
      await eventually(async () => await state(lost.run_id) === terminal);
      await loop.stop();
      assert.equal(starts, startsBefore + 1, 'recover the existing writer after restart without a second start');
      const recovered = await sql<{ native_run_id: string; released: boolean }>`SELECT native_run_id,
        released_at IS NOT NULL AS released FROM harniqo.hermes_attempts WHERE run_id = ${lost.run_id}`.execute(owner);
      assert.deepEqual(recovered.rows, [{ native_run_id: 'run_' + lost.run_id.replaceAll('-', ''), released: true }]);
    }
    assert.equal(stops, 2, 'a recovered lost receipt permits stopping only its original writer');
    // Multiple recovery scans can see this Run while its original open is
    // still pending. Shutdown must drain that single call before closing DBs.
    const stalled = await acceptRun(control, scope, session, randomUUID(), request, reserve);
    let pendingOpens = 0, drained = false;
    loop = await startHermesWorker({ ...options, open: async (_identity, signal) => {
      pendingOpens++;
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      await sleep(60);
      drained = true;
      return null;
    } });
    await eventually(async () => pendingOpens > 0);
    await sleep(350);
    await Promise.all([loop.stop(), loop.stop()]);
    assert.equal(drained, true);
    assert.equal(pendingOpens, 1);
    loseStartReceipt = false;
    allowTerminal = true;
    const beforeRestart = starts;
    loop = await startHermesWorker(options);
    await eventually(async () => await state(stalled.run_id) === 'succeeded');
    await loop.stop();
    assert.equal(starts, beforeRestart + 1);
    assert.deepEqual(issues.filter(issue => issue.code !== 'scope_not_served'), []);
  } finally {
    await loop?.stop();
    await consumer?.stop();
    await producer?.stop();
    await Promise.all([admin.destroy(), owner.destroy(), control.destroy(), worker.destroy()]);
  }
});
