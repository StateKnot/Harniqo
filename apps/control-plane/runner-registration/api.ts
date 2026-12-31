import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { validOutputApproval, validQuestion, type HermesQuestion, type HermesApproval } from '../../../packages/adapters/hermes/adapter.ts';
import { Readable } from 'node:stream';
import { type ObjectStore, ObjectStoreError } from '../workbench-assets/object-store.ts';
import { checkedBytes } from '../workbench-assets/store.ts';
import { matchesLog, type NativeLog, validNativeText, validToolId, validToolName } from '../workbench-connector/event-protocol.ts';
import {claimVerification,verificationMaterial,verificationArtifact,finishVerification} from './verification.ts';
import { assignmentArtifacts } from './artifacts.ts';
import { inputSuffix, validArtifacts, validManifest, type ExecutionFile, FILE_MAX_BYTES } from '../workbench-connector/file-protocol.ts';
import { TLSSocket } from 'node:tls';
import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import fastify from 'fastify';
import semver from 'semver';
import { acceptsComponent, acceptsExecution, supportedPlatform } from '../../../packages/contracts/compatibility.ts';
import type { Pool } from 'pg';
import { contractValidator } from '@harniqo/contracts/validation';
import type { PlatformMetadata } from '../workbench-routes.ts';
import { InvalidRunnerCsr } from './authority.ts';
import type { loadRunnerAuthority } from './authority.ts';
import { credential, handshake, heartbeat, revokeRunner } from './store.ts';
import { recordVmStop, type VmInterruption, type VmKeys, type VmStop } from './vm-authority.ts';
import { type Proof, commitRunnerEvents, acknowledgeRunnerStart, claimAssignment, completeAssignment, readAssignmentInput, renewAssignment } from './dispatch.ts';

