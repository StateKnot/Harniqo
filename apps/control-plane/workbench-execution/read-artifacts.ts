import type { AuthorizedExecution, ExecutionArtifact } from './index.ts';
import type { ExecutionFile } from '../workbench-connector/file-protocol.ts';

export function readableArtifacts(remote: NonNullable<AuthorizedExecution['files']>, files: ExecutionFile[]): ExecutionArtifact[] {
  return files.map(file => ({ ...file, async read(readSignal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    return (async function* () {
      let offset = 0;
      while (offset < file.byteSize) {
        readSignal.throwIfAborted();
        const chunk = Buffer.from((await remote.readArtifact(file.uploadId, offset, readSignal)).data, 'base64');
        if (!chunk.length || offset + chunk.length > file.byteSize) throw new Error('execution_output_size_mismatch');
        offset += chunk.length; yield chunk;
      }
    })();
  } }));
}
