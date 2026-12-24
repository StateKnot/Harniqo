import { guardConnection } from './release-schema.ts';
import { startReplica } from './workbench-worker/replica.ts';
import { requireSite } from './workbench-worker/dispatch.ts';
import { X509Certificate } from 'node:crypto';
import { Pool } from 'pg';
import { databaseConnectionString } from './workbench-runtime.ts';
import { createRunnerApi } from './runner-registration/api.ts';
import { loadRunnerAuthority, readServiceFile } from './runner-registration/authority.ts';
import { loadVmKeys } from './runner-registration/vm-authority.ts';
import { reconcileRunnerAssignments } from './runner-registration/dispatch.ts';

async function connect(path: string, role: string) {
  const db = new Pool({onConnect:guardConnection,
    connectionString: await databaseConnectionString(path), max: 12,
    connectionTimeoutMillis: 3000, statement_timeout: 7000, lock_timeout: 4000, idle_in_transaction_session_timeout: 12000
  });
  db.on('error', () => console.error('Runner database connection unavailable.'));
  try {
    const { rows } = await db.query(`SELECT current_user=$1 AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls
      OR pg_has_role(current_user,'harniqo_migrator','MEMBER')) AS ok FROM pg_roles WHERE rolname=current_user`, [role]);
    if (!rows[0]?.ok) throw new Error('invalid_runner_role');
    const requiredRoutine = role === 'harniqo_runner_api'
      ? 'harniqo.claim_runner_assignment(text,uuid,text,text,uuid,jsonb,text[])'
      : 'harniqo.revoke_runner(uuid,uuid,uuid,uuid,uuid,uuid)';
    const readiness = await db.query("SELECT has_function_privilege(current_user,to_regprocedure($1),'EXECUTE') AS ok", [requiredRoutine]);
    if (role==='harniqo_runner_api') {
      const usage=await db.query("SELECT to_regprocedure('harniqo.runner_model_usage()') IS NOT NULL AS ok");
      if (!usage.rows[0]?.ok) throw Error('runner_migration_or_grants_missing');
      for (const routine of [
        'harniqo.runner_input_snapshot(text,uuid,text,text,uuid,jsonb,uuid)',
        'harniqo.runner_artifact_access(text,uuid,text,text,uuid,jsonb,text,jsonb,uuid,uuid)',
        'harniqo.commit_runner_events(text,uuid,text,jsonb)',
      ]) {
        const result=await db.query("SELECT has_function_privilege(current_user,to_regprocedure($1),'EXECUTE') AS ok",[routine]);
        if (!result.rows[0]?.ok) throw Error('runner_migration_or_grants_missing');
      }
    }
    if (!readiness.rows[0]?.ok) throw new Error('runner_migration_or_grants_missing');
    return db;
  } catch (error) { await db.end(); throw error; }
}
export async function startRunnerApi(env: NodeJS.ProcessEnv = process.env) {
  function required(name: string) {
    const v = env[name];
    if (!v) throw new Error('missing_runner_configuration');
    return v;
  }
  const port = Number(env.HARNIQO_RUNNER_API_PORT ?? 10068);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid_runner_port');
  const [config, tlsCert, tlsKey, authority, vmKeys] = await Promise.all([
    readServiceFile(required('HARNIQO_WORKBENCH_FILE'), false),
    readServiceFile(required('HARNIQO_TLS_CERT_FILE'), false), readServiceFile(required('HARNIQO_TLS_KEY_FILE'), true),
    loadRunnerAuthority(env.HARNIQO_OPENSSL ?? '/usr/bin/openssl', required('HARNIQO_RUNNER_CA_FILE'), required('HARNIQO_RUNNER_CA_KEY_FILE')),
    loadVmKeys(env.HARNIQO_VM_BROKER_KEYS_FILE),
  ]);
  const { platform,access } = JSON.parse(config.toString('utf8'));
  const opFields = ['HARNIQO_RUNNER_OPERATOR_CERT_FILE', 'HARNIQO_RUNNER_OPERATOR_CA_FILE', 'HARNIQO_RUNNER_OPERATOR_DB_FILE'];
  const db = await connect(required('HARNIQO_RUNNER_API_DB_FILE'), 'harniqo_runner_api');
  let operatorDb: Pool | undefined;
  let assets: import('./workbench-assets/object-store.ts').ObjectStore | undefined;
  try {
    await requireSite(db,access?.admission==='saas' ? {organizationId:access.organizationId,
      platformId:platform.platform_id,epoch:platform.platform_epoch} : undefined);
    let operator;
    if (opFields.some(k => env[k])) {
      const cert = new X509Certificate(await readServiceFile(required(opFields[0]!), false));
      const ca = await readServiceFile(required(opFields[1]!), false);
      if (cert.ca || !cert.keyUsage?.includes('1.3.6.1.5.5.7.3.2')) throw new Error('invalid_operator_certificate');
      operatorDb = await connect(required(opFields[2]!), 'harniqo_runner_operator');
      operator = { cert, ca, db: operatorDb };
    }
    if (env.HARNIQO_ASSETS_FILE) {
      assets=await (await import('./workbench-assets/object-store.ts')).loadS3ObjectStore(env.HARNIQO_ASSETS_FILE);
    }
    const app = createRunnerApi({ ...(assets ? {assets} : {}), tls: { key: tlsKey, cert: tlsCert }, authority, platform, db, vmKeys, ...(operator ? { operator } : {}) });
    await app.listen({ host: env.HARNIQO_RUNNER_API_HOST ?? '127.0.0.1', port });
    let stopReplica;
    try {
      stopReplica=await startReplica(db,'runner',access?.admission==='saas'?access.organizationId:undefined,platform,env);
    } catch(error) { await app.close(); throw error; }
    let active: Promise<unknown> | undefined;
    const reconcile = () => {
      if (!active) active = reconcileRunnerAssignments(db, platform.platform_epoch)
        .catch(() => console.error('Runner lease reconciliation deferred.')).finally(() => { active = undefined; });
    };
    const timer = setInterval(reconcile, 5000);
    reconcile();
    return async () => {
      clearInterval(timer);
      try { await stopReplica?.(); await app.close(); await active; }
      finally { assets?.close(); await Promise.all([db.end(), operatorDb?.end()]); }
    };
  } catch (error) { assets?.close(); await Promise.all([db.end(), operatorDb?.end()]); throw error; }
}
if (import.meta.main) {
  try {
    const close = await startRunnerApi();
    let stopping = false;
    const stop = () => { if (!stopping) { stopping = true; void close().catch(() => { process.exitCode = 1; }); } };
    process.once('SIGTERM', stop); process.once('SIGINT', stop);
    console.log('Harniqo Runner API ready.');
  } catch { console.error('Runner API startup failed. Check the platform, credentials, database and TLS files.'); process.exitCode = 1; }
}
