import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { getConstructionPlans } from 'pg-boss';
import { WORKBENCH_QUEUE_SCHEMA } from '../workbench-queue/index.ts';
import type { ProjectPrincipal } from '../workbench-store/index.ts';
import { RunStoreError } from '../workbench-store/index.ts';
import { validFile } from '../workbench-connector/file-protocol.ts';
import { checkFile, prepareUpload, transferUpload, completeUpload, createInputSnapshot, createArtifactPublisher, createInputSnapshotLoader } from './store.ts';
import type { AssignmentIdentity } from '../workbench-execution/index.ts';
import { ObjectStoreError } from './object-store.ts';
import type { ObjectStore } from './object-store.ts';
import { verifyRestoredAssets } from './recovery.ts';
import { reconcileAssets } from './lifecycle.ts';

test('asset and connector accept the same character count as Hermes output approval', () => {
  for (const [filename, allowed] of [['🚀'.repeat(251) + '.txt', true], ['🚀'.repeat(252) + '.txt', false],
    ['报告?.txt', true], ['\ud800', false], ['../report.txt', false]] as const) {
    const sha256 = 'a'.repeat(64);
    const check = () => checkFile({ filename, media_type: 'text/plain', size_bytes: 1, sha256 });
    if (allowed) assert.doesNotThrow(check);
    else assert.throws(check, RunStoreError);
    assert.equal(validFile({ filename, mediaType: 'text/plain', byteSize: 1, sha256, uploadId: randomUUID() }), allowed);
  }
});

function database(connectionString: string) {
  return new Kysely<unknown>({ dialect: new PostgresDialect({ pool: new Pool({
    connectionString, max: 3, connectionTimeoutMillis: 3000, statement_timeout: 8000,
  }) }) });
}
const bytes = Buffer.from('persistent exact input');
const metadata = {filename:'input.txt',media_type:'text/plain',size_bytes:bytes.length,
  sha256:createHash('sha256').update(bytes).digest('hex')};
const signal = () => AbortSignal.timeout(5000);
async function* content() { yield bytes; }

