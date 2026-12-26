import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { guardConnection } from '../release-schema.ts';
import { requireAssetOwner } from './lifecycle.ts';
import { ObjectStoreError, type ObjectStore } from './object-store.ts';
import { verifyObject, recoverableObjectFailure } from './store.ts';

type RestoredSite = {organizationId:string;platformId:string;platformEpoch:string};
type Reference = {organization_id:string;kind:'input'|'artifact';object_key:string|null;size_bytes:number;sha256:string};

// Offline restore only. Drive the scan from business references, never from
// bucket listings or cached inspection results copied with the database.
export async function verifyRestoredAssets(db:Kysely<unknown>,store:ObjectStore,site?:RestoredSite) {
  return db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(async tx=>{
    await requireAssetOwner(tx);
    if (site) {
      // Validate the dedicated database in the same snapshot as the file cursor.
      const bound = await sql`SELECT 1 FROM harniqo.saas_site WHERE organization_id=${site.organizationId}
        AND platform_id=${site.platformId} AND platform_epoch=${site.platformEpoch}`.execute(tx);
      if (bound.rows.length!==1) throw Error('RESTORED_SITE_MISMATCH');
    } else {
      // Private backups predating migration 104 have no site table. Once
      // bound, the database must only be scanned with its SaaS identity.
      const table = await sql<{installed:boolean}>`SELECT to_regclass('harniqo.saas_site') IS NOT NULL AS installed`.execute(tx);
      if (table.rows[0]?.installed && (await sql`SELECT 1 FROM harniqo.saas_site`.execute(tx)).rows.length) {
        throw Error('RESTORED_SITE_MISMATCH');
      }
    }
    await sql`DECLARE restored_assets NO SCROLL CURSOR FOR
      WITH refs AS (
        SELECT organization_id,project_id,principal_id,object_key,size_bytes,sha256,filename,'input' AS kind,
          id AS upload_id,NULL::uuid AS run_id,NULL::uuid AS attempt_id
        FROM harniqo.workbench_uploads WHERE state='ready'
        UNION ALL
        SELECT organization_id,project_id,principal_id,object_key,size_bytes,sha256,filename,'artifact',NULL,run_id,attempt_id
        FROM harniqo.workbench_artifacts
      )
      SELECT r.organization_id,r.kind,o.object_key,r.size_bytes::integer,r.sha256 FROM refs r
      LEFT JOIN harniqo.workbench_objects o ON o.object_key=r.object_key AND o.state='registered'
        AND o.published_at IS NOT NULL AND o.purpose=r.kind
        AND (r.organization_id,r.project_id,r.principal_id,r.size_bytes,r.sha256,r.filename)=
            (o.organization_id,o.project_id,o.principal_id,o.size_bytes,o.sha256,o.filename)
        AND (r.upload_id,r.run_id,r.attempt_id) IS NOT DISTINCT FROM (o.upload_id,o.run_id,o.attempt_id)`.execute(tx);
    let inputs=0,artifacts=0,bytes=0n;
    for (;;) {
      const {rows}=await sql<Reference>`FETCH FORWARD 64 FROM restored_assets`.execute(tx);
      if (!rows.length) break;
      for (const item of rows) {
        if (site && item.organization_id!==site.organizationId) throw Error('RESTORED_SITE_MISMATCH');
        if (!item.object_key) throw Error('restored_reference_mismatch');
        try {
          await verifyObject(store,item.object_key,item,AbortSignal.timeout(60_000),async()=>{});
        } catch (error) {
          if (!recoverableObjectFailure(error)) throw Error('restored_object_unavailable');
          throw Error(error instanceof ObjectStoreError ? 'restored_object_missing' : 'restored_object_corrupt');
        }
        if (item.kind==='input') inputs++;
        else artifacts++;
        bytes+=BigInt(item.size_bytes);
      }
    }
    return {inputs,artifacts,bytes:bytes.toString()};
  });
}

export async function checkRestoredFiles(connectionString:string,store:ObjectStore,site?:RestoredSite) {
  const pool=new Pool({connectionString,max:1,onConnect:guardConnection,connectionTimeoutMillis:5000,statement_timeout:60_000});
  const db=new Kysely<unknown>({dialect:new PostgresDialect({pool})});
  try {return await verifyRestoredAssets(db,store,site);}
  finally {await db.destroy();}
}
