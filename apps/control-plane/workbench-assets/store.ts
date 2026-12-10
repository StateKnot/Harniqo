import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely, Transaction } from 'kysely';
import { RunStoreError } from '../workbench-store/index.ts';
import type { Principal, ProjectPrincipal } from '../workbench-store/index.ts';
import type { ObjectStore } from './object-store.ts';
import type { AssignmentIdentity, InputSnapshotLoader, ArtifactPublisher } from '../workbench-execution/index.ts';

type Db = Kysely<unknown>;
type Tx = Transaction<unknown>;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export type FileMetadata = { filename: string; media_type: string; size_bytes: number; sha256: string };
type Upload = FileMetadata & { id: string; project_id: string; state: string; request_hash: string;
  object_key: string | null; expires_at: Date; verified_at: Date | null; transfer_id: string | null; transfer_until: Date | null };
const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
export function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && idPattern.test(value);
}
export function checkFile(metadata: FileMetadata) {
  if (!metadata.filename || metadata.filename.length > 255 || /[/\\:\p{Cc}\p{Cf}]/u.test(metadata.filename)
    || /[. ]$/u.test(metadata.filename) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(metadata.filename)
    || !metadata.filename.isWellFormed() || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(metadata.media_type)
    || metadata.media_type.length > 128 || !Number.isSafeInteger(metadata.size_bytes)
    || metadata.size_bytes < 0 || metadata.size_bytes > MAX_FILE_BYTES
    || metadata.sha256.length !== 64 || !/^[a-f0-9]{64}$/u.test(metadata.sha256)) throw new RunStoreError('VALIDATION_FAILED');
}
function checkKey(key: string) {
  if (!/^[A-Za-z0-9._:-]{16,128}$/u.test(key)) throw new RunStoreError('VALIDATION_FAILED');
}
async function scoped<T>(db: Db, scope: Principal & { projectId?: string }, work: (tx: Tx) => Promise<T>) {
  return db.transaction().execute(async tx => {
    await sql`SELECT set_config('app.organization_id', ${scope.organizationId}, true),
      set_config('app.principal_id', ${scope.principalId}, true),
      set_config('app.project_id', ${scope.projectId ?? ''}, true)`.execute(tx);
    return work(tx);
  });
}
async function member(tx: Tx, scope: ProjectPrincipal, write: boolean) {
  const allowed = await sql`SELECT 1 FROM harniqo.project_memberships WHERE organization_id = ${scope.organizationId}
    AND project_id = ${scope.projectId} AND principal_id = ${scope.principalId}
    AND can_read AND (NOT ${write} OR can_submit)`.execute(tx);
  if (!allowed.rows.length) throw new RunStoreError('FORBIDDEN');
}
const uploadFields = sql`id, project_id, filename, media_type, size_bytes::float8 AS size_bytes, sha256,
  state, request_hash, object_key, expires_at, verified_at, transfer_id, transfer_until`;
