import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AssignmentIdentity } from '../../control-plane/workbench-execution/index.ts';
import { ConnectorFiles } from './files.ts';

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'harniqo-file-lifecycle-')));
  const state = join(root, 'state'); const workspace = join(root, 'workspace');
  await mkdir(state, { mode: 0o700 }); await mkdir(workspace, { mode: 0o700 });
  const identity = Object.fromEntries(['organizationId', 'projectId', 'principalId', 'runId', 'commandId', 'attemptId',
    'workspaceId', 'executionTargetId', 'deploymentRevisionId', 'configurationRevisionId', 'inputSnapshotId',
    'budgetPolicyId', 'runtimeInstanceId', 'harnessReleaseId', 'platformEpoch'].map(key => [key, randomUUID()])) as unknown as AssignmentIdentity;
  Object.assign(identity, { instanceGeneration: 1, leaseGeneration: 1, nativeSessionId: 'files-lifecycle' });
  const bytes = Buffer.from('published immutable output');
  const input = { uploadId: randomUUID(), filename: 'input.txt', mediaType: 'text/plain', byteSize: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') };
  const artifact = { ...input, uploadId: randomUUID(), filename: 'result.txt' };
  const manifest = { snapshotId: identity.inputSnapshotId, files: [input] };
  const files = new ConnectorFiles(workspace, state);
  await files.prepare(identity, manifest); await files.write(identity, input.uploadId, 0, bytes);
  await files.seal(identity, AbortSignal.timeout(1000));
  const run = join(workspace, 'harniqo-run-' + identity.attemptId);
  const data = join(run, 'outputs', artifact.uploadId + '.data');
  await writeFile(data, bytes); await writeFile(join(run, 'outputs', artifact.uploadId + '.json'), JSON.stringify(artifact));
  await files.collect(identity, AbortSignal.timeout(1000));
  return { root, workspace, state, identity, bytes, input, artifact, manifest, files, run, data,
    spool: join(state, 'artifacts-' + identity.attemptId),
    receipt: join(state, 'files-' + identity.attemptId + '.json'),
    proof: { nativeRunId: 'run_' + 'a'.repeat(32), writerExited: true as const } };
}

