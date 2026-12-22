import { sql } from 'kysely';
import type { Kysely, Transaction } from 'kysely';
import type { ProjectPrincipal } from '../workbench-store/index.ts';
import type { ObjectStore } from './object-store.ts';

export type AssetLifecycleOptions = {
  apply?: boolean;
  batchSize?: number;
  maxDurationMs?: number;
  before?: Date;
  afterUploadId?: string;
  afterObjectId?: string;
};
type Tx = Transaction<unknown>;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

export async function requireAssetOwner(tx: Tx) {
  const result = await sql<{ allowed: boolean }>`SELECT current_user=pg_get_userbyid(c.relowner)
    AND NOT p.rolsuper AND NOT p.rolbypassrls AS allowed
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles p ON p.rolname=current_user
    WHERE n.nspname='harniqo' AND c.relname='workbench_objects'`.execute(tx);
  if (result.rows[0]?.allowed !== true) throw new Error('asset_lifecycle_owner_required');
}

/** Explicit, bounded operator operation. No bucket listing or unregistered key inference. */
export async function reconcileAssets(db: Kysely<unknown>, store: ObjectStore | undefined,
  scope: ProjectPrincipal, options: AssetLifecycleOptions = {}) {
  if (!scope) throw new Error('invalid_asset_lifecycle_options');
  return batch(db,store,scope,options);
}

// Missing arguments on the scoped CLI can never opt into site-wide maintenance.
export function sweepSite(db: Kysely<unknown>, store: ObjectStore, apply: boolean) {
  return batch(db,store,null,{apply,batchSize:50,maxDurationMs:20_000});
}

