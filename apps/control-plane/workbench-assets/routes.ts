import {validTaskExportRequest} from '@harniqo/client/runtime';
import {checkMembership,inScope} from '../workbench-store/index.ts';
import {prepareTaskExport,taskArchive} from './task-export.ts';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { contractValidator } from '@harniqo/contracts/validation';
import { WorkbenchProblem } from '../workbench-routes.ts';
import type { Principal, ProjectPrincipal } from '../workbench-store/index.ts';
import type { ObjectStore } from './object-store.ts';
import { MAX_FILE_BYTES, checkedBytes, completeUpload, createInputSnapshot, listArtifacts, prepareUpload,
  listRunInputs, readRunInput, readArtifact, transferUpload, validIdentifier } from './store.ts';
import type { FileMetadata } from './store.ts';

type Params = Record<string, unknown>;
const projectRoute = '/v1/organizations/:organizationId/projects/:projectId';
const validateUpload = contractValidator<FileMetadata & { purpose: 'input' | 'artifact' }>('UploadRequest');
const validateComplete = contractValidator<{ sha256: string; size_bytes: number }>('UploadCompleteRequest');
const validateSnapshot = contractValidator<{ upload_ids: string[] }>('InputSnapshotRequest');
const responses = {
  PreparedUpload: contractValidator('PreparedUpload'),
  UploadCompleteResponse: contractValidator('UploadCompleteResponse'),
  InputSnapshotResponse: contractValidator('InputSnapshotResponse'),
  ArtifactList: contractValidator('ArtifactList'),
  RunInputs: contractValidator('RunInputs'),
};
function id(value: unknown): string {
  if (!validIdentifier(value)) throw new WorkbenchProblem('VALIDATION_FAILED');
  return value;
}
function scope(principal: Principal, params: Params): ProjectPrincipal {
  if (id(params.organizationId) !== principal.organizationId) throw new WorkbenchProblem('FORBIDDEN');
  return { ...principal, projectId: id(params.projectId) };
}
function key(request: FastifyRequest): string {
  const value = request.headers['idempotency-key'];
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{16,128}$/u.test(value)) throw new WorkbenchProblem('VALIDATION_FAILED');
  return value;
}
function send(reply: FastifyReply, definition: keyof typeof responses, value: unknown, status = 200) {
  if (!responses[definition](value)) throw new WorkbenchProblem('INTERNAL_ERROR');
  return reply.code(status).send(value);
}

/** Recheck even a stalled stream. Slow/failed authorization also closes the transfer. */
function transfer(request: FastifyRequest, reply: FastifyReply, authorize: () => Promise<void>, timeoutMs=120_000) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const deadline = setTimeout(abort, timeoutMs);
  deadline.unref();
  let checking = false;
  const recheck = setInterval(() => {
    if (checking || controller.signal.aborted) return;
    checking = true;
    let timeout: NodeJS.Timeout;
    const bounded = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new WorkbenchProblem('UPSTREAM_UNAVAILABLE')), 2000);
      timeout.unref();
    });
    void Promise.race([authorize(), bounded]).catch(abort).finally(() => {
      clearTimeout(timeout); checking = false;
    });
  }, 1000);
  recheck.unref();
  request.raw.once('aborted', abort);
  reply.raw.once('close', abort);
  return {
    signal: controller.signal,
    close() {
      clearTimeout(deadline); clearInterval(recheck);
      request.raw.removeListener('aborted', abort); reply.raw.removeListener('close', abort);
      controller.abort();
    },
  };
}

