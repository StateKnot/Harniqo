import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AssignmentIdentity } from '../../control-plane/workbench-execution/index.ts';
import { ConnectorFiles } from './files.ts';
import { parseConnectorRequest } from '../../control-plane/workbench-connector/protocol.ts';

test('execution files resume, seal actual bytes, preserve assignment and freeze output bytes', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'harniqo-execution-files-')));
  try {
    const workspace = join(root, 'workspace'); const state = join(root, 'state');
    await mkdir(workspace, { mode: 0o700 }); await mkdir(state, { mode: 0o700 });
    const identity: AssignmentIdentity = {
      organizationId: randomUUID(), projectId: randomUUID(), principalId: randomUUID(), runId: randomUUID(), commandId: randomUUID(),
      attemptId: randomUUID(), workspaceId: randomUUID(), executionTargetId: randomUUID(), deploymentRevisionId: randomUUID(),
      configurationRevisionId: randomUUID(), inputSnapshotId: randomUUID(), budgetPolicyId: randomUUID(), runtimeInstanceId: randomUUID(),
      harnessReleaseId: randomUUID(), platformEpoch: randomUUID(), instanceGeneration: 1, leaseGeneration: 1, nativeSessionId: 'file-test',
    };
    const data = Buffer.from('immutable source bytes ✓');
    const metadata = { uploadId: randomUUID(), filename: '输入.txt', mediaType: 'text/plain', byteSize: data.length,
      sha256: createHash('sha256').update(data).digest('hex') };
    const manifest = { snapshotId: identity.inputSnapshotId, files: [metadata] };
    let files = new ConnectorFiles(workspace, state);
    assert.deepEqual(await files.prepare(identity, manifest), { files: [{ uploadId: metadata.uploadId, offset: 0 }] });
    assert.deepEqual(await files.write(identity, metadata.uploadId, 0, data.subarray(0, 7)), { offset: 7 });
    await assert.rejects(files.seal(identity, AbortSignal.timeout(1000)));
    files = new ConnectorFiles(workspace, state);
    assert.deepEqual(await files.prepare(identity, manifest), { files: [{ uploadId: metadata.uploadId, offset: 7 }] });
    await assert.rejects(files.prepare({ ...identity, inputSnapshotId: randomUUID() }, manifest));
    await assert.rejects(files.prepare(identity, { ...manifest, files: [{ ...metadata, sha256: 'a'.repeat(64) }] }));
    await files.write(identity, metadata.uploadId, 0, data.subarray(0, 7)); // Lost response replay.
    await files.write(identity, metadata.uploadId, 7, data.subarray(7));
    await files.seal(identity, AbortSignal.timeout(1000));
    await assert.rejects(files.write(identity, metadata.uploadId, 0, data));
    assert.match(await files.context(identity), new RegExp(identity.attemptId));
    const opencode = new ConnectorFiles(workspace, state, 'opencode');
    const context = await opencode.context(identity);
    assert.ok(context.includes('filePath=harniqo-run-' + identity.attemptId + '/inputs/' + metadata.uploadId));
    assert.ok(!context.includes(metadata.filename) && !context.includes(data.toString()));
    const octop = await new ConnectorFiles(workspace, state, 'octop').context(identity);
    assert.ok(octop.includes('file_path=/harniqo-run-' + identity.attemptId + '/inputs/' + metadata.uploadId));
    assert.ok(!octop.includes(metadata.filename) && !octop.includes(data.toString()));
    const run = join(workspace, 'harniqo-run-' + identity.attemptId);
    assert.deepEqual(await readFile(join(run, 'inputs', metadata.uploadId)), data);
    const output = { ...metadata, uploadId: randomUUID(), filename: 'result.txt' };
    await writeFile(join(run, 'outputs', output.uploadId + '.data'), data);
    await writeFile(join(run, 'outputs', output.uploadId + '.json'), JSON.stringify(output));
    assert.equal(await files.outputSize(identity), data.byteLength);
    assert.deepEqual(await files.collect(identity, AbortSignal.timeout(1000)), { files: [output] });
    await writeFile(join(run, 'outputs', output.uploadId + '.data'), 'later mutation');
    files = new ConnectorFiles(workspace, state);
    assert.deepEqual(await files.collect(identity, AbortSignal.timeout(1000)), { files: [output] });
    assert.equal((await files.readArtifact(identity, output.uploadId, 0)).data, data.toString('base64'));
    await assert.rejects(files.readArtifact({ ...identity, runId: randomUUID() }, output.uploadId, 0));
    const protectedFiles = new ConnectorFiles(workspace,state,'hermes',undefined,()=>['source bytes']);
    await assert.rejects(protectedFiles.readArtifact(identity,output.uploadId,12), {code:'access_denied'});
    const leak = {...identity,attemptId:randomUUID()};
    await files.prepare(leak,{snapshotId:leak.inputSnapshotId,files:[]});
    await files.seal(leak,AbortSignal.timeout(1000));
    const leaking = join(workspace,'harniqo-run-'+leak.attemptId,'outputs',output.uploadId);
    const bytes=Buffer.concat([Buffer.alloc(256*1024-6),Buffer.from('source bytes')]);
    const meta={...output,byteSize:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
    await writeFile(leaking+'.data',bytes);
    await writeFile(leaking+'.json',JSON.stringify(meta));
    await assert.rejects(protectedFiles.collect(leak,AbortSignal.timeout(1000)),{code:'access_denied'});
    assert.deepEqual(await readdir(join(state,'artifacts-'+leak.attemptId)),[]);
    assert.equal(await protectedFiles.cachedArtifacts(leak),undefined);
    await writeFile(leaking+'.json',JSON.stringify({...output,filename:'source bytes.txt'}));
    await writeFile(leaking+'.data',data);
    await assert.rejects(protectedFiles.collect(leak,AbortSignal.timeout(1000)),{code:'access_denied'});
    const safe=Buffer.from('clean');
    const cleaned={...output,byteSize:safe.length,sha256:createHash('sha256').update(safe).digest('hex')};
    await writeFile(leaking+'.data',safe);
    await writeFile(leaking+'.json',JSON.stringify(cleaned));
    assert.deepEqual(await protectedFiles.collect(leak,AbortSignal.timeout(1000)),{files:[cleaned]});
    const limited = {...identity,attemptId:randomUUID()};
    await files.prepare(limited,{snapshotId:limited.inputSnapshotId,files:[]});
    await files.seal(limited,AbortSignal.timeout(1000));
    const limitedOutputs = join(workspace,'harniqo-run-'+limited.attemptId,'outputs');
    await writeFile(join(limitedOutputs,output.uploadId+'.data'),data);
    await writeFile(join(limitedOutputs,output.uploadId+'.json'),JSON.stringify(output));
    assert.deepEqual(await files.collect(limited,AbortSignal.timeout(1000),data.byteLength-1),{files:[]});
    assert.deepEqual(await files.cachedArtifacts(limited),{files:[]});
    const unsafe = { version: 1, assignment: identity, operation: 'write_input', payload: { uploadId: '../secret', offset: 0, data: '' } };
    assert.throws(() => parseConnectorRequest(unsafe));
    await chmod(join(run, 'inputs', metadata.uploadId), 0o600);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('execution file materialization rejects symbolic workspace and hard-linked input', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'harniqo-file-boundary-')));
  try {
    const state = join(root, 'state'); await mkdir(state); const workspace = join(root, 'real'); await mkdir(workspace);
    await symlink(workspace, join(root, 'linked'));
    const identity = Object.fromEntries(['organizationId','projectId','principalId','runId','commandId','attemptId','workspaceId',
      'executionTargetId','deploymentRevisionId','configurationRevisionId','inputSnapshotId','budgetPolicyId','runtimeInstanceId','harnessReleaseId','platformEpoch'].map(k => [k, randomUUID()])) as unknown as AssignmentIdentity;
    Object.assign(identity, { instanceGeneration: 1, leaseGeneration: 1, nativeSessionId: 'boundary' });
    await assert.rejects(new ConnectorFiles(join(root, 'linked'), state).prepare(identity, { snapshotId: identity.inputSnapshotId, files: [] }));
    const file = { uploadId: randomUUID(), filename: 'file.txt', mediaType: 'text/plain', byteSize: 1,
      sha256: createHash('sha256').update('x').digest('hex') };
    const files = new ConnectorFiles(workspace, state);
    await files.prepare(identity, { snapshotId: identity.inputSnapshotId, files: [file] });
    const staged = join(workspace, 'harniqo-run-' + identity.attemptId, 'inputs', file.uploadId);
    await rm(staged); await writeFile(join(root, 'outside'), 'x'); await symlink(join(root, 'outside'), staged);
    await assert.rejects(files.write(identity, file.uploadId, 0, Buffer.from('x')));
    assert.equal(await readFile(join(root, 'outside'), 'utf8'), 'x');
    await rm(staged); await link(join(root, 'outside'), staged);
    await assert.rejects(files.seal(identity, AbortSignal.timeout(1000)));

  } finally { await rm(root, { recursive: true, force: true }); }
});
