import { guardConnection, schemaChecks } from './release-schema.ts';
import { constants } from 'node:fs';
import {startReplica} from './workbench-worker/replica.ts';
import {requireSite} from './workbench-worker/dispatch.ts';
import {verifyHarbor} from './workbench-execution/harbor.ts';
import { open, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { parseAuthenticationDiscovery } from '@harniqo/contracts';
import { contractValidator } from '@harniqo/contracts/validation';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { createWorkbenchAccess } from './workbench-access/index.ts';
import type { WorkbenchAccessConfig } from './workbench-access/index.ts';
import { createWorkbenchQueue, startWorkbenchProducer, WORKBENCH_RUN_QUEUE } from './workbench-queue/index.ts';
import { WorkbenchProblem } from './workbench-routes.ts';
import type { PlatformMetadata, WorkbenchOptions } from './workbench-routes.ts';
import type { ReserveAndEnqueue } from './workbench-store/index.ts';
import { loadS3ObjectStore } from './workbench-assets/object-store.ts';
import type { ObjectStore } from './workbench-assets/object-store.ts';

type Configuration = { canaryMember?: string; access: WorkbenchAccessConfig; platform: PlatformMetadata };
const validatePlatform = contractValidator<PlatformMetadata>('PlatformMetadata');

function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function configuration(value: unknown): Configuration {
  const accessFields = ['organizationId', 'issuer', 'jwksUri', 'audience', 'desktopClientId', 'accessTokenProfile', 'algorithm'];
  if (!(fields(value, ['access', 'platform']) || (fields(value, ['access', 'platform', 'canaryMember'])
      && typeof value.canaryMember === 'string')) || !(fields(value.access, accessFields)
      || (fields(value.access,[...accessFields,'admission']) && value.access.admission==='saas'))
    || !Object.values(value.access).every(field => typeof field === 'string') || !validatePlatform(value.platform)) {
    throw new Error('invalid_workbench_configuration');
  }
  return { access: value.access as WorkbenchAccessConfig, platform: value.platform,
    ...(typeof value.canaryMember === 'string' ? {canaryMember:value.canaryMember} : {}) };
}

export async function databaseConnectionString(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('invalid_workbench_database_file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 8192
      || (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
      throw new Error('invalid_workbench_database_file');
    }
    const result = (await file.readFile('utf8')).trim();
    const url = URL.parse(result);
    if (!url || url.protocol !== 'postgresql:' || !url.hostname || !url.username || !url.password
      || url.pathname.length < 2 || url.hash || /\s/u.test(result)) throw new Error('invalid_workbench_database_url');
    const options = [...url.searchParams];
    if (new Set(options.map(([name]) => name)).size !== options.length
      || options.some(([name, value]) => name === 'sslmode' ? !['disable', 'verify-full'].includes(value)
        : name !== 'sslrootcert' || !isAbsolute(value))) throw new Error('invalid_workbench_database_options');
    if (!['127.0.0.1', '[::1]'].includes(url.hostname) && url.searchParams.get('sslmode') !== 'verify-full') {
      throw new Error('workbench_database_tls_required');
    }
    return result;
  } finally {
    await file.close();
  }
}

export async function loadWorkbench(
  discovery: unknown, configPath: string, databasePath: string, assetsConfigPath?: string, mcpDirectory?:string, role:'api'|'worker'='api',
): Promise<WorkbenchOptions> {
  const metadata = parseAuthenticationDiscovery(discovery);
  const config = configuration(JSON.parse(await readFile(configPath, 'utf8')));
  if (config.access.issuer !== metadata.issuer || config.access.desktopClientId !== metadata.client_id) {
    throw new Error('workbench_discovery_mismatch');
  }
  const python=process.env.HARNIQO_HARBOR_PYTHON;
  const scratch=process.env.HARNIQO_HARBOR_SCRATCH;
  const site=config.access.admission==='saas' ? { organizationId:config.access.organizationId,
    platformId:config.platform.platform_id, epoch:config.platform.platform_epoch } : undefined;
  if ((role==='worker' && (!site || !python || !scratch)) ||
      (site && (!assetsConfigPath || (role==='api' && (python || scratch))))) throw Error('invalid_dispatch_role');
  if(python || scratch) {
    if(!python || !scratch) throw Error('invalid_harbor_configuration');
    await verifyHarbor(python,scratch);
  }
  const connectionString = await databaseConnectionString(databasePath);
  const pool = new Pool({onConnect:guardConnection,
    connectionString, max: 8, connectionTimeoutMillis: 3000, statement_timeout: 7000,
    lock_timeout: 4000, idle_in_transaction_session_timeout: 10000,
  });
  pool.on('error', () => console.error('Harniqo workbench lost an idle database connection.'));
  // pg-pool removes its idle error handler during checkout. A socket failure
  // also emits an error on the client, independently of the rejected query.
  const disconnected = () => console.error('Harniqo workbench lost an active database connection.');
  pool.on('acquire', client => client.on('error', disconnected));
  pool.on('release', (_error, client) => client.off('error', disconnected));
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
  let producer: Awaited<ReturnType<typeof startWorkbenchProducer>> | undefined;
  let assets: ObjectStore | undefined;
  let stopReplica:(()=>Promise<void>)|undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    await stopReplica?.();
    assets?.close();
    try { await producer?.stop({ graceful: true, close: true }); }
    finally { await db.destroy(); }
  })();
  try {
    if (assetsConfigPath !== undefined) assets = await loadS3ObjectStore(assetsConfigPath);
    const authenticate = createWorkbenchAccess(db, config.access);
    const roleCheck = await sql<{ allowed: boolean }>`
      SELECT current_user = 'harniqo_control' AND NOT p.rolsuper AND NOT p.rolbypassrls
        AND (${config.access.admission==='saas'}::boolean IS FALSE OR to_regprocedure('harniqo.admit_request()') IS NOT NULL)
        AND to_regclass('harniqo.external_identities') IS NOT NULL
        AND to_regclass('harniqo.runs') IS NOT NULL
        AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('harniqo.deployment_configuration_options')
          AND attname='mcp' AND NOT attisdropped)
        AND to_regprocedure('harniqo.deployment_lifecycle(uuid,uuid,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.external_connection(uuid,uuid,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.set_deployment_admission(uuid,uuid,text,text,bigint,uuid,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.change_rollout(uuid,uuid,text,jsonb,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.bind_restored_workspace(uuid,uuid,jsonb)') IS NOT NULL
        AND to_regprocedure('harniqo.rollout_data_subject(uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.transition_rollout(uuid,uuid,text,jsonb,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.mcp_consent(uuid,uuid,uuid,uuid,text,text,uuid,text)') IS NOT NULL
        AND to_regprocedure('harniqo.skill_documents(uuid,uuid,jsonb)') IS NOT NULL
        AND to_regprocedure('harniqo.disabled_tools(jsonb)') IS NOT NULL
        AND to_regprocedure('harniqo.request_model_check(uuid,uuid,bigint,uuid,text)') IS NOT NULL
        AND to_regprocedure('harniqo.configuration_history(uuid,uuid,uuid,integer)') IS NOT NULL
        AND to_regprocedure('harniqo.handoff_mode(uuid,uuid)') IS NOT NULL
        AND to_regclass('harniqo.workbench_budget_reservations') IS NOT NULL
        AND to_regclass('harniqo.attempt_model_usage') IS NOT NULL
        AND to_regclass('harniqo.attempt_environment_usage') IS NOT NULL
        AND to_regprocedure('harniqo.issue_comparison_report(uuid,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.experiment_usage(uuid,uuid,integer)') IS NOT NULL
        AND to_regprocedure('harniqo.retry_trial_prestart(uuid,uuid)') IS NOT NULL
        AND to_regclass('harniqo.provider_pools') IS NOT NULL
        AND to_regprocedure('harniqo.trial_capacity(uuid)') IS NOT NULL
        AND to_regclass('harniqo.trial_jobs') IS NOT NULL
        AND to_regprocedure('harniqo.experiment_execution(uuid,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.next_trial()') IS NOT NULL
        AND to_regprocedure('harniqo.trial_receipt(uuid,integer,uuid)') IS NOT NULL
        AND to_regclass('harniqo.experiment_manifests') IS NOT NULL
        AND to_regclass('harniqo.trials') IS NOT NULL
        AND to_regprocedure('harniqo.experiment_tasks(uuid,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.experiment_budget(uuid,integer)') IS NOT NULL
        AND to_regprocedure('harniqo.experiment_estimate(uuid,uuid,integer,integer,integer,integer)') IS NOT NULL
        AND to_regprocedure('harniqo.rate_head(uuid,uuid,uuid,uuid,uuid)') IS NOT NULL
        AND to_regclass('harniqo.dataset_versions') IS NOT NULL
        AND to_regclass('harniqo.dataset_publications') IS NOT NULL
        AND to_regclass('harniqo.dataset_material') IS NOT NULL
        AND to_regprocedure('harniqo.dataset_samples(uuid,uuid)') IS NOT NULL
        AND to_regclass('harniqo.comparison_presets') IS NOT NULL
        AND to_regprocedure('harniqo.comparison_metrics(uuid,uuid)') IS NOT NULL
        AND to_regclass('harniqo.comparison_reviews') IS NOT NULL
        AND to_regprocedure('harniqo.comparison_run(uuid,uuid,uuid,bigint)') IS NOT NULL
        AND to_regprocedure('harniqo.next_comparison_candidate()') IS NOT NULL
        AND to_regprocedure('harniqo.release_execution_workspace()') IS NOT NULL
        AND to_regprocedure('harniqo.claim_comparison_workspace(uuid,uuid,uuid,uuid)') IS NOT NULL
        AND to_regclass('harniqo.comparisons') IS NOT NULL
        AND to_regprocedure('harniqo.comparison_source(uuid,uuid,uuid)') IS NOT NULL
        AND to_regclass('harniqo.run_rate_snapshots') IS NOT NULL
        AND to_regprocedure('harniqo.read_usage_limits(uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.change_usage_limits(uuid,text,jsonb)') IS NOT NULL
        AND to_regprocedure('harniqo.project_run_budget(uuid)') IS NOT NULL
        AND to_regclass('harniqo.run_spend_holds') IS NOT NULL
        AND to_regclass('harniqo.run_model_budgets') IS NOT NULL
        AND to_regclass('harniqo.workspace_tool_steps') IS NOT NULL
        AND to_regprocedure('harniqo.run_configuration_summary(uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.run_execution_reference(uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.terminal_activity_state(uuid)') IS NOT NULL
        AND to_regclass('harniqo.deployment_admissions') IS NOT NULL
        AND to_regclass('harniqo.deployment_directory_names') IS NOT NULL
        AND to_regprocedure('harniqo.read_deployment_configuration(uuid,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.pin_run_configuration()') IS NOT NULL
        AND to_regprocedure('harniqo.claim_preparation(uuid,uuid,uuid,uuid)') IS NOT NULL
        AND to_regprocedure('harniqo.bind_prepared_vm(uuid,uuid,jsonb)') IS NOT NULL
        AND to_regprocedure('harniqo.bind_prepared_vm_base(uuid,uuid,jsonb)') IS NOT NULL
        AND to_regclass('harniqo.verification_leases') IS NOT NULL
        AND to_regprocedure('harniqo.next_harbor(uuid,uuid)') IS NOT NULL
        AND to_regclass('harniqo.input_snapshots') IS NOT NULL
        AND to_regclass('harniqo.workbench_uploads') IS NOT NULL
        AND to_regclass('harniqo.workbench_artifacts') IS NOT NULL
        AND to_regclass('harniqo.workbench_objects') IS NOT NULL
        AND EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('harniqo.workbench_objects')
          AND attname='claim_until' AND NOT attisdropped)
        AND to_regprocedure('harniqo.hermes_execution_ready(uuid,uuid,uuid,uuid,uuid,uuid,uuid)') IS NOT NULL
        AND NOT EXISTS (
          SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'harniqo' AND c.relkind IN ('r', 'p')
            AND pg_has_role(current_user, c.relowner, 'MEMBER')
        ) AS allowed
      FROM pg_roles p WHERE p.rolname = current_user`.execute(db);
    if (roleCheck.rows[0]?.allowed !== true) throw new Error('invalid_workbench_database_role');
    await requireSite(pool,site);
    const started = await startWorkbenchProducer(connectionString,await schemaChecks());
    producer = started;
    const enqueue = createWorkbenchQueue(started);
    const reserveAndEnqueue: ReserveAndEnqueue = async (tx, pending) => {
      const { target } = pending;
      const readiness = await sql<{ ready: boolean }>`
        SELECT harniqo.hermes_execution_ready(
          ${target.organization_id}::uuid, ${target.project_id}::uuid, ${pending.scope.principalId}::uuid,
          ${target.execution_target_id}::uuid, ${target.deployment_revision_id}::uuid, ${target.workspace_id}::uuid,
          ${config.platform.platform_epoch}::uuid)
        AS ready`.execute(tx);
      if (readiness.rows[0]?.ready !== true) throw new WorkbenchProblem('UPSTREAM_UNAVAILABLE');
      await enqueue(tx, pending);
    };
    const activateReplica=async(instance?:string)=>{
      stopReplica=await startReplica(pool,role==='worker'?'dispatch':'api',site?.organizationId,config.platform,process.env,instance);
    };
    const ready = async () => {
      if (closing || config.canaryMember !== undefined) return false;
      const result = await pool.query<{ writable: boolean }>(
        "SELECT current_setting('transaction_read_only') = 'off' AND NOT pg_is_in_recovery() AND harniqo.intake_ready() AS writable");
      if (!result.rows[0]?.writable) return false;
      const queue = await started.getQueue(WORKBENCH_RUN_QUEUE);
      return !!queue?.partition && queue.policy === 'standard' && !closing;
    };
    return { ready, activateReplica, ...(config.canaryMember !== undefined ? {canaryMember:config.canaryMember} : {}),
      ...(site?{site}:{}), ...(python && scratch ? {harbor:{organizationId:config.access.organizationId,python,scratch}} : {}),
      ...(mcpDirectory ? {mcpDirectory} : {}), db, authenticate, reserveAndEnqueue, platform: config.platform, close, ...(assets ? { assets } : {}) };
  } catch (error) {
    await close();
    throw error;
  }
}
