import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { registerFixture } from '../workbench-store/runtime-catalog.integration.ts';
import { applySchema } from '../release-schema.ts';
import { test } from 'node:test';
import { contractValidator } from '@harniqo/contracts/validation';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { createWorkbenchQueue, startWorkbenchProducer, WORKBENCH_QUEUE_SCHEMA, WORKBENCH_RUN_QUEUE } from '../workbench-queue/index.ts';
import { acceptRun, inScope, readRunEvents, readRunSnapshot, requestRunStop } from '../workbench-store/index.ts';
import { assignHermesJob, executeHermesAssignment, listHermesAssignments } from './index.ts';
import type { HermesJob, OpenAuthorizedExecution } from './index.ts';
import { HermesConnectorError } from '../workbench-connector/protocol.ts';
import { verifyConfiguredExecution } from './configured.integration.ts';
import { pruneRunEvents } from '../workbench-retention.ts';

function database(url: URL) {
  return new Kysely<unknown>({ dialect: new PostgresDialect({
    pool: new Pool({ connectionString: url.href, max: 4, connectionTimeoutMillis: 3000, statement_timeout: 8000 }),
  }) });
}

test('assigned workbench Runs make at most one start and commit a confirmed Hermes reply', { timeout: 25_000 }, async () => {
  const adminUrl = new URL(process.env.HARNIQO_TEST_POSTGRES_URL!);
  assert.equal(adminUrl.protocol, 'postgresql:');
  assert.equal(adminUrl.hostname, '127.0.0.1');
  assert.equal(adminUrl.pathname, '/harniqo_workbench_execution_test');
  assert.equal(adminUrl.search, '');
  const connection = (username: string) => {
    const url = new URL(adminUrl.href);
    url.username = username;
    url.password = randomBytes(32).toString('hex');
    return url;
  };
  const ownerUrl = connection('harniqo_migrator');
  const controlUrl = connection('harniqo_control');
  const workerUrl = connection('harniqo_worker');
  const provisionerUrl = connection('harniqo_provisioner');
  const admin = database(adminUrl);
  const owner = database(ownerUrl);
  const control = database(controlUrl);
  const worker = database(workerUrl);
  let producer: PgBoss | undefined;
  let consumer: PgBoss | undefined;
  const scope = { organizationId: randomUUID(), projectId: randomUUID(), principalId: randomUUID() };
  const session = randomUUID();
  const secondarySession = randomUUID();
  const workspace = randomUUID();
  const target = randomUUID();
  const deploymentId = randomUUID();
  const runtime = randomUUID();
  const releaseId = randomUUID();
  const request = {
    deployment_revision_id: randomUUID(), configuration_revision_id: randomUUID(), input_snapshot_id: randomUUID(),
    budget_policy_id: randomUUID(), prompt: 'Hermes test', required_capabilities: [],
  };
  try {
    const version = await sql<{ number: number }>`SELECT current_setting('server_version_num')::int AS number`.execute(admin);
    assert.ok(version.rows[0]!.number >= 170000 && version.rows[0]!.number < 180000);
    for (const url of [ownerUrl, controlUrl, workerUrl, provisionerUrl, ...['harniqo_runner_api',
      'harniqo_runner_operator', 'harniqo_model_gateway'].map(connection)]) {
      await sql`CREATE ROLE ${sql.id(url.username)} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${sql.lit(url.password)}`.execute(admin);
    }
    await sql`GRANT CREATE ON DATABASE harniqo_workbench_execution_test TO harniqo_migrator`.execute(admin);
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
      for (const id of [session, secondarySession]) {
        await sql`INSERT INTO harniqo.run_targets VALUES (
          ${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${id}, ${workspace}, ${id === session ? deploymentId : randomUUID()},
          'Hermes', ${request.deployment_revision_id}, ${request.configuration_revision_id}, ${request.input_snapshot_id},
          ${request.budget_policy_id}, ${target}, true, false)`.execute(tx);
      }
      await sql`INSERT INTO harniqo.workbench_organization_budgets VALUES (${scope.organizationId}, 10, 3, 0)`.execute(tx);
      await sql`INSERT INTO harniqo.workbench_project_budgets VALUES
        (${scope.organizationId}, ${scope.projectId}, ${request.budget_policy_id}, 10, 3, 0)`.execute(tx);
      await sql`INSERT INTO harniqo.hermes_execution_bindings VALUES
        (${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${target}, ${request.deployment_revision_id},
          ${workspace}, ${runtime}, ${releaseId}, ${randomUUID()}, 1, true, statement_timestamp() + interval '3 minutes')`.execute(tx);
    });
    const release = await registerFixture(ownerUrl, {
      harness_release_id: releaseId, adapter_release_id: randomUUID(), image_digest: 'sha256:' + 'b'.repeat(64),
    }, 'dedicated', [scope.organizationId, scope.projectId, session, request.deployment_revision_id]);
    const { manageRuntime } = await import(new URL('../../../deploy/workbench/runtime-catalog.mjs', import.meta.url).href);
    const catalog = new Pool({ connectionString: ownerUrl.href });
    try {
      await manageRuntime(catalog, ['link-legacy', scope.organizationId, scope.projectId, secondarySession,
        request.deployment_revision_id, release.id]);
    } finally { await catalog.end(); }
    producer = await startWorkbenchProducer(controlUrl.href);
    consumer = new PgBoss({ connectionString: workerUrl.href, schema: WORKBENCH_QUEUE_SCHEMA, migrate: false,
      createSchema: false, schedule: false, supervise: false, registerInstance: false });
    await consumer.start();
    const reserve = createWorkbenchQueue(producer);
    const submit = async (sessionId: string): Promise<HermesJob> => {
      const receipt = await acceptRun(control, scope, sessionId, randomUUID(), request, reserve);
      const [job] = await consumer!.fetch<HermesJob>(WORKBENCH_RUN_QUEUE);
      assert.equal(job?.id, receipt.run_id);
      assert.deepEqual(job.data, { ...scope, runId: receipt.run_id, commandId: receipt.command_id });
      return job.data;
    };
    const admission = async (mode: 'accepting' | 'draining') => {
      const updated = await sql`UPDATE harniqo.deployment_admissions SET mode = ${mode}, revision = revision + 1
        WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId} AND deployment_id = ${deploymentId}
        RETURNING deployment_id`.execute(owner);
      assert.equal(updated.rows.length, 1);
    };
    const job = await submit(session);
    await admission('draining'); // A previously accepted instruction keeps its immutable target through dispatch.
    assert.deepEqual(await Promise.all([assignHermesJob(worker, job), assignHermesJob(worker, job)]), ['assigned', 'assigned']);
    await consumer.complete(WORKBENCH_RUN_QUEUE, job.runId);
    assert.deepEqual(await listHermesAssignments(worker, scope), [job]);
    await assert.rejects(assignHermesJob(worker, { ...job, projectId: randomUUID() }), { code: 'assignment_unavailable' });
    const another = await submit(secondarySession);
    await assert.rejects(assignHermesJob(worker, another), { code: 'workspace_busy' });

    let startCalls = 0;
    let attachCalls = 0;
    let loseReceipt = false;
    let allowTerminal = false;
    let nativeStatus: 'running' | 'completed' = 'completed';
    let allowStop = false;
    let stopCalls = 0;
    let cancelDuringStart: HermesJob | undefined;
    const stop = async (job: HermesJob) => {
      const snapshot = await readRunSnapshot(control, scope, job.runId) as { run: { revision: number } };
      return requestRunStop(control, scope, job.runId, randomUUID(), {
        reason: 'user_requested', expected_run_revision: snapshot.run.revision,
      });
    };
    const nativeRunId = 'run_' + 'a'.repeat(32);
    const nativeOutput = 'Hermes result from persisted history';
    const open: OpenAuthorizedExecution = async identity => ({
      identity,
      hermes: {
        async attach(nativeSessionId) {
          attachCalls++;
          return { nativeSessionId };
        },
        async start(input) {
          assert.equal(input.idempotencyKey, identity.attemptId);
          assert.equal(input.nativeSessionId, identity.nativeSessionId);
          assert.equal(input.text, request.prompt);
          startCalls++;
          if (loseReceipt) throw new Error('start response was lost');
          if (cancelDuringStart) await stop(cancelDuringStart);
          return { nativeRunId, replayed: false };
        },
        async inspect(id, nativeSessionId) {
          assert.equal(id, nativeRunId);
          assert.equal(nativeSessionId, identity.nativeSessionId);
          return nativeStatus === 'completed' ? { nativeRunId, nativeSessionId, status: 'completed', output: nativeOutput, tokens: { input: 11, output: 7, total: 18 } }
            : { nativeRunId, nativeSessionId, status: 'running' };
        },
        async readReply() { return nativeOutput; },
      },
      async assertLive() {
        assert.equal(identity.configurationRevisionId, request.configuration_revision_id);
        assert.equal(identity.inputSnapshotId, request.input_snapshot_id);
        assert.equal(identity.budgetPolicyId, request.budget_policy_id);
        return true;
      },
      async hasNativeSession() { return true; },
      async confirmTerminal(id) {
        return allowTerminal ? { nativeRunId: id, writerExited: true, servedModel: 'fixture-model' } : null;
      },
      async requestStop(id) {
        stopCalls++;
        return allowStop ? { nativeRunId: id, writerExited: true } : null;
      },
    });
    assert.equal(await executeHermesAssignment(worker, job, async (...args) => {
      const session = await open(...args);
      return session && { ...session, identity: { ...session.identity, workspaceId: randomUUID() } };
    }), 'pending');
    assert.equal(startCalls, 0);
    // Cold startup can outlast the readiness heartbeat after provisioning has
    // begun. Before start authorization this remains a wait, with no native call.
    await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until = NULL`.execute(owner);
    assert.equal(await executeHermesAssignment(worker, job, async () => {
      assert.fail('an unavailable binding must not open or start native execution');
    }), 'pending');
    assert.equal((await readRunSnapshot(control, scope, job.runId) as { run: { state: string } }).run.state, 'provisioning');
    const notStarted = await sql<{ authorized: boolean }>`SELECT start_authorized_at IS NOT NULL AS authorized
      FROM harniqo.hermes_attempts WHERE run_id = ${job.runId}`.execute(owner);
    assert.equal(notStarted.rows[0]?.authorized, false);
    await sql`UPDATE harniqo.hermes_execution_bindings
      SET ready_until = statement_timestamp() + interval '3 minutes'`.execute(owner);
    await Promise.all([executeHermesAssignment(worker, job, open), executeHermesAssignment(worker, job, open)]);
    assert.equal(startCalls, 1);
    assert.equal(attachCalls, 1);
    assert.equal((await readRunSnapshot(control, scope, job.runId) as { run: { state: string } }).run.state, 'running');
    // Two pollers may read the same native page before either has committed.
    nativeStatus = 'running';
    const cursors: (number | null)[] = [];
    const follow: OpenAuthorizedExecution = async (...args) => {
      const execution = await open(...args);
      assert.ok(execution);
      return { ...execution, readNativeEvents: async (id, after) => {
        assert.equal(id, nativeRunId);
        cursors.push(after);
        if (after === null) return { state: 'more', events: [
          { seq: 0 }, { seq: 1, text: 'Inspecting the workspace.' },
          { seq: 2, tool: { id: 'call_a1', outcome: 'succeeded', elapsedMs: 8 } },
        ] };
        assert.equal(after, 2);
        return { state: 'truncated', events: [] };
      } };
    };
    await Promise.all([executeHermesAssignment(worker, job, follow), executeHermesAssignment(worker, job, follow)]);
    await executeHermesAssignment(worker, job, follow);
    assert.ok(cursors.includes(null) && cursors.includes(2));
    const progress = await sql<{ native_event_cursor: string; native_source_seq: number; native_event_state: string }>`
      SELECT native_event_cursor, native_source_seq, native_event_state FROM harniqo.hermes_attempts
      WHERE run_id = ${job.runId}`.execute(owner);
    assert.deepEqual(progress.rows[0], { native_event_cursor: '2', native_source_seq: 2, native_event_state: 'truncated' });
    nativeStatus = 'completed';
    await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until = NULL`.execute(owner);
    assert.equal(await executeHermesAssignment(worker, job, open), 'reconciling');
    assert.equal(startCalls, 1);
    assert.equal(await executeHermesAssignment(worker, job, open), 'reconciling');
    assert.equal((await readRunSnapshot(control, scope, job.runId) as { run: { state: string } }).run.state, 'reconciling');
    // Once this exact writer is confirmed stopped, an unavailable deployment
    // must not block recovery of its durable result or require another start.
    await sql`UPDATE harniqo.hermes_execution_bindings SET enabled = false`.execute(owner);
    allowTerminal = true;
    await sql`UPDATE harniqo.hermes_execution_bindings SET instance_generation = 2`.execute(owner);
    assert.equal(await executeHermesAssignment(worker, job, async () => {
      assert.fail('a different runtime generation must not observe or finalize the old writer');
    }), 'reconciling');
    await sql`UPDATE harniqo.hermes_execution_bindings SET instance_generation = 1`.execute(owner);
    assert.equal(await executeHermesAssignment(worker, job, open), 'terminal');
    assert.equal(await executeHermesAssignment(worker, job, open), 'terminal');
    assert.equal(startCalls, 1);
    assert.equal(attachCalls, 1);
    await sql`UPDATE harniqo.hermes_execution_bindings SET enabled = true,
      ready_until = statement_timestamp() + interval '3 minutes'`.execute(owner);
    const snapshot = await readRunSnapshot(control, scope, job.runId) as {
      last_seq: number; run: { state: string; native_session: { native_id: string } };
    };
    const usage = await sql`SELECT precision, source, input_tokens, output_tokens, total_tokens
      FROM harniqo.attempt_model_usage WHERE run_id = ${job.runId}`.execute(owner);
    assert.deepEqual(usage.rows, [{ precision: 'actual', source: 'hermes_admission_usage',
      input_tokens: '11', output_tokens: '7', total_tokens: '18' }]);
    await admission('accepting');
    assert.equal(snapshot.run.state, 'succeeded');
    assert.equal(snapshot.run.native_session.native_id, 'harniqo_' + session);
    const history = await readRunEvents(control, scope, job.runId) as {
      events: { seq: number; source?: { type: string; source_seq: number; payload: { text?: string } }; platform?: { payload: { state: string } } }[];
    };
    for (const [definition, data] of [['RunSnapshot', snapshot], ['EventPage', history]] as const) {
      const validates = contractValidator(definition);
      assert.ok(validates(data), JSON.stringify(validates.errors));
    }
    assert.deepEqual(history.events.map(e => e.source?.type ?? e.platform?.payload.state),
      ['accepted', 'queued', 'provisioning', 'running', 'text.preview_delta', 'tool.completed', 'reconciling',
        'text.delta', 'attempt.result_observed', 'succeeded']);
    assert.equal(history.events[4]!.source?.payload.text, 'Inspecting the workspace.');
    assert.equal(history.events[7]!.source?.payload.text, nativeOutput);
    assert.deepEqual(history.events.flatMap(event => event.source ? [event.source.source_seq] : []), [1, 2, 3, 4]);
    assert.equal(history.events.at(-1)?.seq, snapshot.last_seq);
    const settled = await sql<{ finalized: boolean; model: string }>`SELECT r.finalized_at IS NOT NULL AS finalized,
      a.served_model AS model FROM harniqo.workbench_budget_reservations r JOIN harniqo.hermes_attempts a USING (run_id)
      WHERE r.run_id = ${job.runId}`.execute(owner);
    assert.deepEqual(settled.rows[0], { finalized: true, model: 'fixture-model' });

    const revoked = await submit(session);
    assert.equal(await assignHermesJob(worker, revoked), 'assigned');
    await sql`UPDATE harniqo.project_memberships SET can_submit = false WHERE principal_id = ${scope.principalId}`.execute(owner);
    assert.equal(await executeHermesAssignment(worker, revoked, async () => {
      assert.fail('a revoked principal must not open an execution');
    }), 'terminal');
    assert.equal((await readRunSnapshot(control, scope, revoked.runId) as { run: { state: string } }).run.state, 'failed');
    await sql`UPDATE harniqo.project_memberships SET can_submit = true WHERE principal_id = ${scope.principalId}`.execute(owner);

    const unassigned = await submit(session);
    // Pause dispatch at the Run lock. The worker's SELECT starts before the
    // stop command exists, but must act on the command committed ahead of it.
    let dispatch: ReturnType<typeof assignHermesJob> | undefined;
    await inScope(control, scope, async tx => {
      const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid FROM harniqo.runs
        WHERE id = ${unassigned.runId} FOR UPDATE`.execute(tx);
      const blocker = rows[0]!.pid;
      dispatch = assignHermesJob(worker, unassigned);
      dispatch.catch(() => {}); // The result is checked after the lock is released.
      const deadline = Date.now() + 3000;
      while (true) {
        const blocked = await sql`SELECT 1 FROM pg_stat_activity WHERE usename = 'harniqo_worker'
          AND ${blocker} = ANY(pg_blocking_pids(pid))`.execute(admin);
        if (blocked.rows.length) break;
        assert.ok(Date.now() < deadline, 'dispatch did not wait for the Run lock');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const stopReceipt = await requestRunStop(tx, scope, unassigned.runId, randomUUID(),
        { reason: 'user_requested', expected_run_revision: 1 });
      assert.equal(stopReceipt.state, 'stopping');
      assert.deepEqual(await readRunEvents(control, scope, unassigned.runId, 1, 1),
        { run_id: unassigned.runId, events: [], next_after: 1, has_more: false });
    });
    assert.equal(await dispatch, 'terminal');
    const stoppingPage = await readRunEvents(control, scope, unassigned.runId, 1, 1) as { next_after: number };
    assert.partialDeepStrictEqual(stoppingPage, { next_after: 2, has_more: true,
      events: [{ seq: 2, platform: { payload: { state: 'stopping' } } }] });
    assert.partialDeepStrictEqual(await readRunEvents(control, scope, unassigned.runId, stoppingPage.next_after, 1),
      { next_after: 3, has_more: false, events: [{ seq: 3, platform: { payload: { state: 'cancelled' } } }] });
    assert.equal((await readRunSnapshot(control, scope, unassigned.runId) as { run: { state: string } }).run.state, 'cancelled');

    const queued = await submit(session);
    // AC-29: allocate the stop transaction's ID first, then commit its
    // event last. A reconnect must use the per-Run sequence, not writer IDs.
    const cursor = await inScope(control, scope, async tx => {
      const { rows: [first] } = await sql<{ xid: string }>`SELECT pg_current_xact_id()::text AS xid`.execute(tx);
      assert.equal(await assignHermesJob(worker, queued), 'assigned');
      const receipt = await requestRunStop(tx, scope, queued.runId, randomUUID(),
        { reason: 'user_requested', expected_run_revision: 2 });
      assert.equal(receipt.state, 'stopping');
      const { rows: writers } = await sql<{ xid: string }>`SELECT xmin::text AS xid FROM harniqo.run_events
        WHERE run_id = ${queued.runId} AND seq IN (2, 3) ORDER BY seq`.execute(tx);
      assert.equal(writers[1]!.xid, first!.xid);
      assert.ok(BigInt(writers[0]!.xid) > BigInt(writers[1]!.xid));
      const visible = await readRunEvents(control, scope, queued.runId, 1, 2) as { next_after: number };
      assert.partialDeepStrictEqual(visible, { next_after: 2, has_more: false,
        events: [{ seq: 2, platform: { payload: { state: 'queued' } } }] });
      return visible.next_after;
    });
    assert.partialDeepStrictEqual(await readRunEvents(control, scope, queued.runId, cursor, 2),
      { next_after: 3, has_more: false, events: [{ seq: 3, platform: { payload: { state: 'stopping' } } }] });
    console.log(JSON.stringify({ scope: 'AC-29', waitedForStop: true, reversedWriterIds: true,
      resumedAfter: cursor, next: 3 }));
    await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until = NULL`.execute(owner);
    assert.equal(await executeHermesAssignment(worker, queued, async () => {
      assert.fail('cancelling before start authorization must close dispatch without native execution');
    }), 'terminal');
    assert.equal((await readRunSnapshot(control, scope, queued.runId) as { run: { state: string } }).run.state, 'cancelled');
    await sql`UPDATE harniqo.hermes_execution_bindings
      SET ready_until = statement_timestamp() + interval '3 minutes'`.execute(owner);

    const stopping = await submit(session);
    await assignHermesJob(worker, stopping);
    nativeStatus = 'running';
    await executeHermesAssignment(worker, stopping, open);
    const beforeUnsupported = startCalls;
    assert.equal(await executeHermesAssignment(worker, stopping, async (...args) => {
      const execution = await open(...args);
      assert.ok(execution);
      return { ...execution, hermes: { ...execution.hermes, async inspect() {
        throw new HermesConnectorError('unsupported_operation');
      } } };
    }), 'reconciling');
    const uncertain = await readRunEvents(control, scope, stopping.runId) as {
      events: { platform?: { payload: { state: string; reason?: string } } }[];
    };
    assert.ok(contractValidator('EventPage')(uncertain));
    assert.equal(uncertain.events.at(-1)?.platform?.payload.reason, 'native_operation_unsupported');
    assert.equal(startCalls, beforeUnsupported);
    await stop(stopping);
    assert.equal(await executeHermesAssignment(worker, stopping, open), 'reconciling');
    await assert.rejects(acceptRun(control, scope, session, randomUUID(), request, reserve), { code: 'QUOTA_EXCEEDED' });
    allowStop = true;
    // A stale health heartbeat cannot prevent stopping the still-owned writer.
    await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until = NULL`.execute(owner);
    assert.equal(await executeHermesAssignment(worker, stopping, open), 'terminal');
    assert.equal(await executeHermesAssignment(worker, stopping, open), 'terminal');
    assert.equal(stopCalls, 2);
    const cancelled = await readRunSnapshot(control, scope, stopping.runId) as { run: { state: string } };
    assert.equal(cancelled.run.state, 'cancelled');
    const cancellationEvents = await readRunEvents(control, scope, stopping.runId);
    assert.ok(contractValidator('EventPage')(cancellationEvents));
    await sql`UPDATE harniqo.hermes_execution_bindings
      SET ready_until = statement_timestamp() + interval '3 minutes'`.execute(owner);

    const finishes = await submit(session);
    await assignHermesJob(worker, finishes);
    await executeHermesAssignment(worker, finishes, open);
    await stop(finishes);
    nativeStatus = 'completed';
    assert.equal(await executeHermesAssignment(worker, finishes, open), 'terminal');
    assert.equal((await readRunSnapshot(control, scope, finishes.runId) as { run: { state: string } }).run.state, 'succeeded');
    assert.equal((await stop(finishes)).state, 'succeeded');
    assert.equal(stopCalls, 2, 'a confirmed natural result must win over a late cancel');

    const concurrent = await submit(session);
    await assignHermesJob(worker, concurrent);
    await admission('draining'); // Stop is still allowed while the accepted writer is starting.
    nativeStatus = 'running';
    cancelDuringStart = concurrent;
    await executeHermesAssignment(worker, concurrent, open);
    cancelDuringStart = undefined;
    assert.equal((await readRunSnapshot(control, scope, concurrent.runId) as { run: { state: string } }).run.state, 'stopping');
    assert.equal(await executeHermesAssignment(worker, concurrent, open), 'terminal');
    assert.equal((await readRunSnapshot(control, scope, concurrent.runId) as { run: { state: string } }).run.state, 'cancelled');
    assert.equal(stopCalls, 3, 'a late start receipt remains recoverable without overwriting stopping');
    await admission('accepting');

    const next = await submit(session);
    assert.equal(await assignHermesJob(worker, next), 'assigned');
    loseReceipt = true;
    const startsBeforeLostReceipt = startCalls;
    assert.equal(await executeHermesAssignment(worker, next, open), 'reconciling');
    assert.equal(await executeHermesAssignment(worker, next, open), 'reconciling');
    assert.equal(startCalls, startsBeforeLostReceipt + 1);
    assert.deepEqual(await listHermesAssignments(worker, scope), [next]);
    await stop(next);
    assert.equal(await executeHermesAssignment(worker, next, open), 'reconciling');
    assert.equal(startCalls, startsBeforeLostReceipt + 1, 'cancel never replays an uncertain start');
    assert.equal(stopCalls, 3, 'unknown native identity must not stop an unrelated writer');
    await assert.rejects(assignHermesJob(worker, another), { code: 'workspace_busy' });

    let lookups = 0;
    let recoveredNativeId: string | null = null;
    const recovery = Object.assign(async () => {
      assert.fail('read-only start recovery must not open or grant a new execution');
    }, {
      async lookupStart(identity: Parameters<OpenAuthorizedExecution>[0], requestSha256: string) {
        assert.equal(identity.runId, next.runId);
        assert.match(requestSha256, /^[0-9a-f]{64}$/u);
        lookups++;
        return { nativeRunId: recoveredNativeId };
      },
    });
    assert.equal(await executeHermesAssignment(worker, next, recovery), 'reconciling');
    assert.equal(lookups, 1);
    recoveredNativeId = 'invalid-native-id';
    assert.equal(await executeHermesAssignment(worker, next, recovery), 'reconciling');
    // A stopped or unhealthy runtime can still provide its persisted receipt.
    recoveredNativeId = nativeRunId;
    await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until = NULL`.execute(owner);
    assert.equal(await executeHermesAssignment(worker, next, recovery), 'pending');
    assert.equal(startCalls, startsBeforeLostReceipt + 1);
    assert.equal(await executeHermesAssignment(worker, next, open), 'terminal');
    assert.equal((await readRunSnapshot(control, scope, next.runId) as { run: { state: string } }).run.state, 'cancelled');
    assert.equal(stopCalls, 4, 'the recovered identity resumes cancellation of the same writer');

    // Terminal output survives both partial and complete event replay expiry.
    const beforePrune = await readRunSnapshot(control, scope, job.runId, true, true) as {
      last_seq: number; output: { text: string; through_seq: number };
    };
    assert.deepEqual(beforePrune.output, { text: nativeOutput, through_seq: beforePrune.last_seq });
    await sql`UPDATE harniqo.runs SET ended_at = statement_timestamp() - interval '31 days'
      WHERE id = ${job.runId}`.execute(owner);
    assert.equal((await pruneRunEvents(owner, scope, { maxEvents: 2 })).prunedEvents, 0,
      'without an explicit project retention policy managed histories remain intact');
    await sql`INSERT INTO harniqo.retention_history
      (organization_id, project_id, actor_id, context_project, request_key, revision, command, impact)
      VALUES (${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${scope.projectId},
        ${randomUUID()}, 1, '{"hold":false,"days":{"inputs":null,"history":null,"traces":30,"artifacts":null,"reports":null,"audit":null}}', '{}')`.execute(owner);
    assert.equal((await pruneRunEvents(owner, scope, { maxEvents: 2 })).prunedEvents, 0,
      'a queued command in the same workspace protects the trace');
    assert.equal((await readRunSnapshot(control, scope, another.runId) as { run: { state: string } }).run.state, 'accepted');
    assert.equal((await stop(another)).state, 'stopping');
    assert.equal(await assignHermesJob(worker, another), 'terminal');
    const preview = await pruneRunEvents(owner, scope, { maxEvents: 2 });
    assert.equal(preview.prunedEvents, 2);
    assert.equal((await readRunEvents(control, scope, job.runId, 0, 1) as { next_after: number }).next_after, 1);
    await assert.rejects(pruneRunEvents(worker, scope, { apply: true }), /retention_owner_required/u);
    await assert.rejects(sql`DELETE FROM harniqo.run_events WHERE run_id = ${job.runId}`.execute(control), { code: '42501' });
    assert.equal((await pruneRunEvents(owner, { ...scope, projectId: randomUUID() }, { apply: true })).prunedRuns, 0);
    assert.equal((await pruneRunEvents(owner, scope, { apply: true, maxEvents: 2 })).prunedEvents, 2);
    await assert.rejects(readRunEvents(control, scope, job.runId), { code: 'CURSOR_EXPIRED' });
    assert.equal((await readRunEvents(control, scope, job.runId, 2, 1) as { next_after: number }).next_after, 3);
    assert.equal((await pruneRunEvents(owner, scope, { apply: true })).prunedEvents, beforePrune.last_seq - 2);
    assert.deepEqual(await readRunEvents(control, scope, job.runId, beforePrune.last_seq), {
      run_id: job.runId, events: [], next_after: beforePrune.last_seq, has_more: false,
    });
    assert.deepEqual((await readRunSnapshot(control, scope, job.runId, true, true) as { output: unknown }).output, beforePrune.output);

    // Old Workers can finish after the migration. Backfill only a complete
    // legacy stream; a missing prefix cannot be treated as an empty reply.
    await sql`UPDATE harniqo.runs SET output_text = NULL, ended_at = statement_timestamp() - interval '31 days'
      WHERE id IN (${finishes.runId}, ${next.runId})`.execute(owner);
    await sql`DELETE FROM harniqo.run_events WHERE run_id = ${next.runId} AND seq = 1`.execute(owner);
    const legacyPreview = await pruneRunEvents(owner, scope);
    const untouched = await readRunSnapshot(control, scope, finishes.runId, true, true) as { last_seq: number };
    assert.equal(Object.hasOwn(untouched, 'output'), false, 'preview must not persist the legacy reply');
    assert.equal((await readRunEvents(control, scope, finishes.runId, 0, 1) as { next_after: number }).next_after, 1);
    assert.equal(legacyPreview.prunedEvents, untouched.last_seq, 'preview includes only the complete legacy stream');
    const legacy = await pruneRunEvents(owner, scope, { apply: true });
    assert.deepEqual(legacy, { ...legacyPreview, apply: true });
    assert.equal(legacy.backfilled, 1);
    assert.equal(legacy.skipped, 1);
    assert.equal((await readRunSnapshot(control, scope, finishes.runId, true, true) as { output: { text: string } }).output.text, nativeOutput);
    assert.equal(Object.hasOwn(await readRunSnapshot(control, scope, next.runId, true, true), 'output'), false);
    assert.equal((await readRunSnapshot(control, scope, another.runId) as { run: { state: string } }).run.state, 'cancelled');

    // A skipped legacy row cannot permanently hide later eligible histories.
    await sql`UPDATE harniqo.runs SET ended_at = statement_timestamp() WHERE id = ${next.runId}`.execute(owner);
    const [skippedId, healthyId] = [stopping.runId, concurrent.runId].sort();
    await sql`UPDATE harniqo.runs SET ended_at = statement_timestamp() - interval '31 days'
      WHERE id IN (${skippedId!}, ${healthyId!})`.execute(owner);
    await sql`UPDATE harniqo.runs SET output_text = NULL WHERE id = ${skippedId!}`.execute(owner);
    await sql`DELETE FROM harniqo.run_events WHERE run_id = ${skippedId!} AND seq = 1`.execute(owner);
    const firstWindow = await pruneRunEvents(owner, scope, { apply: true, maxRuns: 1 });
    assert.equal(firstWindow.skipped, 1);
    assert.equal(firstWindow.nextAfter, skippedId);
    assert.equal(firstWindow.hasMore, true);
    const secondWindow = await pruneRunEvents(owner, scope, { apply: true, maxRuns: 1, after: firstWindow.nextAfter! });
    assert.equal(secondWindow.prunedRuns, 1);
    assert.equal(secondWindow.nextAfter, healthyId);
    await verifyConfiguredExecution(ownerUrl,provisionerUrl,owner,control,worker,scope,deploymentId,session,request.budget_policy_id,reserve);
  } finally {
    await Promise.allSettled([
      producer?.stop({ graceful: false }), consumer?.stop({ graceful: false }),
      admin.destroy(), owner.destroy(), control.destroy(), worker.destroy(),
    ]);
  }
});
