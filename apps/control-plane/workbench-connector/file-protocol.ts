export const HERMES_FILE_PROTOCOL_VERSION = 2;
export const FILE_CHUNK_BYTES = 256 * 1024;
export const FILE_MAX_BYTES = 64 * 1024 * 1024;
export const FILE_TOTAL_BYTES = 256 * 1024 * 1024;
export type ExecutionFile = { uploadId: string; filename: string; mediaType: string; byteSize: number; sha256: string };
export type InputManifest = { snapshotId: string; files: ExecutionFile[] };
export type FileProgress = { uploadId: string; offset: number };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
export function validFileLabel(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 510 && [...name].length <= 255
    && name.isWellFormed() && !/[\p{Cc}\p{Cf}\/\\:]/u.test(name) && !/[. ]$/u.test(name)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name);
}
export function validFile(value: unknown): value is ExecutionFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const f = value as Record<string, unknown>;
  return Object.keys(f).sort().join(',') === 'byteSize,filename,mediaType,sha256,uploadId'
    && typeof f.uploadId === 'string' && uuid.test(f.uploadId)
    && validFileLabel(f.filename)
    && typeof f.mediaType === 'string' && f.mediaType.length <= 128 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu.test(f.mediaType)
    && typeof f.byteSize === 'number' && Number.isSafeInteger(f.byteSize) && f.byteSize >= 0 && f.byteSize <= FILE_MAX_BYTES
    && typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/u.test(f.sha256);
}
export function validManifest(value: unknown): value is InputManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return Object.keys(m).sort().join(',') === 'files,snapshotId' && typeof m.snapshotId === 'string' && uuid.test(m.snapshotId)
    && Array.isArray(m.files) && m.files.length <= 16 && m.files.every(validFile)
    && new Set(m.files.map(f => f.uploadId)).size === m.files.length
    && m.files.reduce((n, f) => n + f.byteSize, 0) <= FILE_TOTAL_BYTES;
}
export function validArtifacts(value: unknown): value is ExecutionFile[] {
  return Array.isArray(value) && value.length <= 16 && value.every(validFile)
    && new Set(value.map(file => file.uploadId)).size === value.length
    && value.reduce((total, file) => total + file.byteSize, 0) <= FILE_TOTAL_BYTES;
}
export function artifactManifest(files: readonly ExecutionFile[]): string {
  return JSON.stringify([...files].sort((a, b) => a.uploadId.localeCompare(b.uploadId)).map(file =>
    [file.uploadId, file.filename, file.mediaType, file.byteSize, file.sha256]));
}
// Consume the entire checked source, including the prefix. The connector
// verifies the assembled snapshot again before exposing it to the Harness.
export async function* inputSuffix(source: AsyncIterable<Uint8Array>, offset: number) {
  for await (const chunk of source) {
    if (offset < chunk.byteLength) yield chunk.subarray(offset);
    offset = Math.max(0, offset - chunk.byteLength);
  }
}

export function validChunk(data: unknown): data is string {
  if (typeof data !== 'string' || data.length > Math.ceil(FILE_CHUNK_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data)) return false;
  const bytes = Buffer.from(data, 'base64');
  return bytes.length <= FILE_CHUNK_BYTES && bytes.toString('base64') === data;
}
export function validOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= FILE_MAX_BYTES;
}