async function upload(tx: Tx, who: Principal, id: string, lock = false): Promise<Upload> {
  const result = await sql<Upload>`SELECT ${uploadFields} FROM harniqo.workbench_uploads
    WHERE organization_id = ${who.organizationId} AND principal_id = ${who.principalId} AND id = ${id}
    ${lock ? sql`FOR UPDATE` : sql``}`.execute(tx);
  if (!result.rows[0]) throw new RunStoreError('NOT_FOUND');
  return result.rows[0];
}
function descriptor(row: FileMetadata & { id: string }) {
  return { file_object_id: row.id, sha256: row.sha256, size_bytes: row.size_bytes, media_type: row.media_type };
}
function prepared(row: Upload) {
  return { upload_id: row.id, upload_path: `/v1/transfer/uploads/${row.id}/content`,
    expires_at: row.expires_at.toISOString(), maximum_size_bytes: MAX_FILE_BYTES };
}
function objectKey(scope: ProjectPrincipal) {
  return `harniqo/${scope.organizationId}/${scope.projectId}/${scope.principalId}/${randomUUID()}`;
}
export async function prepareUpload(db: Db, scope: ProjectPrincipal, key: string, input: FileMetadata) {
  checkFile(input); checkKey(key);
  const digest = createHash('sha256').update(JSON.stringify([input.filename,input.media_type,input.size_bytes,input.sha256])).digest('hex');
  return scoped(db, scope, async tx => {
    await member(tx, scope, true);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(scope)}, 207))`.execute(tx);
    const existing = await sql<Upload>`SELECT ${uploadFields} FROM harniqo.workbench_uploads
      WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId}
      AND principal_id = ${scope.principalId} AND request_key = ${key}`.execute(tx);
    if (existing.rows[0]) {
      if (existing.rows[0].request_hash !== digest) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      if (existing.rows[0].expires_at.getTime() <= Date.now() && existing.rows[0].state !== 'ready') throw new RunStoreError('UPLOAD_EXPIRED');
      return prepared(existing.rows[0]);
    }
    const quota = await sql<{ bytes: string; pending: string }>`SELECT COALESCE(sum(size_bytes),0)::text AS bytes,
      count(*) FILTER (WHERE state <> 'ready')::text AS pending FROM harniqo.workbench_uploads
      WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId} AND principal_id = ${scope.principalId}
      AND (state = 'ready' OR expires_at > statement_timestamp())`.execute(tx);
    if (Number(quota.rows[0]!.bytes) + input.size_bytes > 1024 * 1024 * 1024 || Number(quota.rows[0]!.pending) >= 16) {
      throw new RunStoreError('QUOTA_EXCEEDED');
    }
    const result = await sql<Upload>`INSERT INTO harniqo.workbench_uploads
      (organization_id,project_id,principal_id,id,request_key,request_hash,filename,media_type,size_bytes,sha256,state,expires_at)
      VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},${randomUUID()},${key},${digest},
        ${input.filename},${input.media_type},${input.size_bytes},${input.sha256},'prepared',statement_timestamp()+interval '1 hour')
      RETURNING ${uploadFields}`.execute(tx);
    return prepared(result.rows[0]!);
  });
}

export async function* checkedBytes(body: AsyncIterable<Uint8Array>, file: Pick<FileMetadata,'size_bytes'|'sha256'>,
  signal: AbortSignal, authorize?: () => Promise<void>): AsyncGenerator<Uint8Array> {
  let bytes = 0;
  let lastCheck = 0;
  const hash = createHash('sha256');
  for await (const chunk of body) {
    signal.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || (bytes += chunk.byteLength) > file.size_bytes) throw new RunStoreError('VALIDATION_FAILED');
    if (authorize && Date.now() - lastCheck >= 1000) { await authorize(); lastCheck = Date.now(); }
    hash.update(chunk);
    yield chunk;
  }
  signal.throwIfAborted();
  if (bytes !== file.size_bytes || hash.digest('hex') !== file.sha256) throw new RunStoreError('VALIDATION_FAILED');
  if (authorize) await authorize();
}
export async function transferUpload(db: Db, store: ObjectStore, who: Principal, id: string,
  body: AsyncIterable<Uint8Array>, contentLength: number, signal: AbortSignal) {
  const claimed = await scoped(db, who, async tx => {
    const row = await upload(tx, who, id, true);
    const scope = { ...who, projectId: row.project_id };
    await member(tx, scope, true);
    if (contentLength !== row.size_bytes) throw new RunStoreError('VALIDATION_FAILED');
    if (row.state === 'ready') return { row, scope, claim: null };
    if (row.expires_at.getTime() <= Date.now()) throw new RunStoreError('UPLOAD_EXPIRED');
    if (row.state === 'uploaded') return { row, scope, claim: null };
    if (row.transfer_until && row.transfer_until.getTime() > Date.now()) throw new RunStoreError('UPSTREAM_UNAVAILABLE');
    const claim = { id: randomUUID(), key: objectKey(scope) };
    await sql`UPDATE harniqo.workbench_uploads SET state='uploading', transfer_id=${claim.id},
      transfer_until=statement_timestamp()+interval '3 minutes', object_key=${claim.key} WHERE id=${id}`.execute(tx);
    return { row, scope, claim };
  });
  const authorize = () => scoped(db, claimed.scope, async tx => {
    await member(tx, claimed.scope, true);
    if (claimed.claim) {
      const current = await upload(tx, who, id);
      if (current.expires_at.getTime() <= Date.now()) throw new RunStoreError('UPLOAD_EXPIRED');
      if (current.transfer_id !== claimed.claim.id || !current.transfer_until
        || current.transfer_until.getTime() <= Date.now()) throw new RunStoreError('ARTIFACT_NOT_READY');
    }
  });
  let producerError: unknown;
  const stream = (async function* () {
    try { yield* checkedBytes(body, claimed.row, signal, authorize); }
    catch (error) { producerError = error; throw error; }
  })();
  if (!claimed.claim) { for await (const _chunk of stream) { /* Verify same bytes on a lost-ACK replay. */ } return; }
  const claim = claimed.claim;
  let commitAttempted = false;
  try {
    await store.put(claim.key, stream, claimed.row.size_bytes, claimed.row.sha256, signal);
    commitAttempted = true;
    await scoped(db, claimed.scope, async tx => {
      await member(tx, claimed.scope, true);
      const result = await sql`UPDATE harniqo.workbench_uploads SET state='uploaded', transfer_id=NULL, transfer_until=NULL
        WHERE id=${id} AND transfer_id=${claim.id} AND transfer_until>statement_timestamp()
          AND expires_at>statement_timestamp() RETURNING id`.execute(tx);
      if (!result.rows.length) throw new RunStoreError((await upload(tx,who,id)).expires_at.getTime() <= Date.now()
        ? 'UPLOAD_EXPIRED' : 'ARTIFACT_NOT_READY');
    });
  } catch (error) {
    // A lost COMMIT response may already reference these bytes. Keep the object
    // until its authoritative database state can be reconciled.
    if (!commitAttempted) {
      await scoped(db, claimed.scope, tx => sql`UPDATE harniqo.workbench_uploads
        SET state='prepared',object_key=NULL,transfer_id=NULL,transfer_until=NULL WHERE id=${id} AND transfer_id=${claim.id}`.execute(tx)).catch(() => {});
      await store.remove(claim.key, AbortSignal.timeout(5000)).catch(() => {});
    }
    // Local validation/authorization failures belong to Assets; the SDK only
    // exposes sanitized transport failures and cannot classify this producer.
    throw producerError ?? error;
  }
}
export async function completeUpload(db: Db, store: ObjectStore, scope: ProjectPrincipal, id: string,
  expected: {sha256: string; size_bytes: number}, signal: AbortSignal) {
  const read = () => scoped(db, scope, async tx => {
    await member(tx, scope, true);
    const row = await upload(tx, scope, id);
    if (row.project_id !== scope.projectId) throw new RunStoreError('NOT_FOUND');
    if (row.sha256 !== expected.sha256 || row.size_bytes !== expected.size_bytes) throw new RunStoreError('VALIDATION_FAILED');
    if (row.state !== 'ready' && row.expires_at.getTime() <= Date.now()) throw new RunStoreError('UPLOAD_EXPIRED');
    if (!['uploaded','ready'].includes(row.state) || !row.object_key) throw new RunStoreError('ARTIFACT_NOT_READY');
    return row;
  });
  const row = await read();
  if (row.state !== 'ready') {
    const stream = await store.get(row.object_key!, signal);
    for await (const _chunk of checkedBytes(stream,row,signal,async () => { await read(); })) { /* Hash actual stored bytes. */ }
    await scoped(db, scope, async tx => {
      await member(tx, scope, true);
      const changed = await sql`UPDATE harniqo.workbench_uploads SET state='ready',verified_at=statement_timestamp()
        WHERE id=${id} AND object_key=${row.object_key} AND state='uploaded'
          AND expires_at>statement_timestamp() RETURNING id`.execute(tx);
      if (!changed.rows.length) {
        const current = await upload(tx,scope,id);
        if (current.state !== 'ready') throw new RunStoreError(current.expires_at.getTime() <= Date.now()
          ? 'UPLOAD_EXPIRED' : 'ARTIFACT_NOT_READY');
      }
    });
  }
  const ready = await read();
  return {upload_id:id,state:'ready',file:descriptor(ready),verified_at:ready.verified_at!.toISOString()};
}
async function snapshot(tx: Tx, scope: ProjectPrincipal, id: string) {
  const exists = await sql`SELECT 1 FROM harniqo.input_snapshots WHERE organization_id=${scope.organizationId}
    AND project_id=${scope.projectId} AND principal_id=${scope.principalId} AND id=${id}`.execute(tx);
  if (!exists.rows.length) throw new RunStoreError('NOT_FOUND');
  const result = await sql<Upload>`SELECT u.id,u.filename,u.media_type,u.size_bytes::float8 AS size_bytes,u.sha256,u.object_key,u.state
    FROM harniqo.input_snapshot_files f JOIN harniqo.workbench_uploads u ON
      (u.organization_id,u.project_id,u.principal_id,u.id)=(f.organization_id,f.project_id,f.principal_id,f.file_id)
    WHERE f.organization_id=${scope.organizationId} AND f.project_id=${scope.projectId}
      AND f.principal_id=${scope.principalId} AND f.snapshot_id=${id} ORDER BY f.ordinal`.execute(tx);
  if (result.rows.some(row=>row.state!=='ready')) throw new RunStoreError('ARTIFACT_NOT_READY');
  return result.rows;
}
export async function createInputSnapshot(db: Db, scope: ProjectPrincipal, key: string, ids: string[]) {
  checkKey(key);
  if (!Array.isArray(ids) || ids.length>16 || !ids.every(validIdentifier) || new Set(ids).size!==ids.length) throw new RunStoreError('VALIDATION_FAILED');
  const digest=createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  return scoped(db,scope,async tx=>{
    await member(tx,scope,true);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([scope,key])},208))`.execute(tx);
    const prior=await sql<{id:string;request_hash:string}>`SELECT id,request_hash FROM harniqo.input_snapshots
      WHERE organization_id=${scope.organizationId} AND project_id=${scope.projectId}
      AND principal_id=${scope.principalId} AND request_key=${key}`.execute(tx);
    let id=prior.rows[0]?.id;
    if (id && prior.rows[0]!.request_hash!==digest) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
    if (!id) {
      const rows:Upload[]=[];
      for (const fileId of ids) {
        const row=await upload(tx,scope,fileId);
        if(row.project_id!==scope.projectId) throw new RunStoreError('NOT_FOUND');
        if(row.state!=='ready') throw new RunStoreError(row.expires_at.getTime() <= Date.now() ? 'UPLOAD_EXPIRED' : 'ARTIFACT_NOT_READY');
        rows.push(row);
      }
      if(rows.reduce((n,r)=>n+r.size_bytes,0)>MAX_TOTAL_BYTES
        || new Set(rows.map(r=>r.filename.normalize('NFC').toLowerCase())).size!==rows.length) throw new RunStoreError('VALIDATION_FAILED');
      id=randomUUID();
      await sql`INSERT INTO harniqo.input_snapshots (organization_id,project_id,principal_id,id,request_key,request_hash)
        VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},${id},${key},${digest})`.execute(tx);
      for (const [ordinal,fileId] of ids.entries()) await sql`INSERT INTO harniqo.input_snapshot_files
        (organization_id,project_id,principal_id,snapshot_id,file_id,ordinal)
        VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},${id},${fileId},${ordinal})`.execute(tx);
    }
    return {id,files:(await snapshot(tx,scope,id)).map(r=>({...descriptor(r),filename:r.filename}))};
  });
}

