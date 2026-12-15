import { FILE_CHUNK_BYTES } from '../workbench-connector/file-protocol.ts';
import type { AssignmentIdentity, AuthorizedExecution, InputSnapshotLoader } from './index.ts';

export async function prepareInputs(identity: AssignmentIdentity, execution: AuthorizedExecution, load: InputSnapshotLoader, signal: AbortSignal) {
  const snapshot = await load(identity, signal);
  if (snapshot.snapshotId !== identity.inputSnapshotId) throw new Error('execution_inputs_unavailable');
  if (!execution.files) { if (snapshot.files.length) throw new Error('execution_inputs_unavailable'); return; }
  const manifest = { snapshotId: snapshot.snapshotId, files: snapshot.files.map(({ read: _read, ...file }) => file) };
  const progress = await execution.files.prepare(manifest, signal);
  if (progress.files.length !== snapshot.files.length || new Set(progress.files.map(f => f.uploadId)).size !== snapshot.files.length) throw new Error('execution_input_identity_mismatch');
  for (const file of snapshot.files) {
    let offset = progress.files.find(f => f.uploadId === file.uploadId)?.offset;
    if (offset === undefined || offset > file.byteSize) throw new Error('execution_input_offset_mismatch');
    if (offset === file.byteSize) continue;
    let read = 0;
    for await (const raw of await file.read(signal)) {
      signal.throwIfAborted();
      const data = Buffer.from(raw); const start = Math.max(0, offset - read); read += data.length;
      if (read > file.byteSize) throw new Error('execution_input_size_mismatch');
      for (let index = start; index < data.length; index += FILE_CHUNK_BYTES) {
        const chunk = data.subarray(index, index + FILE_CHUNK_BYTES);
        const receipt = await execution.files.write(file.uploadId, offset, chunk.toString('base64'), signal);
        if (receipt.offset !== offset + chunk.length) throw new Error('execution_input_offset_mismatch');
        offset = receipt.offset;
      }
    }
    if (offset !== file.byteSize) throw new Error('execution_input_size_mismatch');
  }
  await execution.files.seal(signal);
}