async function batch(db: Kysely<unknown>, store: ObjectStore | undefined,
  scope: ProjectPrincipal | null, options: AssetLifecycleOptions) {
  const { apply = false, batchSize = 25, maxDurationMs = 30_000, before, afterUploadId, afterObjectId } = options;
  if ((scope !== null && ![scope.organizationId,scope.projectId,scope.principalId].every(v=>typeof v==='string' && uuid.test(v)))
    || typeof apply !== 'boolean' || (apply && !store) || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100
    || !Number.isInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > 120_000
    || (before !== undefined && (!(before instanceof Date) || !Number.isFinite(before.getTime())))
    || [afterUploadId,afterObjectId].some(v=>v!==undefined && !uuid.test(v))) throw new Error('invalid_asset_lifecycle_options');
  const started = performance.now();
  const remaining = () => maxDurationMs - (performance.now() - started);
  const bounded = async <T>(fn: (tx: Tx) => Promise<T>) => {
    if (remaining() < 1) throw new Error('asset_lifecycle_deadline');
    return db.transaction().execute(async tx => {
      const timeout = Math.max(1,Math.min(3000,Math.floor(remaining())));
      await sql`SELECT set_config('statement_timeout',${String(timeout)},true),
        set_config('lock_timeout',${String(Math.min(1000,timeout))},true)`.execute(tx);
      return fn(tx);
    });
  };
  const cutoff = await bounded(async tx => {
    await requireAssetOwner(tx);
    const now = (await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(tx)).rows[0]!.now;
    if (before && before.getTime() > now.getTime()) throw new Error('asset_lifecycle_future_cutoff');
    return before ?? now;
  });
  const result = { apply, examinedUploads: 0, expiredUploads: 0, examinedObjects: 0, eligibleObjects: 0,
    deletedObjects: 0, failedDeletes: 0, skipped: 0, nextUploadId: afterUploadId ?? null as string | null,
    nextObjectId: afterObjectId ?? null as string | null, hasMore: false };

  // Lock the same upload row used by transfer, completion and snapshot publication.
  const expiredIds = await bounded(async tx => {
    const uploads = await sql<{ id: string }>`SELECT u.id FROM harniqo.workbench_uploads u
      WHERE ${scope ? sql`u.organization_id=${scope.organizationId} AND u.project_id=${scope.projectId}
        AND u.principal_id=${scope.principalId}` : sql`true`} AND u.state<>'expired' AND u.expires_at<=${cutoff}
        AND (u.transfer_until IS NULL OR u.transfer_until<=statement_timestamp())
        AND NOT EXISTS (SELECT 1 FROM harniqo.input_snapshot_files f WHERE
          (f.organization_id,f.project_id,f.principal_id,f.file_id)=(u.organization_id,u.project_id,u.principal_id,u.id))
        AND NOT EXISTS (SELECT 1 FROM harniqo.workbench_objects o WHERE
          (o.organization_id,o.project_id,o.principal_id,o.upload_id)=(u.organization_id,u.project_id,u.principal_id,u.id)
          AND o.writer_until>statement_timestamp() AND o.state='registered')
        ${afterUploadId ? sql`AND u.id>${afterUploadId}::uuid` : sql``}
      ORDER BY ${scope ? sql`u.id` : sql`u.expires_at,u.id`} LIMIT ${batchSize} FOR UPDATE OF u SKIP LOCKED`.execute(tx);
    const ids = uploads.rows.map(row=>row.id);
    result.examinedUploads = ids.length;
    result.nextUploadId = ids.at(-1) ?? result.nextUploadId;
    result.hasMore = ids.length === batchSize;
    if (apply && ids.length) {
      await sql`UPDATE harniqo.workbench_uploads SET state='expired',expired_at=statement_timestamp(),
        transfer_id=NULL,transfer_until=NULL,verified_at=NULL WHERE id=ANY(${ids}::uuid[])`.execute(tx);
      // Current and superseded keys are all durable. Preserve a live writer's
      // grace period even when its logical upload has reached TTL.
      await sql`UPDATE harniqo.workbench_objects SET gc_after=LEAST(gc_after,${cutoff})
        WHERE ${scope ? sql`organization_id=${scope.organizationId} AND project_id=${scope.projectId}
          AND principal_id=${scope.principalId}` : sql`true`} AND upload_id=ANY(${ids}::uuid[]) AND state='registered'`.execute(tx);
      result.expiredUploads = ids.length;
    }
    return ids;
  });

  // Dry-run includes the effect of its proposed expirations without persisting them.
  const ignoredUploads = apply ? [] : expiredIds;
  const eligible = sql`${scope ? sql`o.organization_id=${scope.organizationId} AND o.project_id=${scope.projectId}
    AND o.principal_id=${scope.principalId}` : sql`true`}
    AND ((o.state IN ('registered','deleting') AND (o.gc_after<=${cutoff} OR o.upload_id=ANY(${ignoredUploads}::uuid[])))
      OR (o.state='deleted' AND o.last_delete_at<=${cutoff}::timestamptz - interval '24 hours'))
    AND o.writer_until<=statement_timestamp() AND (o.claim_until IS NULL OR o.claim_until<=statement_timestamp())
    AND NOT EXISTS (SELECT 1 FROM harniqo.workbench_uploads u WHERE
      (u.organization_id,u.project_id,u.principal_id,u.object_key)=(o.organization_id,o.project_id,o.principal_id,o.object_key)
      AND u.state<>'expired' AND NOT u.id=ANY(${ignoredUploads}::uuid[]))
    AND NOT EXISTS (SELECT 1 FROM harniqo.workbench_artifacts a WHERE
      (a.organization_id,a.project_id,a.principal_id,a.object_key)=(o.organization_id,o.project_id,o.principal_id,o.object_key))
    AND NOT EXISTS (SELECT 1 FROM harniqo.hermes_attempts a WHERE o.purpose='artifact'
      AND (a.organization_id,a.project_id,a.principal_id,a.run_id,a.attempt_id)=
        (o.organization_id,o.project_id,o.principal_id,o.run_id,o.attempt_id) AND a.released_at IS NULL)`;
  if (remaining() < 100) { result.hasMore = true; return result; }
  const candidates = await bounded(tx=>sql<{ id: string }>`SELECT o.id FROM harniqo.workbench_objects o WHERE ${eligible}
    ${afterObjectId ? sql`AND o.id>${afterObjectId}::uuid` : sql``}
    ORDER BY ${scope ? sql`o.id` : sql`COALESCE(o.last_delete_at +
      CASE WHEN o.state='deleted' THEN interval '24 hours' ELSE interval '0' END,o.gc_after),o.id`} LIMIT ${batchSize}`.execute(tx));
  result.hasMore ||= candidates.rows.length === batchSize;
  for (const { id } of candidates.rows) {
    if (remaining() < 100) { result.hasMore = true; break; }
    result.examinedObjects++;
    const claimed = await bounded(async tx => {
      const candidate = await sql<{ object_key: string }>`SELECT o.object_key FROM harniqo.workbench_objects o
        WHERE o.id=${id} AND ${eligible} FOR UPDATE OF o SKIP LOCKED`.execute(tx);
      if (!candidate.rows[0]) return null;
      if (apply) await sql`UPDATE harniqo.workbench_objects SET state=CASE WHEN state='deleted' THEN 'deleted' ELSE 'deleting' END,
        delete_attempts=delete_attempts+1,
        last_delete_at=statement_timestamp() WHERE id=${id}`.execute(tx);
      return candidate.rows[0].object_key;
    });
    result.nextObjectId = id;
    if (!claimed) { result.skipped++; continue; }
    result.eligibleObjects++;
    if (!apply) continue;
    try {
      // Deleting is committed before S3. No future upload/snapshot/artifact can
      // adopt this key, even if DELETE succeeds but either ACK is lost.
      await store!.remove(claimed,AbortSignal.timeout(Math.max(1,Math.min(5000,Math.floor(remaining())))));
      const deleted = await bounded(tx=>sql`UPDATE harniqo.workbench_objects SET state='deleted',deleted_at=COALESCE(deleted_at,statement_timestamp())
        WHERE id=${id} AND state IN ('deleting','deleted') RETURNING id`.execute(tx));
      if (deleted.rows.length) result.deletedObjects++;
      else result.skipped++;
    } catch {
      // Keep the durable deleting tombstone. Repeating DELETE of the same
      // immutable key is safe, including a lost database completion ACK.
      result.failedDeletes++;
    }
  }
  return result;
}