async function assigned(tx: Tx, identity: AssignmentIdentity) {
  const found=await sql`SELECT 1 FROM harniqo.hermes_attempts a JOIN harniqo.runs r ON
      (r.organization_id,r.project_id,r.principal_id,r.id,r.active_attempt_id)=
      (a.organization_id,a.project_id,a.principal_id,a.run_id,a.attempt_id)
    JOIN harniqo.hermes_execution_bindings b ON
      (b.organization_id,b.project_id,b.principal_id,b.execution_target_id,b.deployment_revision_id,b.workspace_id,
        b.runtime_instance_id,b.harness_release_id,b.platform_epoch,b.instance_generation)=
      (a.organization_id,a.project_id,a.principal_id,a.execution_target_id,a.deployment_revision_id,a.workspace_id,
        a.runtime_instance_id,a.harness_release_id,a.platform_epoch,a.instance_generation)
    WHERE a.run_id=${identity.runId} AND a.attempt_id=${identity.attemptId} AND a.released_at IS NULL
      AND a.lease_generation=${identity.leaseGeneration} AND a.platform_epoch=${identity.platformEpoch}
      AND a.workspace_id=${identity.workspaceId} AND a.execution_target_id=${identity.executionTargetId}
      AND a.runtime_instance_id=${identity.runtimeInstanceId} AND a.harness_release_id=${identity.harnessReleaseId}
      AND a.deployment_revision_id=${identity.deploymentRevisionId} AND a.instance_generation=${identity.instanceGeneration}
      AND a.native_session_id=${identity.nativeSessionId} AND r.budget_policy_id=${identity.budgetPolicyId}
      AND EXISTS (SELECT 1 FROM harniqo.commands c WHERE c.resource_id=r.id AND c.id=${identity.commandId} AND c.operation='submit_run')
      AND r.input_snapshot_id=${identity.inputSnapshotId} AND r.configuration_revision_id=${identity.configurationRevisionId}
      AND r.state IN ('queued','provisioning','running','stopping','reconciling') AND b.enabled`.execute(tx);
  if(!found.rows.length) throw new RunStoreError('FORBIDDEN');
}
export function createInputSnapshotLoader(db:Db,store:ObjectStore):InputSnapshotLoader {
  return async (identity,signal)=>{
    signal.throwIfAborted();
    const authorize=()=>scoped(db,identity,tx=>assigned(tx,identity));
    const rows=await scoped(db,identity,async tx=>{await assigned(tx,identity);return snapshot(tx,identity,identity.inputSnapshotId);});
    return {snapshotId:identity.inputSnapshotId,files:rows.map(row=>({uploadId:row.id,filename:row.filename,
      mediaType:row.media_type,byteSize:row.size_bytes,sha256:row.sha256,
      async read(readSignal:AbortSignal) {await authorize();return checkedBytes(await store.get(row.object_key!,readSignal),row,readSignal,authorize);},
    }))};
  };
}

