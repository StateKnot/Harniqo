import { guardConnection } from './release-schema.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { databaseConnectionString } from './workbench-runtime.ts';
import { checkManagedDirectory } from './workbench-worker/managed-targets.ts';
import { modelCheckLoop, dedicatedProvider } from './workbench-worker/model-checks.ts';
import { reconcileOnePreparation } from './workbench-worker/preparations.ts';

async function serve() {
  const file = process.env.HARNIQO_PREPARATION_HOST_FILE;
  const registry = process.env.HARNIQO_MANAGED_TARGETS_DIRECTORY;
  const credentials = process.env.HARNIQO_PREPARATION_DATABASE_URL_FILE;
  const platformEpoch = process.env.HARNIQO_PLATFORM_EPOCH;
  if (!file || !credentials || !platformEpoch
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(platformEpoch)) throw new Error('invalid_preparer_configuration');
  const host = await import(new URL('../../deploy/workbench/managed-host.mjs', import.meta.url).href);
  const profile = await host.loadProfile(file);
  if (profile.kind==='workspace-vm' && profile.platformEpoch!==platformEpoch) throw new Error('invalid_preparer_epoch');
  if (profile.kind!=='workspace-vm') {
    if (!registry) throw new Error('invalid_preparer_configuration');
    await checkManagedDirectory(registry);
  }
  const scope = { organizationId: profile.organizationId, projectId: profile.projectId,
    executionTargetId: profile.executionTargetId, platformEpoch };
  const db = new Pool({onConnect:guardConnection, connectionString: await databaseConnectionString(credentials), max: 10,
    connectionTimeoutMillis: 4000, lock_timeout: 5000, statement_timeout: 10000 });
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  db.on('error', () => console.error('Harniqo managed host lost an idle database connection.'));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const identity = await db.query(`SELECT current_user='harniqo_provisioner' AND NOT rolsuper AND NOT rolbypassrls
      AND NOT rolcreaterole AND NOT rolcreatedb AS allowed FROM pg_roles WHERE rolname=current_user`);
    if (identity.rows[0]?.allowed !== true) throw new Error('invalid_preparer_role');
    const loop = async () => {
      while (!stopping.signal.aborted) {
        try {
          if (await reconcileOnePreparation(db, scope, host, file, registry ?? '', stopping.signal)) continue;
        } catch {
          if (!stopping.signal.aborted) console.error('Harniqo could not reconcile a managed preparation.');
        }
        await delay(1500, undefined, { signal: stopping.signal }).catch(() => {});
      }
    };
    const loops=Array.from({ length: Math.min(4, profile.slots.length) }, loop);
    if (profile.kind!=='workspace-vm') loops.push(modelCheckLoop(db,scope,dedicatedProvider(profile.referenceDirectory),stopping.signal));
    await Promise.all(loops);
  } finally {
    stop(); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    await db.end();
  }
}
try { await serve(); }
catch { console.error('Harniqo managed host service could not start.'); process.exitCode = 1; }