test('file ACK binds exact frozen bytes and cannot reclaim without durable writer proof', async () => {
  const f = await fixture(); const signal = AbortSignal.timeout(2000);
  try {
    assert.equal(await f.files.reclaim(f.identity, f.proof, signal), false, 'stop alone is not publication');
    await assert.rejects(f.files.acknowledge(f.identity, [{ ...f.artifact, sha256: '0'.repeat(64) }]), { code: 'identity_mismatch' });
    await assert.rejects(f.files.acknowledge({ ...f.identity, runId: randomUUID() }, [f.artifact]), { code: 'access_denied' });
    await f.files.acknowledge(f.identity, [f.artifact]);
    assert.equal(await f.files.reclaim(f.identity, undefined, signal), false, 'ACK alone is not stop proof');
    await access(f.run); await access(f.spool);
    const reopened = new ConnectorFiles(f.workspace, f.state);
    assert.equal(await reopened.reclaim(f.identity, f.proof, signal), true);
    await assert.rejects(access(f.run), { code: 'ENOENT' }); await assert.rejects(access(f.spool), { code: 'ENOENT' });
    assert.equal(JSON.parse(await readFile(f.receipt, 'utf8')).reclamation, 'complete');
    assert.deepEqual(await reopened.cachedArtifacts(f.identity), { files: [f.artifact] });
    await reopened.acknowledge(f.identity, [f.artifact]);
    await assert.rejects(reopened.prepare(f.identity, f.manifest), { code: 'access_denied' });
    await assert.rejects(reopened.readArtifact(f.identity, f.artifact.uploadId, 0), { code: 'access_denied' });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('partial reclamation resumes after reopen and preserves another active attempt pointer', async () => {
  const f = await fixture(); const signal = AbortSignal.timeout(2000);
  try {
    await f.files.acknowledge(f.identity, [f.artifact]);
    // Fault snapshot after the durable pending tombstone and first unlinks.
    const receipt = JSON.parse(await readFile(f.receipt, 'utf8'));
    await writeFile(f.receipt, JSON.stringify({ ...receipt, reclamation: 'pending' }));
    await unlink(join(f.run, 'inputs', f.input.uploadId));
    await unlink(join(f.run, 'outputs', f.artifact.uploadId + '.json'));
    const active = join(f.workspace, 'harniqo-active-attempt.json');
    const nextAttemptId = randomUUID(); await chmod(active, 0o600);
    await writeFile(active, JSON.stringify({ attemptId: nextAttemptId })); await chmod(active, 0o444);
    const reopened = new ConnectorFiles(f.workspace, f.state);
    await assert.rejects(reopened.prepare(f.identity, f.manifest));
    assert.equal(await reopened.reclaim(f.identity, f.proof, signal), true);
    assert.equal(JSON.parse(await readFile(active, 'utf8')).attemptId, nextAttemptId);
    assert.equal(await reopened.reclaim(f.identity, f.proof, signal), true);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('changed unpublished output and symbolic directories prevent deletion of all attempt data', async () => {
  const f = await fixture(); const signal = AbortSignal.timeout(2000);
  try {
    await f.files.acknowledge(f.identity, [f.artifact]);
    await writeFile(f.data, 'unpublished newer output');
    await assert.rejects(f.files.reclaim(f.identity, f.proof, signal));
    await access(join(f.run, 'inputs', f.input.uploadId)); await access(f.spool);
    await writeFile(f.data, f.bytes);
    const outside = join(f.root, 'unrelated'); await mkdir(outside); await writeFile(join(outside, 'keep'), 'user data');
    const foreign = join(f.run, 'outputs', randomUUID() + '.data'); await symlink(outside, foreign);
    await assert.rejects(f.files.reclaim(f.identity, f.proof, signal));
    assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'user data');
    await access(join(f.run, 'inputs', f.input.uploadId)); await unlink(foreign);
    assert.equal(await f.files.reclaim(f.identity, f.proof, signal), true);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('the model refusal marker only classifies its own sealed Hermes attempt',async()=>{
  const f=await fixture();
  try {
    const path=join(f.workspace,'harniqo-model-rejection.json');
    assert.equal(await f.files.modelRejected(f.identity),false);
    await writeFile(path,JSON.stringify({attemptId:randomUUID()}));
    assert.equal(await f.files.modelRejected(f.identity),false);
    await writeFile(path,JSON.stringify({attemptId:f.identity.attemptId}));
    assert.equal(await f.files.modelRejected(f.identity),true);
    assert.equal(await new ConnectorFiles(f.workspace,f.state,'openclaw').modelRejected(f.identity),false);
  } finally {await rm(f.root,{recursive:true,force:true});}
});

test('response label requires private Hermes home, matching model, sealed attempt and intact receipt',async()=>{
  const f=await fixture();
  try {
    const home=join(f.root,'home');
    await mkdir(home,{mode:0o700});
    const path=join(home,'harniqo-response-model.json');
    const source={home,expected:'gateway-group'};
    const write=(attemptId:string,model=source.expected)=>writeFile(path,JSON.stringify({attemptId,model}),{mode:0o600});
    const read=()=>f.files.responseModel(f.identity,source);
    assert.equal(await read(),undefined);
    await write(randomUUID());
    assert.equal(await read(),undefined);
    await write(f.identity.attemptId,'other');
    assert.equal(await read(),undefined);
    await write(f.identity.attemptId);
    assert.equal(await read(),'gateway-group');
    assert.equal(await f.files.responseModel({...f.identity,nativeSessionId:'wrong'},source),undefined);
    assert.equal(await new ConnectorFiles(f.workspace,f.state,'openclaw').responseModel(f.identity,source),undefined);
    await chmod(path,0o644);
    assert.equal(await read(),undefined);
    await unlink(path);
    const fake=join(f.workspace,'harniqo-response-model.json');
    await writeFile(fake,JSON.stringify({attemptId:f.identity.attemptId,model:source.expected}),{mode:0o600});
    assert.equal(await f.files.responseModel(f.identity,{...source,home:f.workspace}),undefined);
    await symlink(fake,path);
    assert.equal(await read(),undefined);
  } finally {await rm(f.root,{recursive:true,force:true});}
});
