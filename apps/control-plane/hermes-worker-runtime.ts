import { isPluginHarness, type HarnessId } from '../../packages/client/harness-id.ts';
import { acceptsExecution, supportedPlatform } from '../../packages/contracts/compatibility.ts';
import { assignmentLog } from './workbench-diagnostics.ts';
import { guardConnection, schemaChecks } from './release-schema.ts';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadHermesConnector } from './workbench-connector/index.ts';
import type { OpenAuthorizedExecution } from './workbench-execution/index.ts';
import { startWorkbenchProducer } from './workbench-queue/index.ts';
import { databaseConnectionString } from './workbench-runtime.ts';
import { bindingKeys, parseWorkerTarget, readManagedTargets } from './workbench-worker/managed-targets.ts';
import type { WorkerTarget as Target } from './workbench-worker/managed-targets.ts';
import { startHermesWorker } from './workbench-worker/index.ts';

type WorkerConfig = { targets: Target[]; managedTargetsDirectory?: string; concurrency: number; pollIntervalMs: number };

function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(name => Object.hasOwn(value, name));
}

function parseConfiguration(value: unknown): WorkerConfig {
  const keys = ['targets', 'concurrency', 'pollIntervalMs'];
  if (!(record(value, keys) || record(value, [...keys, 'managedTargetsDirectory']))
    || ('managedTargetsDirectory' in value && (typeof value.managedTargetsDirectory !== 'string' || !isAbsolute(value.managedTargetsDirectory))) || !Array.isArray(value.targets)
    || (!value.managedTargetsDirectory && value.targets.length < 1) || value.targets.length > 64
    || typeof value.concurrency !== 'number' || !Number.isInteger(value.concurrency) || value.concurrency < 1 || value.concurrency > 8
    || typeof value.pollIntervalMs !== 'number' || !Number.isInteger(value.pollIntervalMs)
    || value.pollIntervalMs < 100 || value.pollIntervalMs > 60000) throw new Error('invalid_hermes_worker_config');
  const ids = value.targets.map(target => parseWorkerTarget(target).binding.runtimeInstanceId);
  if (new Set(ids).size !== ids.length) throw new Error('duplicate_hermes_worker_target');
  return value as WorkerConfig;
}