type CertificateRequest = { request_id: string; csr_pem: string };
type Lease = { platform_epoch: string; lease_generation: number };
type LeaseRequest = { build_id: string; binding: Lease };
type Revoke = { organization_id: string; project_id: string; execution_target_id: string; pool_id: string; platform_epoch: string };
const certificateRequest = contractValidator<CertificateRequest>('RunnerCertificateRequest');
const certificateReceipt = contractValidator('RunnerCertificateReceipt');
const runnerHandshake = contractValidator<{ build_id: string; software_version: string; supported_contract_versions: string[] }>('RunnerHandshakeRequest');
const runnerHeartbeat = contractValidator<{ build_id: string; capacity: number }>('RunnerHeartbeat');
const runnerClaim = contractValidator<{ build_id: string; request_id: string; runtime_proofs?: Proof[] }>('RunnerClaimRequest');
const runnerLease = contractValidator<LeaseRequest>('RunnerLeaseRequest');
const runnerInput = contractValidator<LeaseRequest & {components: unknown}>('RunnerInputRequest');
const artifactDeclaration=contractValidator<LeaseRequest & {files:ExecutionFile[]}>('RunnerArtifactDeclaration');
const artifactReceipt=contractValidator('RunnerArtifactReceipt');
const runnerComplete = contractValidator<LeaseRequest & { result: Parameters<typeof completeAssignment>[7] }>('RunnerCompleteRequest');
const runnerStarted = contractValidator<LeaseRequest & { native_run_id: string; native_session_id: string }>('RunnerStartedRequest');
const questionRequest = contractValidator<LeaseRequest & {
  native_run_id: string; prompt?: HermesQuestion; received_command_id?: string;
}>('RunnerQuestionRequest');
const questionReceipt = contractValidator('RunnerQuestionReceipt');
const approvalRequest = contractValidator<LeaseRequest & {
  native_run_id: string; prompt?: HermesApproval; received_command_id?: string;
}>('RunnerApprovalRequest');
const approvalReceipt = contractValidator('RunnerApprovalReceipt');
const startedReceipt = contractValidator('RunnerStartedReceipt');
const terminalReceipt = contractValidator('RunnerTerminalReceipt');
const vmStopped = contractValidator<LeaseRequest & { proof: VmStop; abandon: boolean; interruption?: VmInterruption }>('RunnerVmStoppedRequest');
const vmStoppedReceipt = contractValidator('RunnerVmStoppedReceipt');
type ProgressEvent = {type:string;payload:{text?:string;tool_call_id?:string;tool_name?:string;subtask_id?:string;parameters_observed?:boolean;result_file_id?:string}};
const eventBatch = contractValidator<{events:ProgressEvent[];native_logs?:NativeLog[]}>('EventBatch');
const batchReceipt = contractValidator('EventBatchReceipt');
const validId = contractValidator<string>('Identifier');
type VerificationRead = {build_id:string};
const verificationClaim = contractValidator<VerificationRead & {request_id:string;resource_id:string}>('RunnerVerificationClaim');
const verificationRead = contractValidator<VerificationRead>('RunnerVerificationRead');
const verificationComplete = contractValidator<VerificationRead & {proof:VmStop;report:Parameters<typeof finishVerification>[3]}>('RunnerVerificationComplete');
const validVerificationLease = contractValidator('RunnerVerificationLease');
const validVerificationMaterial = contractValidator('RunnerVerificationMaterial');
const validAssignment = contractValidator('Assignment');
const validInput = contractValidator('RunnerAssignmentInput');
const validRevocation = contractValidator<Revoke>('RunnerRevocation');
const errors = {
  UNAUTHENTICATED: [401, 'Runner authentication is required.'], FORBIDDEN: [403, 'The credential has no current authorization.'],
  VALIDATION_FAILED: [400, 'The Runner request is invalid.'], VERSION_INCOMPATIBLE: [409, 'Check the Runner, execution agent and adapter versions before dispatch.'],
  IDEMPOTENCY_CONFLICT: [409, 'The request identity was used with different content.'],
  NOT_FOUND: [404, 'No matching Runner registration was found.'],
  STALE_LEASE: [409, 'The assignment lease is no longer current.'], QUOTA_EXCEEDED: [429, 'Runner service capacity is exhausted.'],
  UPSTREAM_UNAVAILABLE: [503, 'A required service is temporarily unavailable.'], INTERNAL_ERROR: [500, 'The service could not complete the request.'],
} as const;
type Code = keyof typeof errors;
class ApiError extends Error {
  code: Code;
  constructor(code: Code) { super(code); this.code = code; }
}
function fail(code: Code): never { throw new ApiError(code); }
function classify(error: unknown): Code {
  if (error instanceof ApiError) return error.code;
  if (error instanceof ObjectStoreError) return error.code==='invalid_object' ? 'VALIDATION_FAILED' : 'UPSTREAM_UNAVAILABLE';
  if (error instanceof InvalidRunnerCsr) return 'VALIDATION_FAILED';
  const code = (error as { code?: string })?.code;
  if (code === 'HQ108') return 'QUOTA_EXCEEDED';
  if (code === '42501' || code === '28000' || code === 'RUNNER_UNAUTHORIZED') return 'FORBIDDEN';
  if (code === '55000' || code === 'RUNNER_HANDSHAKE_REQUIRED') return 'VERSION_INCOMPATIBLE';
  if (code === 'HQ409' && error instanceof Error && error.message === 'request_id_conflict') return 'IDEMPOTENCY_CONFLICT';
  if (code === 'HQ409' || code === 'HQ410' || code === 'STALE_LEASE') return 'STALE_LEASE';
  if (code === 'IDEMPOTENCY_CONFLICT') return 'IDEMPOTENCY_CONFLICT';
  if (code === 'VALIDATION_FAILED' || code === '22023' || code === 'INVALID_CAPACITY' || code?.startsWith('FST_ERR_CTP_')) return 'VALIDATION_FAILED';
  if (code === 'VM_ISSUER_UNAVAILABLE') return 'UPSTREAM_UNAVAILABLE';
  if (['55P03', '57014', '57P01', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(code ?? '') || code?.startsWith('08')) return 'UPSTREAM_UNAVAILABLE';
  return 'INTERNAL_ERROR';
}
function peerFingerprint(socket: Socket) {
  if (!(socket instanceof TLSSocket)) fail('UNAUTHENTICATED');
  const peer = socket.getPeerX509Certificate();
  const now = Date.now();
  if (!socket.authorized || !peer || peer.validFromDate.getTime() > now || peer.validToDate.getTime() <= now) fail('UNAUTHENTICATED');
  return peer.fingerprint256.replaceAll(':', '').toLowerCase();
}
export function runnerPolicyId(platform: PlatformMetadata) {
  return createHash('sha256').update(JSON.stringify([platform.platform_id, platform.platform_epoch, platform.build_id,
  platform.software_version, platform.selected_contract_version, platform.minimum_component_versions.runner])).digest('hex');
}
type Options = {
  tls: { key: Buffer; cert: Buffer }; authority: Awaited<ReturnType<typeof loadRunnerAuthority>>; platform: PlatformMetadata; db: Pool;
  assets?: ObjectStore; vmKeys?: VmKeys; operator?: { ca: Buffer; cert: X509Certificate; db: Pool }; pollMs?: number;
};
export function createRunnerApi({ tls, authority, platform, db, operator, assets, vmKeys = new Map(), pollMs = 10000 }: Options) {
  if (!supportedPlatform(platform)
    || !semver.valid(platform.minimum_component_versions.runner)
    || !semver.valid(platform.minimum_component_versions.execution_agent)) throw new Error('invalid_runner_platform');
  const epoch = platform.platform_epoch, policy = runnerPolicyId(platform);
  const app = fastify({
    https: {
      ...tls, ca: operator ? [authority.ca, operator.ca] : authority.ca, requestCert: true,
      rejectUnauthorized: false, minVersion: 'TLSv1.2'
    }, bodyLimit: 256 * 1024, requestTimeout: 20000, connectionTimeout: 30000,
    keepAliveTimeout: 5000, logger: false
  });
  const operatorFingerprint = operator?.cert.fingerprint256.replaceAll(':', '').toLowerCase();
  const fingerprints = new WeakMap<object, string>();
  const peer = (request: object) => fingerprints.get(request) ?? fail('UNAUTHENTICATED');
  const id = (params: unknown, name = 'assignment_id') => {
    const value = (params as Record<string, unknown>)[name];
    return validId(value) ? value : fail('VALIDATION_FAILED');
  };
  app.setErrorHandler((error, _req, reply) => {
    const code = classify(error), [status, message] = errors[code];
    const retry = code === 'UPSTREAM_UNAVAILABLE' ? 'idempotent_transport' : code === 'STALE_LEASE' ? 'after_reconciliation' : 'never';
    return reply.code((error as { code?: string })?.code === 'HQ410' ? 410 : status).send({ code, request_id: randomUUID(), message, retry_class: retry });
  });
  const enrollUrl = '/runner/v1/enrollments', revokeUrl = '/runner/v1/registrations/:runner_id/revoke';
  app.addHook('onRequest', async (req, reply) => {
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
    if (req.routeOptions.url === enrollUrl) {
      if (!/^Bearer [A-Za-z0-9_-]{43}$/u.test(req.headers.authorization ?? '')) fail('UNAUTHENTICATED');
      return;
    }
    const fingerprint = peerFingerprint(req.raw.socket);
    if (req.routeOptions.url === revokeUrl ? fingerprint !== operatorFingerprint : fingerprint === operatorFingerprint) fail('FORBIDDEN');
    fingerprints.set(req, fingerprint);
  });
  async function issue(mode: 'enroll' | 'rotate', proof: string, body: unknown) {
    if (!certificateRequest(body)) fail('VALIDATION_FAILED');
    const receipt = await credential(db, mode, proof, epoch, body, id => authority.issue(id, body.csr_pem));
    if (!certificateReceipt(receipt)) fail('INTERNAL_ERROR');
    return receipt;
  }
  app.post(enrollUrl, { bodyLimit: 12288 }, req => issue('enroll', req.headers.authorization!.slice(7), req.body));
  app.post('/runner/v1/certificates::rotate', { bodyLimit: 12288 }, req => issue('rotate', peer(req), req.body));
  app.post('/runner/v1/handshakes', async req => {
    const body = req.body;
    if (!runnerHandshake(body) || !semver.valid(body.software_version)) fail('VALIDATION_FAILED');
    const compatible = acceptsComponent(platform,'runner',body.software_version,body.supported_contract_versions);
    await handshake(db, peer(req), epoch, body.build_id, policy, compatible);
    if (!compatible) fail('VERSION_INCOMPATIBLE');
    return platform;
  });
  app.post('/runner/v1/heartbeats', async (req, reply) => {
    const body = req.body;
    if (!runnerHeartbeat(body)) fail('VALIDATION_FAILED');
    await heartbeat(db, peer(req), epoch, body.build_id, policy, body.capacity);
    return reply.code(204).send();
  });
  app.post('/runner/v1/events::batch', {bodyLimit:512*1024}, async req=>{
    const body=req.body;
    if (!eventBatch(body) || !body.events.every(event=>event.type==='text.preview_delta'
      ? validNativeText(event.payload.text)
      : event.type==='subtask.updated' ? validToolName(event.payload.subtask_id)
      : validToolId(event.payload.tool_call_id) && (event.type==='tool.started'
        ? event.payload.parameters_observed===false && validToolName(event.payload.tool_name)
        : event.type==='tool.completed' && !event.payload.result_file_id))) fail('VALIDATION_FAILED');
    if (body.native_logs && (body.native_logs.length!==body.events.length ||
      !body.native_logs.every((log,i)=>matchesLog(log,body.events[i]!)))) fail('VALIDATION_FAILED');
    const receipt=await commitRunnerEvents(db,peer(req),epoch,policy,body);
    return batchReceipt(receipt) ? receipt : fail('INTERNAL_ERROR');
  });
  const grading = (req:object, build:string) => ({runner:db,fp:peer(req),epoch,build,policy});
  const verificationPath = '/runner/v1/verifications/:verification_attempt_id/';
  const verificationId = (params:unknown) => id(params,'verification_attempt_id');
  app.post('/runner/v1/verifications::claim', async (req,reply) => {
    const body=req.body;
    if (!verificationClaim(body)) fail('VALIDATION_FAILED');
    const lease=await claimVerification(grading(req,body.build_id),body.request_id,body.resource_id,vmKeys);
    if (!lease) return reply.code(204).send();
    return validVerificationLease(lease) ? lease : fail('INTERNAL_ERROR');
  });
  app.post(verificationPath+'material', async req => {
    if (!verificationRead(req.body)) fail('VALIDATION_FAILED');
    const material=await verificationMaterial(grading(req,req.body.build_id),verificationId(req.params));
    return validVerificationMaterial(material) ? material : fail('INTERNAL_ERROR');
  });
  app.post(verificationPath+'artifact', async (req,reply) => {
    if (!verificationRead(req.body)) fail('VALIDATION_FAILED');
    if (!assets) fail('UPSTREAM_UNAVAILABLE');
    const controller=new AbortController();
    reply.raw.once('close',()=>controller.abort());
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]);
    const stream=await verificationArtifact(grading(req,req.body.build_id),verificationId(req.params),assets,signal);
    return reply.type('application/octet-stream').send(Readable.from(stream,{objectMode:false,signal}));
  });
  app.post(verificationPath+'complete', {bodyLimit:32768}, async req => {
    const b=req.body;
    if (!verificationComplete(b)) fail('VALIDATION_FAILED');
    return finishVerification(grading(req,b.build_id),verificationId(req.params),b.proof,b.report,vmKeys);
  });
  let polling = 0;
  app.post('/runner/v1/assignments::claim', async (req, reply) => {
    const body = req.body;
    if (!runnerClaim(body)) fail('VALIDATION_FAILED');
    const proofs=assets ? body.runtime_proofs : body.runtime_proofs?.map(({file_protocol_version:_version,...proof})=>proof);
    if (polling >= 256) fail('QUOTA_EXCEEDED');
    const end = Date.now() + pollMs;
    polling++;
    try {
      for (; ;) {
        const assignment = await claimAssignment(db, peer(req), epoch, body.build_id, policy, body.request_id, proofs, vmKeys);
        if (assignment !== null) return validAssignment(assignment) ? assignment : fail('INTERNAL_ERROR');
        const left = end - Date.now();
        if (!body.runtime_proofs?.length || left <= 0 || reply.raw.destroyed) return reply.code(204).send();
        await delay(Math.min(left, 750));
      }
    } finally { polling--; }
  });
  const path = '/runner/v1/assignments/:assignment_id/';
  app.post(path + 'renew', async req => {
    if (!runnerLease(req.body)) fail('VALIDATION_FAILED');
    const assignment = await renewAssignment(db, peer(req), epoch, req.body.build_id, policy, id(req.params), req.body.binding, vmKeys);
    return validAssignment(assignment) ? assignment : fail('INTERNAL_ERROR');
  });
  function inputLease(body: unknown) {
    if (runnerLease(body)) fail('VERSION_INCOMPATIBLE');
    if (!runnerInput(body)) fail('VALIDATION_FAILED');
    if (!acceptsExecution(platform,body.components)) fail('VERSION_INCOMPATIBLE');
    return body;
  }
  app.post(path + 'input', async req => {
    const body=inputLease(req.body);
    const input = await readAssignmentInput(db, peer(req), epoch, body.build_id, policy, id(req.params), body.binding);
    if (input.files && (!assets || !validManifest({snapshotId:input.input_snapshot_id,files:input.files}))) fail('UPSTREAM_UNAVAILABLE');
    return validInput(input) ? input : fail('INTERNAL_ERROR');
  });
  app.post(path + 'input/:file_id', async (req,reply) => {
    const body=inputLease(req.body);
    if (!assets) fail('UPSTREAM_UNAVAILABLE');
    const lookup=()=>readAssignmentInput(db,peer(req),epoch,body.build_id,policy,id(req.params),body.binding,id(req.params,'file_id'));
    const row=await lookup();
    const start=req.headers['x-harniqo-input-offset'];
    if (start!==undefined && (typeof start!=='string'||!/^[1-9][0-9]{0,7}$/.test(start)||Number(start)>=row.byteSize))
      fail('VALIDATION_FAILED');
    const controller=new AbortController();
    reply.raw.once('close',()=>controller.abort());
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]);
    const source=await assets.get(row.key,signal);
    const stream=checkedBytes(source,{size_bytes:row.byteSize,sha256:row.sha256},signal,async()=>{
      const current=await lookup();
      if (current.key!==row.key || current.byteSize!==row.byteSize || current.sha256!==row.sha256) fail('FORBIDDEN');
    });
    // Chunked framing withholds the final HTTP terminator until checksum and
    // current assignment authority have both been rechecked.
    if (start!==undefined) reply.header('x-harniqo-input-offset',String(start));
    return reply.type('application/octet-stream').send(Readable.from(start===undefined ? stream : inputSuffix(stream,Number(start)),{objectMode:false,signal}));
  });
  app.post(path + 'artifacts', {bodyLimit:65536}, async req => {
    const b=req.body;
    if (!artifactDeclaration(b) || !validArtifacts(b.files) ||
        new Set(b.files.map(file=>file.filename)).size!==b.files.length) fail('VALIDATION_FAILED');
    if (!assets) fail('UPSTREAM_UNAVAILABLE');
    const receipt=await assignmentArtifacts(db,peer(req),epoch,b.build_id,policy,id(req.params),b.binding).declare(b.files);
    return artifactReceipt(receipt) ? receipt : fail('INTERNAL_ERROR');
  });
  app.register(async uploads=>{
    uploads.addContentTypeParser('application/octet-stream',(_req,payload,done)=>done(null,payload));
    uploads.post(path + 'artifacts/:file_id',{bodyLimit:FILE_MAX_BYTES},async(req,reply)=>{
      const headers=req.headers;
      const generation=headers['x-harniqo-lease-generation'];
      const lease={build_id:headers['x-harniqo-build-id'],binding:{
        platform_epoch:headers['x-harniqo-platform-epoch'],lease_generation:Number(generation)}};
      const size=Number(headers['content-length']);
      if (!runnerLease(lease) || String(lease.binding.lease_generation)!==generation ||
          headers['content-type']!=='application/octet-stream' || headers['content-encoding'] || headers['transfer-encoding'] ||
          !Number.isSafeInteger(size) || size<0 || size>FILE_MAX_BYTES) fail('VALIDATION_FAILED');
      if (!assets) fail('UPSTREAM_UNAVAILABLE');
      const controller=new AbortController();
      reply.raw.once('close',()=>controller.abort());
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(25000)]);
      await assignmentArtifacts(db,peer(req),epoch,lease.build_id,policy,id(req.params),lease.binding)
        .upload(assets,id(req.params,'file_id'),req.body as AsyncIterable<Uint8Array>,size,signal);
      return reply.code(204).send();
    });
  });
  app.post(path + 'question', { bodyLimit: 65536 }, async req => {
    const b = req.body;
    if (!questionRequest(b) || (b.prompt && !validQuestion(b.prompt))) fail('VALIDATION_FAILED');
    const { rows } = await db.query<{ receipt: unknown }>(
      'SELECT harniqo.runner_question($1,$2,$3,$4,$5,$6,$7,$8,$9) AS receipt',
      [peer(req), epoch, b.build_id, policy, id(req.params), JSON.stringify(b.binding), b.native_run_id,
        b.prompt ? JSON.stringify(b.prompt) : null, b.received_command_id ?? null]);
    const receipt = rows[0]?.receipt;
    return questionReceipt(receipt) ? receipt : fail('INTERNAL_ERROR');
  });
  app.post(path + 'approval', { bodyLimit: 8192 }, async req => {
    const b = req.body;
    if (!approvalRequest(b) || (b.prompt && !validOutputApproval(b.prompt))) fail('VALIDATION_FAILED');
    const { rows } = await db.query<{ receipt: unknown }>(
      'SELECT harniqo.runner_output($1,$2,$3,$4,$5,$6,$7,$8,$9) AS receipt',
      [peer(req), epoch, b.build_id, policy, id(req.params), JSON.stringify(b.binding), b.native_run_id,
        b.prompt ? JSON.stringify(b.prompt) : null, b.received_command_id ?? null]);
    const receipt = rows[0]?.receipt;
    return approvalReceipt(receipt) ? receipt : fail('INTERNAL_ERROR');
  });
  app.post(path + 'started', async req => {
    const b = req.body;
    if (!runnerStarted(b)) fail('VALIDATION_FAILED');
    const receipt = await acknowledgeRunnerStart(db, peer(req), epoch, b.build_id, policy, id(req.params), b.binding,
      { native_run_id: b.native_run_id, native_session_id: b.native_session_id });
    return startedReceipt(receipt) ? receipt : fail('INTERNAL_ERROR');
  });
  app.post(path + 'vm-stopped', async req => {
    const b = req.body;
    if (!vmStopped(b)) fail('VALIDATION_FAILED');
    const receipt = await recordVmStop(db, peer(req), epoch, b.build_id, policy, id(req.params), b.binding, b.proof, b.abandon, vmKeys, b.interruption);
    return vmStoppedReceipt(receipt) ? receipt : fail('INTERNAL_ERROR');
  });
  app.post(path + 'complete', { bodyLimit: 262144 * 6 + 8192 }, async req => {
    if (!runnerComplete(req.body)) fail('VALIDATION_FAILED');
    const receipt = await completeAssignment(db, peer(req), epoch, req.body.build_id, policy, id(req.params), req.body.binding, req.body.result);
    return terminalReceipt(receipt) ? receipt : fail('INTERNAL_ERROR');
  });
  app.post(revokeUrl, async (req, reply) => {
    const b = req.body;
    if (!operator) fail('FORBIDDEN');
    if (!validRevocation(b) || b.platform_epoch !== epoch) fail('VALIDATION_FAILED');
    const client = await operator.db.connect();
    try {
      const revoked = await revokeRunner(client, id(req.params, 'runner_id'), {
        organizationId: b.organization_id, projectId: b.project_id,
        executionTargetId: b.execution_target_id, poolId: b.pool_id, platformEpoch: epoch
      });
      if (!revoked) fail('NOT_FOUND');
    } finally { client.release(); }
    return reply.code(204).send();
  });
  return app;
}