export function parseByteRange(value: string | undefined, size: number): { start: number; end: number } | null {
  if (value === undefined) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/u.exec(value);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return Number.isSafeInteger(suffix) && suffix > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

/** Hold the final output chunk until complete-object hash verification succeeds, also for Range. */
async function* sliceVerified(body: AsyncIterable<Uint8Array>, range: { start: number; end: number }) {
  let offset = 0;
  let tail: Uint8Array | undefined;
  for await (const chunk of body) {
    const start = Math.max(0, range.start - offset);
    const end = Math.min(chunk.byteLength, range.end - offset + 1);
    offset += chunk.byteLength;
    if (start < end) {
      if (tail) yield tail;
      tail = chunk.subarray(start, end);
    }
  }
  if (tail) yield tail;
}

export async function registerAssets(server: FastifyInstance, db: Kysely<unknown>, store: ObjectStore,
  principal: (request: FastifyRequest) => Promise<Principal>): Promise<void> {
  server.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
  server.post<{ Params: Params }>(projectRoute + '/uploads', { bodyLimit: 8192 }, async (request, reply) => {
    const who = scope(await principal(request), request.params);
    if (!validateUpload(request.body) || request.body.purpose !== 'input') throw new WorkbenchProblem('VALIDATION_FAILED');
    return send(reply, 'PreparedUpload', await prepareUpload(db, who, key(request), request.body), 201);
  });
  server.put<{ Params: Params }>('/v1/transfer/uploads/:uploadId/content', { bodyLimit: MAX_FILE_BYTES }, async (request, reply) => {
    const who = await principal(request);
    const length = request.headers['content-length'];
    if (typeof length !== 'string' || !/^(0|[1-9]\d{0,8})$/u.test(length) || Number(length) > MAX_FILE_BYTES
      || request.headers['transfer-encoding'] !== undefined || request.headers['content-encoding'] !== undefined
      || request.headers['content-type']?.toLowerCase() !== 'application/octet-stream'
      || !(request.body instanceof Readable)) throw new WorkbenchProblem('VALIDATION_FAILED');
    const uploadId = id(request.params.uploadId);
    const body = request.body;
    body.on('error', () => {});
    const active = transfer(request, reply, async () => {
      const current = await principal(request);
      if (current.organizationId !== who.organizationId || current.principalId !== who.principalId) throw new WorkbenchProblem('FORBIDDEN');
    });
    const stop = () => body.destroy(new WorkbenchProblem('UPSTREAM_UNAVAILABLE'));
    active.signal.addEventListener('abort', stop, { once: true });
    try {
      await transferUpload(db, store, who, uploadId, body, Number(length), active.signal);
      return reply.code(204).send();
    } finally {
      active.signal.removeEventListener('abort', stop); active.close();
      if (!body.readableEnded) {
        reply.header('connection', 'close');
        reply.raw.once('finish', () => body.destroy());
      }
    }
  });
  server.post<{ Params: Params }>(projectRoute + '/uploads/:uploadId/complete', { bodyLimit: 8192 }, async (request, reply) => {
    const who = scope(await principal(request), request.params);
    if (!validateComplete(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    const active = transfer(request, reply, async () => {
      const current = await principal(request);
      if (current.organizationId !== who.organizationId || current.principalId !== who.principalId) throw new WorkbenchProblem('FORBIDDEN');
    });
    try {
      return send(reply, 'UploadCompleteResponse', await completeUpload(db, store, who, id(request.params.uploadId), request.body, active.signal));
    } finally { active.close(); }
  });
  server.post<{ Params: Params }>(projectRoute + '/input-snapshots', { bodyLimit: 8192 }, async (request, reply) => {
    const who = scope(await principal(request), request.params);
    if (!validateSnapshot(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return send(reply, 'InputSnapshotResponse', await createInputSnapshot(db, who, key(request), request.body.upload_ids), 201);
  });
  server.post<{Params:Params;Querystring:Record<string,unknown>}>(projectRoute+'/runs/:runId/export',
    {bodyLimit:1024},async(request,reply)=>{
      if(!validTaskExportRequest(request.body)||Object.keys(request.query).length||request.headers.range!==undefined)
        throw new WorkbenchProblem('VALIDATION_FAILED');
      const who=scope(await principal(request),request.params);
      const anchor=id(request.params.runId);
      const review=key(request);
      const impact=await prepareTaskExport(db,who,anchor,review,request.body);
      const authorize=async()=>{
        const current=await principal(request);
        if(current.organizationId!==who.organizationId||current.principalId!==who.principalId)
          throw new WorkbenchProblem('FORBIDDEN');
        await inScope(db,who,tx=>checkMembership(tx,who,false));
      };
      await authorize();
      const active=transfer(request,reply,authorize,30*60_000);
      const stream=Readable.from(taskArchive(db,store,who,anchor,review,impact,active.signal,authorize),
        {objectMode:false,highWaterMark:65536,signal:active.signal});
      stream.once('close',active.close);
      reply.raw.once('finish',active.close);
      return reply.type('application/x-tar').header('content-disposition','attachment; filename="harniqo-tasks.tar"')
        .header('accept-ranges','none').header('x-content-type-options','nosniff').send(stream);
    });
  server.get<{ Params: Params }>(projectRoute + '/runs/:runId/artifacts', async (request, reply) => {
    const who = scope(await principal(request), request.params);
    return send(reply, 'ArtifactList', await listArtifacts(db, who, id(request.params.runId)));
  });
  server.get<{ Params: Params }>(projectRoute + '/artifacts/:artifactId/content', async (request, reply) => {
    const who = scope(await principal(request), request.params);
    const artifactId = id(request.params.artifactId);
    return download(request,reply,who,()=>readArtifact(db,who,artifactId));
  });
  const inputs=projectRoute+'/runs/:runId/inputs';
  server.get<{ Params:Params }>(inputs,async(request,reply)=>{
    const who=scope(await principal(request),request.params);
    return send(reply,'RunInputs',await listRunInputs(db,who,id(request.params.runId)));
  });
  server.get<{ Params:Params }>(inputs+'/:fileId/content',async(request,reply)=>{
    const who=scope(await principal(request),request.params);
    const runId=id(request.params.runId),fileId=id(request.params.fileId);
    return download(request,reply,who,()=>readRunInput(db,who,runId,fileId),'input.bin');
  });

  async function download(request:FastifyRequest,reply:FastifyReply,who:ProjectPrincipal,
    read:()=>Promise<FileMetadata & {object_key:string}>,fallback='artifact.bin') {
    const file=await read();
    const etag = `"${file.sha256}"`;
    const rangeHeader = request.headers['if-range'] !== undefined && request.headers['if-range'] !== etag
      ? undefined : request.headers.range;
    const range = parseByteRange(rangeHeader, file.size_bytes);
    reply.header('accept-ranges', 'bytes').header('etag', etag);
    if (!range) return reply.header('content-range', `bytes */${file.size_bytes}`).code(416).send();
    const authorize = async () => {
      const current = await principal(request);
      if (current.organizationId !== who.organizationId || current.principalId !== who.principalId) throw new WorkbenchProblem('FORBIDDEN');
      const latest=await read();
      if(latest.object_key!==file.object_key || latest.sha256!==file.sha256 || latest.size_bytes!==file.size_bytes)
        throw new WorkbenchProblem('FORBIDDEN');
    };
    const active = transfer(request, reply, authorize);
    try {
      const body = await store.get(file.object_key, active.signal);
      // Published bytes come from storage. A mismatch must not blame the
      // caller's download request or mark a partial Range response complete.
      const verified = checkedBytes(body, file, active.signal, authorize, 'UPSTREAM_UNAVAILABLE');
      const stream = Readable.from(sliceVerified(verified, range),
        { objectMode: false, highWaterMark: 64 * 1024, signal: active.signal });
      stream.once('close', () => active.close());
      reply.raw.once('finish', () => active.close());
      const filename = encodeURIComponent(file.filename).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
      reply.type('application/octet-stream').header('content-disposition', `attachment; filename="${fallback}"; filename*=UTF-8''${filename}`)
        .header('x-content-type-options', 'nosniff').header('content-length', range.end - range.start + 1);
      if (rangeHeader !== undefined) reply.code(206).header('content-range', `bytes ${range.start}-${range.end}/${file.size_bytes}`);
      return reply.send(stream);
    } catch (error) { active.close(); throw error; }
  }
}