type ArtifactRow=FileMetadata & {id:string;run_id:string;attempt_id:string;object_key:string;published_at:Date};
const artifactFields=sql`id,run_id,attempt_id,filename,media_type,size_bytes::float8 AS size_bytes,sha256,object_key,published_at`;
export function createArtifactPublisher(db:Db,store:ObjectStore):ArtifactPublisher {
  return async (identity,artifacts,signal)=>{
    if(artifacts.length>16 || artifacts.reduce((n,a)=>n+a.byteSize,0)>MAX_TOTAL_BYTES) throw new RunStoreError('QUOTA_EXCEEDED');
    const authorize=()=>scoped(db,identity,tx=>assigned(tx,identity));
    for(const artifact of artifacts) {
      const file={filename:artifact.filename,media_type:artifact.mediaType,size_bytes:artifact.byteSize,sha256:artifact.sha256};
      checkFile(file);await authorize();
      const existing=await scoped(db,identity,tx=>sql<ArtifactRow>`SELECT ${artifactFields} FROM harniqo.workbench_artifacts
        WHERE run_id=${identity.runId} AND attempt_id=${identity.attemptId} AND filename=${file.filename}`.execute(tx));
      if(existing.rows[0]) {
        if(existing.rows[0].sha256!==file.sha256 || existing.rows[0].size_bytes!==file.size_bytes) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
        continue;
      }
      const key=objectKey(identity);
      let published=false;
      let commitAttempted=false;
      try {
        await store.put(key,checkedBytes(await artifact.read(signal),file,signal,authorize),file.size_bytes,file.sha256,signal);
        for await(const _chunk of checkedBytes(await store.get(key,signal),file,signal,authorize)) { /* Verify stored object. */ }
        commitAttempted=true;
        const inserted=await scoped(db,identity,async tx=>{
          await assigned(tx,identity);
          return sql`INSERT INTO harniqo.workbench_artifacts
            (organization_id,project_id,principal_id,id,run_id,attempt_id,filename,media_type,size_bytes,sha256,object_key)
            VALUES (${identity.organizationId},${identity.projectId},${identity.principalId},${randomUUID()},${identity.runId},
              ${identity.attemptId},${file.filename},${file.media_type},${file.size_bytes},${file.sha256},${key})
            ON CONFLICT (organization_id,project_id,principal_id,run_id,attempt_id,filename) DO NOTHING RETURNING id`.execute(tx);
        });
        published=inserted.rows.length>0;
        commitAttempted=false;
        if(!published) {
          const replay=await scoped(db,identity,tx=>sql<ArtifactRow>`SELECT ${artifactFields} FROM harniqo.workbench_artifacts
            WHERE run_id=${identity.runId} AND attempt_id=${identity.attemptId} AND filename=${file.filename}`.execute(tx));
          if(replay.rows[0]?.sha256!==file.sha256 || replay.rows[0]?.size_bytes!==file.size_bytes) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
        }
      } finally {if(!published && !commitAttempted) await store.remove(key,AbortSignal.timeout(5000)).catch(()=>{});}
    }
  };
}
export async function listArtifacts(db:Db,scope:ProjectPrincipal,runId:string) {
  return scoped(db,scope,async tx=>{
    await member(tx,scope,false);
    const run=await sql`SELECT 1 FROM harniqo.runs WHERE id=${runId} AND organization_id=${scope.organizationId}
      AND project_id=${scope.projectId} AND principal_id=${scope.principalId}`.execute(tx);
    if(!run.rows.length) throw new RunStoreError('NOT_FOUND');
    const rows=await sql<ArtifactRow>`SELECT ${artifactFields} FROM harniqo.workbench_artifacts WHERE run_id=${runId}
      AND organization_id=${scope.organizationId} AND project_id=${scope.projectId} AND principal_id=${scope.principalId}
      ORDER BY published_at,id LIMIT 16`.execute(tx);
    return {artifacts:rows.rows.map(row=>({id:row.id,scope:{organization_id:scope.organizationId,project_id:scope.projectId},
      owner:{kind:'agent_attempt',run_id:row.run_id,attempt_id:row.attempt_id},state:'ready',file:descriptor(row),display_name:row.filename,
      published_at:row.published_at.toISOString()}))};
  });
}
export function readArtifact(db:Db,scope:ProjectPrincipal,id:string) {
  return scoped(db,scope,async tx=>{
    await member(tx,scope,false);
    const rows=await sql<ArtifactRow>`SELECT ${artifactFields} FROM harniqo.workbench_artifacts WHERE id=${id}
      AND organization_id=${scope.organizationId} AND project_id=${scope.projectId} AND principal_id=${scope.principalId}`.execute(tx);
    if(!rows.rows[0]) throw new RunStoreError('NOT_FOUND');
    return rows.rows[0];
  });
}