test('File lifecycle recovers uncertain uploads and reclaims only unreferenced expired bytes', {timeout:30_000}, async t => {
  const url = new URL(process.env.HARNIQO_TEST_POSTGRES_URL!);
  assert.equal(url.protocol,'postgresql:'); assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.pathname,'/harniqo_workbench_assets_test');
  const admin=database(url.href);
  const ownerUrl=new URL(url),controlUrl=new URL(url),workerUrl=new URL(url);
  ownerUrl.username='harniqo_migrator';ownerUrl.password=randomBytes(32).toString('hex');
  controlUrl.username='harniqo_control';controlUrl.password=randomBytes(32).toString('hex');
  workerUrl.username='harniqo_worker';workerUrl.password=randomBytes(32).toString('hex');
  const owner=database(ownerUrl.href), control=database(controlUrl.href), worker=database(workerUrl.href);
  const scope:ProjectPrincipal={organizationId:randomUUID(),projectId:randomUUID(),principalId:randomUUID()};
  const foreign={...scope,projectId:randomUUID()};
  const objects=new Map<string,Buffer>();
  let failDeleteAfterEffect=false, failPutAfterEffect=false, putCount=0, delayPut=false;
  let finishLatePut:(()=>void)|undefined;
  const removed:string[]=[];
  const store:ObjectStore={
    async put(key,body,size,hash,abort) {
      abort.throwIfAborted(); putCount++; const chunks:Uint8Array[]=[];
      for await(const chunk of body) chunks.push(chunk);
      const data=Buffer.concat(chunks);assert.equal(data.length,size);
      assert.equal(createHash('sha256').update(data).digest('hex'),hash);
      if(objects.has(key)) throw new ObjectStoreError('conflict');
      if(delayPut) {delayPut=false;finishLatePut=()=>objects.set(key,data);throw new ObjectStoreError('unavailable');}
      objects.set(key,data);
      if(failPutAfterEffect) {failPutAfterEffect=false;throw new ObjectStoreError('unavailable');}
    },
    async get(key,abort) {abort.throwIfAborted();const data=objects.get(key);if(!data)throw new ObjectStoreError('not_found');
      return (async function*(){yield data;})();},
    async remove(key,abort) {abort.throwIfAborted();objects.delete(key);removed.push(key);
      if(failDeleteAfterEffect){failDeleteAfterEffect=false;throw new ObjectStoreError('unavailable');}},
    close() {},
  };
  const upload=async(who=scope)=>{
    const key=randomUUID();const ticket=await prepareUpload(control,who,key,metadata);
    await transferUpload(control,store,who,ticket.upload_id,content(),bytes.length,signal());
    const ready=await completeUpload(control,store,who,ticket.upload_id,metadata,signal());
    return {key,ticket,ready};
  };
  const expire=async(id:string)=>{
    await sql`UPDATE harniqo.workbench_uploads SET expires_at=now()-interval '1 hour',transfer_until=NULL WHERE id=${id}`.execute(owner);
    await sql`UPDATE harniqo.workbench_objects SET writer_until=now()-interval '1 hour',gc_after=now()-interval '1 hour'
      WHERE upload_id=${id}`.execute(owner);
  };
  try {
    for(const role of [ownerUrl,controlUrl,workerUrl]) await sql`CREATE ROLE ${sql.id(role.username)} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${sql.lit(role.password)}`.execute(admin);
    await sql`GRANT CREATE ON DATABASE harniqo_workbench_assets_test TO harniqo_migrator`.execute(admin);
    await sql.raw(getConstructionPlans(WORKBENCH_QUEUE_SCHEMA)).execute(owner);
    for(const path of ['../workbench-store/001-first-run.sql','../workbench-access/002-external-identities.sql',
      '../workbench-queue/003-workbench-queue.sql','../workbench-execution/004-hermes-execution.sql',
      '../workbench-execution/005-runtime-readiness.sql','../workbench-store/006-session-run-history.sql',
      '../workbench-store/007-run-stop.sql','../workbench-store/008-event-retention.sql',
      '../workbench-store/009-files.sql','../workbench-store/010-object-lifecycle.sql',
      '../workbench-store/011-artifact-publication-claims.sql']) {
      await owner.transaction().execute(async tx=>sql.raw(await readFile(new URL(path,import.meta.url),'utf8')).execute(tx));
    }
    for(const who of [scope,foreign]) await sql`INSERT INTO harniqo.project_memberships VALUES
      (${who.organizationId},${who.projectId},${who.principalId},true,true)`.execute(owner);
    await t.test('dry run is read-only; referenced and other-project content survives expired-upload cleanup',async()=>{
      const unused=await upload(); const used=await upload(); const other=await upload(foreign);
      const snapshotKey=randomUUID();
      const frozen=await createInputSnapshot(control,scope,snapshotKey,[used.ticket.upload_id]);
      await expire(unused.ticket.upload_id);await expire(used.ticket.upload_id);await expire(other.ticket.upload_id);
      const preview=await reconcileAssets(owner,undefined,scope);
      assert.equal(preview.apply,false);assert.equal(objects.size,3);assert.deepEqual(removed,[]);
      const result=await reconcileAssets(owner,store,scope,{apply:true});
      assert.equal(result.expiredUploads,1);assert.equal(result.deletedObjects,1);assert.equal(objects.size,2);
      await assert.rejects(prepareUpload(control,scope,unused.key,metadata),{code:'UPLOAD_EXPIRED'});
      await assert.rejects(createInputSnapshot(control,scope,randomUUID(),[unused.ticket.upload_id]),{code:'UPLOAD_EXPIRED'});
      assert.deepEqual(await createInputSnapshot(control,scope,snapshotKey,[used.ticket.upload_id]),frozen);
      assert.equal((await completeUpload(control,store,foreign,other.ticket.upload_id,metadata,signal())).state,'ready');
      await assert.rejects(reconcileAssets(control,store,scope,{apply:true}));
      assert.equal(objects.size,2);
    });
    await t.test('a missing delete response remains retryable without reviving an expired upload',async()=>{
      const file=await upload();await expire(file.ticket.upload_id);failDeleteAfterEffect=true;
      const first=await reconcileAssets(owner,store,scope,{apply:true});
      assert.equal(first.failedDeletes,1);
      await assert.rejects(prepareUpload(control,scope,file.key,metadata),{code:'UPLOAD_EXPIRED'});
      const retry=await reconcileAssets(owner,store,scope,{apply:true});
      assert.equal(retry.failedDeletes,0);assert.equal(retry.deletedObjects,1);
      assert.equal(objects.size,2);
    });
    await t.test('the same upload recovers storage ACK loss and DB rollback without another PUT',async()=>{
      for(const failure of ['storage_ack','database_rollback']) {
        const key=randomUUID();const ticket=await prepareUpload(control,scope,key,metadata);
        const before=putCount;
        if(failure==='storage_ack') failPutAfterEffect=true;
        else {
          await sql`CREATE FUNCTION harniqo.reject_uploaded_fixture() RETURNS trigger LANGUAGE plpgsql AS $body$
            BEGIN IF NEW.state='uploaded' THEN RAISE EXCEPTION 'uploaded publication failure'; END IF;RETURN NEW;END $body$`.execute(owner);
          await sql`CREATE TRIGGER reject_uploaded_fixture BEFORE UPDATE ON harniqo.workbench_uploads
            FOR EACH ROW EXECUTE FUNCTION harniqo.reject_uploaded_fixture()`.execute(owner);
        }
        await assert.rejects(transferUpload(control,store,scope,ticket.upload_id,content(),bytes.length,signal()));
        assert.equal(putCount,before+1);
        if(failure==='database_rollback') {
          await sql`DROP TRIGGER reject_uploaded_fixture ON harniqo.workbench_uploads`.execute(owner);
          await sql`DROP FUNCTION harniqo.reject_uploaded_fixture()`.execute(owner);
        }
        await transferUpload(control,store,scope,ticket.upload_id,content(),bytes.length,signal());
        assert.equal(putCount,before+1,'retry verifies the original stored object instead of rewriting it');
        assert.equal((await completeUpload(control,store,scope,ticket.upload_id,metadata,signal())).state,'ready');
        await expire(ticket.upload_id);
        assert.equal((await reconcileAssets(owner,store,scope,{apply:true})).deletedObjects,1);
      }
    });
    await t.test('an active object writer is skipped even after the logical upload TTL',async()=>{
      const before=objects.size;
      const file=await upload();
      await sql`UPDATE harniqo.workbench_uploads SET expires_at=now()-interval '1 hour' WHERE id=${file.ticket.upload_id}`.execute(owner);
      const result=await reconcileAssets(owner,store,scope,{apply:true});
      assert.equal(result.expiredUploads,0);assert.equal(result.deletedObjects,0);assert.equal(objects.size,before+1);
      await expire(file.ticket.upload_id);
      assert.equal((await reconcileAssets(owner,store,scope,{apply:true})).deletedObjects,1);
      assert.equal(objects.size,before);
    });
    await t.test('a bounded sweep advances both cursors and never accepts a future cutoff',async()=>{
      const before=objects.size;
      for(let n=0;n<3;n++) {const file=await upload();await expire(file.ticket.upload_id);}
      await assert.rejects(reconcileAssets(owner,store,scope,{apply:true,before:new Date(Date.now()+60_000)}),/future_cutoff/u);
      let nextUpload:string|undefined,nextObject:string|undefined,deleted=0,passes=0;
      for(;;) {
        const result=await reconcileAssets(owner,store,scope,{apply:true,batchSize:1,
          ...(nextUpload?{afterUploadId:nextUpload}:{}),...(nextObject?{afterObjectId:nextObject}:{})});
        assert.ok(result.examinedUploads<=1 && result.examinedObjects<=1);
        deleted+=result.deletedObjects;passes++;
        nextUpload=result.nextUploadId??undefined;nextObject=result.nextObjectId??undefined;
        assert.ok(passes<10);
        if(!result.hasMore)break;
      }
      // A newly expired object can sort before this pass's object cursor. A fresh
      // bounded pass is required; cursor continuation is not a global snapshot.
      deleted+=(await reconcileAssets(owner,store,scope,{apply:true})).deletedObjects;
      assert.equal(deleted,3);assert.equal(objects.size,before);
    });
    await t.test('late storage completion is removed by a later exact tombstone sweep',async()=>{
      const before=objects.size;
      const ticket=await prepareUpload(control,scope,randomUUID(),metadata);
      delayPut=true;
      await assert.rejects(transferUpload(control,store,scope,ticket.upload_id,content(),bytes.length,signal()));
      assert.ok(finishLatePut);
      await expire(ticket.upload_id);
      assert.equal((await reconcileAssets(owner,store,scope,{apply:true})).deletedObjects,1);
      finishLatePut();finishLatePut=undefined;
      assert.equal(objects.size,before+1,'client timeout did not prove the S3 server stopped its PUT');
      await sql`UPDATE harniqo.workbench_objects SET last_delete_at=now()-interval '25 hours'
        WHERE upload_id=${ticket.upload_id}`.execute(owner);
      assert.equal((await reconcileAssets(owner,store,scope,{apply:true})).deletedObjects,1);
      assert.equal(objects.size,before);
      await assert.rejects(createInputSnapshot(control,scope,randomUUID(),[ticket.upload_id]),{code:'UPLOAD_EXPIRED'});
    });
    await t.test('corrupted stored bytes cannot become ready and can later be reclaimed',async()=>{
      const before=objects.size;
      const ticket=await prepareUpload(control,scope,randomUUID(),metadata);
      const prior=new Set(objects.keys());
      await transferUpload(control,store,scope,ticket.upload_id,content(),bytes.length,signal());
      const key=[...objects.keys()].find(key=>!prior.has(key))!;
      assert.ok(key);objects.set(key,Buffer.alloc(bytes.length,7));
      await assert.rejects(completeUpload(control,store,scope,ticket.upload_id,metadata,signal()),{code:'VALIDATION_FAILED'});
      await assert.rejects(createInputSnapshot(control,scope,randomUUID(),[ticket.upload_id]),{code:'ARTIFACT_NOT_READY'});
      await expire(ticket.upload_id);
      assert.equal((await reconcileAssets(owner,store,scope,{apply:true})).deletedObjects,1);
      assert.equal(objects.size,before);
    });
    await t.test('an expired artifact claim is adopted without another PUT and fences its former publisher',async()=>{
      const identity:AssignmentIdentity={...scope,runId:randomUUID(),commandId:randomUUID(),attemptId:randomUUID(),
        workspaceId:randomUUID(),executionTargetId:randomUUID(),deploymentRevisionId:randomUUID(),
        configurationRevisionId:randomUUID(),inputSnapshotId:randomUUID(),budgetPolicyId:randomUUID(),
        runtimeInstanceId:randomUUID(),harnessReleaseId:randomUUID(),platformEpoch:randomUUID(),
        instanceGeneration:1,leaseGeneration:1,nativeSessionId:'session_'+randomUUID()};
      const sessionId=randomUUID();
      await owner.transaction().execute(async tx=>{
        await sql`INSERT INTO harniqo.input_snapshots (organization_id,project_id,principal_id,id)
          VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},${identity.inputSnapshotId})`.execute(tx);
        await sql`INSERT INTO harniqo.run_targets
          (organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,deployment_name,
            deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id)
          VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},${sessionId},${identity.workspaceId},
            ${randomUUID()},'artifact recovery',${identity.deploymentRevisionId},${identity.configurationRevisionId},
            ${identity.inputSnapshotId},${identity.budgetPolicyId},${identity.executionTargetId})`.execute(tx);
        await sql`INSERT INTO harniqo.runs
          (organization_id,project_id,principal_id,id,session_id,workspace_id,deployment_revision_id,
            configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,required_capabilities,
            prompt,state,revision,last_seq,active_attempt_id,accepted_at)
          VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},${identity.runId},${sessionId},
            ${identity.workspaceId},${identity.deploymentRevisionId},${identity.configurationRevisionId},
            ${identity.inputSnapshotId},${identity.budgetPolicyId},${identity.executionTargetId},ARRAY[]::text[],
            'collect existing output','reconciling',1,1,${identity.attemptId},now())`.execute(tx);
        await sql`INSERT INTO harniqo.commands VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},
          ${identity.commandId},'submit_run',${randomUUID()},${'a'.repeat(64)},'applied',${identity.runId},now())`.execute(tx);
        await sql`INSERT INTO harniqo.hermes_execution_bindings VALUES
          (${scope.organizationId},${scope.projectId},${scope.principalId},${identity.executionTargetId},
            ${identity.deploymentRevisionId},${identity.workspaceId},${identity.runtimeInstanceId},${identity.harnessReleaseId},
            ${identity.platformEpoch},${identity.instanceGeneration},false,NULL)`.execute(tx);
        await sql`INSERT INTO harniqo.hermes_attempts
          (organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,execution_target_id,
            deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,
            lease_generation,native_session_id,native_run_id,start_authorized_at)
          VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},${identity.runId},${identity.attemptId},
            ${identity.workspaceId},${identity.executionTargetId},${identity.deploymentRevisionId},${identity.runtimeInstanceId},
            ${identity.harnessReleaseId},${identity.platformEpoch},${identity.instanceGeneration},${identity.leaseGeneration},
            ${identity.nativeSessionId},${'run_'+'a'.repeat(32)},now()-interval '5 minutes')`.execute(tx);
      });
      const artifact={uploadId:randomUUID(),filename:'recovered.txt',mediaType:'text/plain',byteSize:bytes.length,
        sha256:metadata.sha256,async read(){return content();}};
      await assert.rejects(createInputSnapshotLoader(worker,store)(identity,signal()),{code:'FORBIDDEN'});
      const oldReached=Promise.withResolvers<void>(),newReached=Promise.withResolvers<void>();
      const oldResume=Promise.withResolvers<void>(),newResume=Promise.withResolvers<void>();
      let gets=0;
      const delayed:ObjectStore={...store,async get(key,abort){
        const ordinal=++gets;
        if(ordinal===1){oldReached.resolve();await oldResume.promise;}
        if(ordinal===2){newReached.resolve();await newResume.promise;}
        return store.get(key,abort);
      }};
      const publish=createArtifactPublisher(worker,delayed);
      const before=putCount;
      const oldResult=publish(identity,[artifact],signal()).then(()=>undefined,error=>error as Error);
      let replacement:Promise<void>|undefined;
      try {
        await Promise.race([oldReached.promise,oldResult.then(error=>{if(error)throw error;})]);
        const first=(await sql<{writer_token:string;claim_until:Date;writer_until:Date}>`
          SELECT writer_token,claim_until,writer_until FROM harniqo.workbench_objects
          WHERE attempt_id=${identity.attemptId}`.execute(owner)).rows[0]!;
        assert.ok(first.claim_until.getTime()>Date.now() && first.claim_until.getTime()<=Date.now()+60_000);
        assert.ok(first.writer_until.getTime()>Date.now()+10*60_000,'short claim does not shorten object GC protection');
        await assert.rejects(publish(identity,[artifact],signal()),{code:'UPSTREAM_UNAVAILABLE'});
        await assert.rejects(publish({...identity,projectId:foreign.projectId},[artifact],signal()),{code:'FORBIDDEN'});
        assert.equal(putCount,before+1);
        // Advance only the durable claim deadline: the 15-minute GC grace remains live.
        await sql`UPDATE harniqo.workbench_objects SET claim_until=now()-interval '1 second'
          WHERE attempt_id=${identity.attemptId}`.execute(owner);
        replacement=publish(identity,[artifact],signal());
        await Promise.race([newReached.promise,replacement]);
        const adopted=(await sql<{writer_token:string}>`SELECT writer_token FROM harniqo.workbench_objects
          WHERE attempt_id=${identity.attemptId}`.execute(owner)).rows[0]!.writer_token;
        assert.notEqual(adopted,first.writer_token);
        oldResume.resolve();
        const superseded=await oldResult;
        assert.ok(superseded instanceof RunStoreError);
        assert.equal(superseded.code,'ARTIFACT_NOT_READY');
        const afterOld=(await sql<{writer_token:string;claim_until:Date}>`SELECT writer_token,claim_until
          FROM harniqo.workbench_objects WHERE attempt_id=${identity.attemptId}`.execute(owner)).rows[0]!;
        assert.equal(afterOld.writer_token,adopted,'old finally cannot clear the replacement claim');
        assert.ok(afterOld.claim_until.getTime()>Date.now());
        assert.equal((await sql`SELECT id FROM harniqo.workbench_artifacts WHERE attempt_id=${identity.attemptId}`.execute(owner)).rows.length,0);
        newResume.resolve();await replacement;
        assert.equal(putCount,before+1,'takeover reads the persisted object rather than uploading it again');
        const published=(await sql<{writer_token:string|null;claim_until:Date|null;sha256:string}>`
          SELECT o.writer_token,o.claim_until,a.sha256 FROM harniqo.workbench_objects o
          JOIN harniqo.workbench_artifacts a ON a.object_key=o.object_key
          WHERE a.attempt_id=${identity.attemptId}`.execute(owner)).rows;
        assert.equal(published.length,1);assert.equal(published[0]!.sha256,metadata.sha256);
        assert.equal(published[0]!.writer_token,null);assert.equal(published[0]!.claim_until,null);
      } finally {
        oldResume.resolve();newResume.resolve();await oldResult;
        if(replacement)await replacement.catch(()=>{});
      }
    });
    await t.test('restored input and artifact bytes must match the published references across projects',async()=>{
      await assert.rejects(verifyRestoredAssets(control,store),/asset_lifecycle_owner_required/);
      const keys = await sql<{object_key:string;kind:string}>`
        SELECT object_key,'input' AS kind FROM harniqo.workbench_uploads WHERE state='ready'
        UNION ALL SELECT object_key,'artifact' FROM harniqo.workbench_artifacts`.execute(owner);
      const expected = {inputs:keys.rows.filter(r=>r.kind==='input').length,artifacts:1,
        bytes:String(keys.rows.length*bytes.length)};
      assert.ok(expected.inputs>=2);
      const before = {writes:putCount,deletes:removed.length};
      assert.deepEqual(await verifyRestoredAssets(owner,store),expected);
      for (const kind of ['input','artifact']) {
        const key=keys.rows.find(r=>r.kind===kind)!.object_key;
        const original=objects.get(key)!;
        objects.delete(key);
        await assert.rejects(verifyRestoredAssets(owner,store),/restored_object_missing/);
        objects.set(key,Buffer.alloc(original.length,9));
        await assert.rejects(verifyRestoredAssets(owner,store),/restored_object_corrupt/);
        objects.set(key,original);
      }
      const key=keys.rows[0]!.object_key;
      await assert.rejects(sql`UPDATE harniqo.workbench_objects SET sha256=repeat('1',64)
        WHERE object_key=${key}`.execute(owner),/immutable_object_identity/);
      const offline={...store,async get(){throw new ObjectStoreError('unavailable');}};
      await assert.rejects(verifyRestoredAssets(owner,offline),/restored_object_unavailable/);
      assert.deepEqual(await verifyRestoredAssets(owner,store),expected);
      assert.deepEqual({writes:putCount,deletes:removed.length},before);
    });
  } finally {await control.destroy();await worker.destroy();await owner.destroy();await admin.destroy();}
});
