import { guardConnection } from '../release-schema.ts';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { databaseConnectionString } from '../workbench-runtime.ts';
import { loadS3ObjectStore } from './object-store.ts';
import type { ObjectStore } from './object-store.ts';
import { reconcileAssets } from './lifecycle.ts';

if (import.meta.main) {
  let db: Kysely<unknown> | undefined;
  let store: ObjectStore | undefined;
  try {
    const args = process.argv.slice(2);
    const [databaseFile,organizationId,projectId,principalId,...flags] = args;
    if (!databaseFile || !organizationId || !projectId || !principalId) throw new Error('invalid_asset_lifecycle_arguments');
    const values = new Map<string,string>();
    for (const flag of flags) {
      const match = /^--(apply|dry-run|batch|duration-ms|before|after-upload|after-object|assets-file)(?:=(.+))?$/u.exec(flag);
      if (!match || values.has(match[1]!) || (['apply','dry-run'].includes(match[1]!) ? match[2] !== undefined : !match[2])) {
        throw new Error('invalid_asset_lifecycle_arguments');
      }
      values.set(match[1]!,match[2] ?? 'true');
    }
    if (values.has('apply') && values.has('dry-run')) throw new Error('invalid_asset_lifecycle_arguments');
    const apply = values.has('apply');
    if (apply && !values.has('assets-file')) throw new Error('asset_lifecycle_object_configuration_required');
    const connectionString = await databaseConnectionString(databaseFile);
    const pool = new Pool({onConnect:guardConnection,connectionString,max:1,connectionTimeoutMillis:3000,statement_timeout:3000,
      lock_timeout:1000,idle_in_transaction_session_timeout:5000});
    pool.on('error',()=>{process.exitCode=1;});
    db = new Kysely<unknown>({dialect:new PostgresDialect({pool})});
    // Dry-run never loads object credentials or contacts the object endpoint.
    if (apply) store = await loadS3ObjectStore(values.get('assets-file')!);
    const result = await reconcileAssets(db,store,{organizationId,projectId,principalId},{apply,
      ...(values.has('batch') ? {batchSize:Number(values.get('batch'))}:{}),
      ...(values.has('duration-ms') ? {maxDurationMs:Number(values.get('duration-ms'))}:{}),
      ...(values.has('before') ? {before:new Date(values.get('before')!)}:{}),
      ...(values.has('after-upload') ? {afterUploadId:values.get('after-upload')!}:{}),
      ...(values.has('after-object') ? {afterObjectId:values.get('after-object')!}:{}),
    });
    console.log(JSON.stringify(result));
    if (result.failedDeletes) process.exitCode=1;
  } catch {
    console.error('Asset reconciliation failed. Check the migration-owner credential, explicit scope/options and 010 migration.');
    process.exitCode=1;
  } finally {
    store?.close();
    await db?.destroy();
  }
}