export async function renewHermesBinding(db: Kysely<unknown>, b: Target['binding'],
  status: { ready: boolean; acceptsInputs: boolean; configurationSha256?: string; binding: Record<string, unknown> } | undefined,
  assetsAvailable: boolean, harness: HarnessId='hermes',outputApproval=false): Promise<void> {
  const healthy = !!status?.ready && bindingKeys.every(key => status.binding[key] === b[key])
    && (!isPluginHarness(harness) || (!status.acceptsInputs && !outputApproval))
    && (harness!=='octop' || (outputApproval?assetsAvailable && status.acceptsInputs:!status.acceptsInputs))
    && (harness!=='opencode' || !outputApproval || (assetsAvailable && status.acceptsInputs))
    && (!status.configurationSha256 || (assetsAvailable && status.acceptsInputs));
  const acceptsInputs = healthy && !!status?.acceptsInputs && assetsAvailable;
  const digest = healthy ? status?.configurationSha256 ?? null : null;
  await db.transaction().execute(async tx => {
    await sql`SELECT set_config('app.organization_id', ${b.organizationId}, true),
      set_config('app.project_id', ${b.projectId}, true), set_config('app.principal_id', ${b.principalId}, true)`.execute(tx);
    await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until =
      CASE WHEN ${healthy} AND EXISTS (SELECT FROM harniqo.run_targets t
        WHERE t.organization_id=${b.organizationId} AND t.project_id=${b.projectId} AND t.principal_id=${b.principalId}
          AND t.deployment_revision_id=${b.deploymentRevisionId} AND t.workspace_id=${b.workspaceId}
          AND t.configuration_revision_id=${b.configurationRevisionId} AND t.harness=${harness} AND t.output_approval=${outputApproval})
        AND (expected_configuration_sha256 IS NULL OR expected_configuration_sha256=${digest}) THEN statement_timestamp() + interval '10 seconds' END,
      configuration_confirmed_until=CASE WHEN ${healthy} AND expected_configuration_sha256=${digest}
        THEN statement_timestamp() + interval '10 seconds' END
      WHERE organization_id = ${b.organizationId} AND project_id = ${b.projectId} AND principal_id = ${b.principalId}
        AND execution_target_id = ${b.executionTargetId} AND workspace_id = ${b.workspaceId}
        AND deployment_revision_id = ${b.deploymentRevisionId} AND runtime_instance_id = ${b.runtimeInstanceId}
        AND harness_release_id = ${b.harnessReleaseId} AND platform_epoch = ${b.platformEpoch}
        AND instance_generation = ${b.instanceGeneration} AND enabled`.execute(tx);
    await sql`UPDATE harniqo.run_targets SET accepts_files = (${acceptsInputs} AND EXISTS (
        SELECT 1 FROM harniqo.hermes_execution_bindings b WHERE b.runtime_instance_id=${b.runtimeInstanceId}
          AND b.enabled AND b.ready_until > statement_timestamp()))
      WHERE organization_id = ${b.organizationId} AND project_id = ${b.projectId}
        AND principal_id = ${b.principalId} AND configuration_revision_id = ${b.configurationRevisionId}
        AND budget_policy_id = ${b.budgetPolicyId} AND workspace_id = ${b.workspaceId} AND execution_target_id = ${b.executionTargetId}
        AND deployment_revision_id = ${b.deploymentRevisionId}`.execute(tx);
  });
}

export async function loadHermesWorker(configPath: string, databasePath: string): Promise<{ stop(): Promise<void> }> {
  const config = parseConfiguration(JSON.parse(await readFile(configPath, 'utf8')));
  const platformPath = process.env.HARNIQO_WORKBENCH_FILE;
  if (!platformPath) throw Error('worker_platform_required');
  const platform: unknown = JSON.parse(await readFile(platformPath, 'utf8')).platform;
  if (!supportedPlatform(platform)) throw Error('invalid_worker_platform');
  const compatible = (target: Target, components: unknown) =>
    target.binding.platformEpoch === platform.platform_epoch && acceptsExecution(platform, components);
  const loadTarget = async (spec: Target) => ({
    spec, binding: spec.binding,
    open: await loadHermesConnector({ ...(spec.outputApproval?{outputApproval:true}:{}),harness:spec.harness ?? 'hermes', origin: spec.origin, caFile: spec.caFile, certFile: spec.certFile, keyFile: spec.keyFile }),
  });
  // A missing certificate on one deployment must not take down its peers.
  // Reserve every fixed identity even while its connector cannot be loaded.
  const fixed = new Map(config.targets.map(spec => [spec.binding.runtimeInstanceId, spec]));
  const unavailable = new Set<string>();
  let targets: Awaited<ReturnType<typeof loadTarget>>[] = [];
  const scopes = () => [...new Map(targets.map(({ binding }) => [
    JSON.stringify([binding.organizationId, binding.projectId, binding.principalId]),
    { organizationId: binding.organizationId, projectId: binding.projectId, principalId: binding.principalId },
  ])).values()];
  let reportedRegistryIssue = false;
  const refreshTargets = async () => {
    const loaded = await Promise.all(config.targets.map(async spec => {
      const id = spec.binding.runtimeInstanceId;
      const cached = targets.find(t => t.spec === spec);
      if (cached) return cached;
      try {
        const target = await loadTarget(spec);
        unavailable.delete(id);
        return target;
      } catch {
        if (!unavailable.has(id)) {
          console.error(JSON.stringify({event:'hermes_worker_issue',code:'connector_configuration_unavailable',runtimeInstanceId:id}));
          unavailable.add(id);
        }
        return undefined;
      }
    }));
    const updated = loaded.filter(target => target !== undefined);
    if (!config.managedTargetsDirectory) {
      if (!updated.length) throw Error('invalid_hermes_worker_config');
      targets = updated;
      return;
    }
    let hasIssue = false;
    let entries: Target[] = [];
    try { entries = await readManagedTargets(config.managedTargetsDirectory, () => { hasIssue = true; }); }
    catch { hasIssue = true; }
    for (const spec of entries) {
      const same = fixed.get(spec.binding.runtimeInstanceId);
      if (same) {
        if (!isDeepStrictEqual(same, spec)) hasIssue = true;
        continue;
      }
      const cached = targets.find(t => isDeepStrictEqual(t.spec, spec));
      try { updated.push(cached ?? await loadTarget(spec)); }
      catch { hasIssue = true; }
    }
    if (hasIssue && !reportedRegistryIssue) console.error('Harniqo could not load one or more managed worker targets.');
    reportedRegistryIssue = hasIssue;
    targets = updated;
  };
  // A worker configuration change must not redirect an existing Attempt to
  // a different protocol, even during the previous ready lease.
  const observeAssignment = assignmentLog(console.log);
  const boundTarget = (assignment:Parameters<OpenAuthorizedExecution>[0]) =>
    targets.find(candidate=>bindingKeys.every(key=>assignment[key]===candidate.binding[key]));
  async function matchingTarget(assignment:Parameters<OpenAuthorizedExecution>[0]) {
    const target=boundTarget(assignment);
    if (!target) return;
    const matched = await db.transaction().execute(async tx=>{
      const a=assignment;
      await sql`SELECT set_config('app.organization_id',${a.organizationId},true),
        set_config('app.project_id',${a.projectId},true),set_config('app.principal_id',${a.principalId},true)`.execute(tx);
      const {rows}=await sql`SELECT 1 FROM harniqo.runs r JOIN harniqo.run_targets t
        USING(organization_id,project_id,principal_id,session_id)
        WHERE r.organization_id=${a.organizationId} AND r.project_id=${a.projectId} AND r.principal_id=${a.principalId}
          AND r.id=${a.runId} AND r.active_attempt_id=${a.attemptId} AND t.harness=${target.spec.harness ?? 'hermes'}
          AND t.output_approval=${target.spec.outputApproval===true}`.execute(tx);
      return rows.length ? target : undefined;
    });
    if (matched) observeAssignment(assignment);
    return matched;
  }
  const open: OpenAuthorizedExecution = async (assignment, signal, purpose) => {
    const target = await matchingTarget(assignment);
    if (!target) return null;
    if (purpose !== 'existing') {
      // A readiness lease can outlive a guest replacement. Only gate new
      // dispatches: a previously started writer must still be stoppable.
      const info = await target.open.ready(signal);
      if (!info.ready || !compatible(target.spec, info.components)) return null;
    }
    return target.open(assignment, signal);
  };
  open.lookupStart = async (assignment, requestSha256, signal) => {
    const target = await matchingTarget(assignment);
    return target ? target.open.lookupStart(assignment, requestSha256, signal) : { nativeRunId: null };
  };
  const connectionString = await databaseConnectionString(databasePath);
  const pool = new Pool({onConnect:guardConnection, connectionString, max: config.concurrency + 2, connectionTimeoutMillis: 3000,
    statement_timeout: 7000, lock_timeout: 4000, idle_in_transaction_session_timeout: 10000 });
  pool.on('error', () => console.error('Harniqo Hermes worker lost an idle database connection.'));
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
  const assets = process.env.HARNIQO_ASSETS_FILE
    ? await (await import('./workbench-assets/object-store.ts')).loadS3ObjectStore(process.env.HARNIQO_ASSETS_FILE).catch(async error => { await db.destroy(); throw error; }) : undefined;
  if (assets) {
    const { createInputSnapshotLoader, createArtifactPublisher } = await import('./workbench-assets/store.ts');
    open.loadInputSnapshot = createInputSnapshotLoader(db, assets);
    open.publishArtifacts = createArtifactPublisher(db, assets);
  }
  let queue: Awaited<ReturnType<typeof startWorkbenchProducer>> | undefined;
  let worker: Awaited<ReturnType<typeof startHermesWorker>> | undefined;
  const healthStopping = new AbortController();
  let healthLoop: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    healthStopping.abort();
    try { await worker?.stop(); await healthLoop; }
    finally {
      try { await queue?.stop({ graceful: true, close: true }); }
      finally { try { await db.destroy(); } finally { assets?.close(); } }
    }
  })();
  try {
    queue = await startWorkbenchProducer(connectionString,await schemaChecks());
    const incompatibleTargets = new WeakSet<object>();
    // Serialize probes per connector. A slow heartbeat from before the stop
    // must not overwrite the new observation after a writer exits.
    type LoadedTarget = typeof targets[number];
    const probing = new WeakMap<LoadedTarget, Promise<void>>();
    function refresh(target: LoadedTarget) {
      const prior = probing.get(target);
      const next = (async () => {
        await prior?.catch(() => {});
        if (healthStopping.signal.aborted || !targets.includes(target)) return;
        const b = target.binding;
        const status = await target.open.ready(AbortSignal.any([healthStopping.signal, AbortSignal.timeout(3000)])).catch(() => undefined);
        if (!targets.includes(target)) return;
        const incompatible = status?.ready && !compatible(target.spec, status.components);
        if (incompatible && !incompatibleTargets.has(target)) {
          console.error(JSON.stringify({ event: 'hermes_worker_issue', code: 'version_incompatible', runtimeInstanceId: b.runtimeInstanceId }));
          incompatibleTargets.add(target);
        } else if (!incompatible) incompatibleTargets.delete(target);
        await renewHermesBinding(db, b, healthStopping.signal.aborted || incompatible ? undefined : status, !!assets,target.spec.harness,target.spec.outputApproval);
      })();
      probing.set(target,next);
      return next;
    }
    const renewReadiness = () => Promise.all(targets.map(refresh));
    open.refreshAfterExit = async assignment => {
      const target = boundTarget(assignment);
      if (target) await refresh(target);
    };
    await refreshTargets();
    await renewReadiness();
    worker = await startHermesWorker({ db, queue, scopes: scopes(), managedScopes: Boolean(config.managedTargetsDirectory), open, concurrency: config.concurrency,
      pollIntervalMs: config.pollIntervalMs, onIssue: issue => {
        console.error(JSON.stringify({ event: 'hermes_worker_issue', code: issue.code,
          ...(issue.runId ? { runId: issue.runId } : {}) }));
      } });
    healthLoop = (async () => {
      while (!healthStopping.signal.aborted) {
        try {
          await sleep(3000, undefined, { signal: healthStopping.signal });
          if (config.managedTargetsDirectory || unavailable.size) {
            await refreshTargets();
            worker?.replaceScopes(scopes());
          }
          await renewReadiness();
        } catch {
          if (!healthStopping.signal.aborted) console.error('Harniqo Hermes runtime readiness could not be renewed.');
        }
      }
    })();
    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
