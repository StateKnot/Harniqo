import { isPluginHarness, type HarnessId } from '../../../packages/client/harness-id.ts';
import { containsSecret, CredentialOutput, protectPage, type OutputSecrets } from './output-credentials.ts';
import { ConnectorFiles, hermesFileContext } from './files.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import release from '../../../package.json' with { type: 'json' };
import { createServer } from 'node:https';
import type { Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TLSSocket } from 'node:tls';
import { HermesAdapterError, NativeFault, type HermesAdapter, type HermesRun } from '../../../packages/adapters/hermes/adapter.ts';
import {
  HERMES_CONNECTOR_MAX_BYTES, connectorPaths, HermesConnectorError,
  parseAssignmentIdentity, parseConnectorRequest, parseConnectorResponse,
} from '../../control-plane/workbench-connector/protocol.ts';
import type {
  ConnectorRequest, ConnectorTerminalProof,
} from '../../control-plane/workbench-connector/protocol.ts';
import type { AssignmentIdentity } from '../../control-plane/workbench-execution/index.ts';
import { HERMES_FILE_PROTOCOL_VERSION } from '../../control-plane/workbench-connector/file-protocol.ts';
import { ConnectorJournal, type ConnectorRecord } from './journal.ts';
import { HERMES_EVENT_PROTOCOL_VERSION } from '../../control-plane/workbench-connector/event-protocol.ts';
import { readNativeEventPage } from './events.ts';

export { initializeConnectorState } from './journal.ts';
export { createDockerHermesAuthority } from './docker-authority.ts';
export type { DockerHermesAuthorityOptions } from './docker-authority.ts';

export type ConnectorBinding = Omit<AssignmentIdentity,
  'runId' | 'commandId' | 'attemptId' | 'leaseGeneration' | 'nativeSessionId' | 'inputSnapshotId'> & { inputSnapshotId?: string };

export type ConnectorAuthority = {
  configurationDigest?(signal: AbortSignal): Promise<string | undefined>;
  ready?(signal: AbortSignal): Promise<boolean>;
  authorize(assignment: Readonly<AssignmentIdentity>, signal: AbortSignal,
    wasCancelled?: (prior: AssignmentIdentity) => boolean): Promise<{ expiresAt: number } | null>;
  // Existing writer only. May neither allocate a grant nor start a container.
  authorizeInteraction?(assignment: Readonly<AssignmentIdentity>, signal: AbortSignal): Promise<{ expiresAt: number } | null>;
  // Control-plane stop authority only. It must never allocate or restart a runtime.
  deadlineStopped?(assignment: Readonly<AssignmentIdentity>, signal: AbortSignal): Promise<boolean>;
  authorizeStop(assignment: Readonly<AssignmentIdentity>, signal: AbortSignal): Promise<{ expiresAt: number } | null>;
  retireUnstarted?(assignment: Readonly<AssignmentIdentity>, signal: AbortSignal): Promise<boolean>;
  hasNativeSession(assignment: Readonly<AssignmentIdentity>, signal: AbortSignal): Promise<boolean>;
  confirmTerminal(assignment: Readonly<AssignmentIdentity>, nativeRunId: string, signal: AbortSignal):
    Promise<ConnectorTerminalProof | null>;
  requestStop(assignment: Readonly<AssignmentIdentity>, nativeRunId: string, signal: AbortSignal, naturalTerminal?: boolean):
    Promise<ConnectorTerminalProof | null>;
};

export type HermesConnectorOptions = {
  harness?: HarnessId;
  tls: { key: string | Buffer; cert: string | Buffer; ca: string | Buffer };
  controllerFingerprint256: string;
  binding: ConnectorBinding;
  stateDirectory: string;
  workspaceDirectory?: string;
  responseSource?: () => Promise<{home: string; expected: string} | undefined>;
  maxOutputBytes?: number;
  outputSecrets?: OutputSecrets;
  hermes: {readonly outputApproval?:boolean;readonly nativeSessionId?:string;
    recoverStart?:import('../../../packages/adapters/openclaw/adapter.ts').OpenClawAdapter['recoverStart'];
    approvedFile?:import('../../../packages/adapters/openclaw/adapter.ts').OpenClawAdapter['approvedFile']} & Pick<HermesAdapter, 'attach' | 'start' | 'inspect' | 'readReply'> & Partial<Pick<HermesAdapter, 'verifyHistory' | 'acknowledgeInterruption' | 'followEvents' | 'respondApproval' | 'answerQuestion'>>;
  authority: ConnectorAuthority;
};

export type HermesConnector = { server: Server; close(): Promise<void> };

function retainTerminalMetering(previous: HermesRun | undefined, next: HermesRun): HermesRun {
  const terminal = ['completed', 'failed', 'cancelled', 'interrupted'];
  if (!previous || !terminal.includes(previous.status) || !terminal.includes(next.status)
    || previous.nativeRunId !== next.nativeRunId || previous.nativeSessionId !== next.nativeSessionId) return next;
  const tokens = previous.tokens || next.tokens ? { ...previous.tokens, ...next.tokens } : undefined;
  for (const key of ['input', 'output', 'total'] as const) {
    if (previous.tokens?.[key] !== undefined && next.tokens?.[key] !== undefined && previous.tokens[key] !== next.tokens[key]) {
      throw new HermesConnectorError('invalid_response');
    }
  }
  return { ...next, ...(!next.model && previous.model ? { model: previous.model } : {}), ...(tokens ? { tokens } : {}) };
}

async function jsonRequest(request: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/iu.test(String(request.headers['content-type'] ?? ''))
    || request.headers['content-encoding'] !== undefined
    || Number(request.headers['content-length']) > HERMES_CONNECTOR_MAX_BYTES) {
    throw new HermesConnectorError('invalid_request');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const item of request) {
    const chunk = Buffer.isBuffer(item) ? item : Buffer.from(item);
    size += chunk.byteLength;
    if (size > HERMES_CONNECTOR_MAX_BYTES) throw new HermesConnectorError('invalid_request');
    chunks.push(chunk);
  }
  if (!request.complete) throw new HermesConnectorError('invalid_request');
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw new HermesConnectorError('invalid_request'); }
}

function startDigest(input: Extract<ConnectorRequest,{operation:'start'}>['payload']) {
  return createHash('sha256').update(JSON.stringify([input.nativeSessionId,input.text,input.idempotencyKey])).digest('hex');
}

function fingerprint(value: string): string {
  const result = value.replaceAll(':', '').toUpperCase();
  if (!/^[A-F0-9]{64}$/u.test(result)) throw new HermesConnectorError('invalid_configuration');
  return result;
}

function response(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed) return;
  const content = JSON.stringify(value);
  if (Buffer.byteLength(content) > HERMES_CONNECTOR_MAX_BYTES) throw new HermesConnectorError('invalid_response');
  response.writeHead(status, {
    'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(content),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'close',
  });
  response.end(content);
}

export function openHermesConnector(options: HermesConnectorOptions): HermesConnector {
  if (typeof options.authority?.authorizeStop !== 'function' || typeof options.authority?.requestStop !== 'function') {
    throw new HermesConnectorError('invalid_configuration');
  }
  const pin = fingerprint(options.controllerFingerprint256);
  const binding = Object.freeze({ ...options.binding });
  const knownIds = {
    ...binding,
    inputSnapshotId: binding.inputSnapshotId ?? '00000000-0000-4000-8000-000000000004',
    runId: '00000000-0000-4000-8000-000000000001',
    commandId: '00000000-0000-4000-8000-000000000002',
    attemptId: '00000000-0000-4000-8000-000000000003',
    leaseGeneration: 1, nativeSessionId: 'configuration-validation',
  };
  const validBinding = parseAssignmentIdentity(knownIds);
  if (Object.keys(binding).length !== Object.keys(validBinding).length - (binding.inputSnapshotId ? 5 : 6)) {
    throw new HermesConnectorError('invalid_configuration');
  }
  if (options.harness==='octop' && !options.hermes.nativeSessionId?.startsWith('octop:')) {
    throw new HermesConnectorError('invalid_configuration');
  }
  if (isPluginHarness(options.harness) && options.workspaceDirectory) throw new HermesConnectorError('invalid_configuration');
  const outputApproval=options.hermes.outputApproval===true;
  if (outputApproval && ((options.harness!=='openclaw' && options.harness!=='opencode' && options.harness!=='octop') || !options.hermes.approvedFile || !options.hermes.respondApproval
    || !options.authority.authorizeInteraction)) throw new HermesConnectorError('invalid_configuration');
  if ((options.harness==='opencode' || options.harness==='octop') && outputApproval!==!!options.workspaceDirectory) throw new HermesConnectorError('invalid_configuration');
  const secrets:OutputSecrets = options.outputSecrets ?? (()=>[]);
  const journal = new ConnectorJournal(options.stateDirectory);
  const files = options.workspaceDirectory ? new ConnectorFiles(options.workspaceDirectory, options.stateDirectory,options.harness,
    outputApproval?options.hermes.approvedFile!.bind(options.hermes):undefined,secrets) : undefined;
  const outputLimit = options.maxOutputBytes === undefined ? undefined :
    options.maxOutputBytes - Math.min(262144, Math.floor(options.maxOutputBytes / 4));
  const artifactsBudget = (run: HermesRun) => outputLimit === undefined ? undefined :
    outputLimit - (run.status === 'completed' ? Buffer.byteLength(run.output) : 0);
  async function verifyResume(assignment: AssignmentIdentity, signal: AbortSignal) {
    if (!options.hermes.verifyHistory) return true;
    let prior: ConnectorRecord | undefined;
    const history = expectedTurns(assignment, record => { prior = record; });
    if (!await options.hermes.verifyHistory(assignment.nativeSessionId, history, signal)) return false;
    if (!prior?.observedRun) return true;
    const interrupted = prior.observedRun.status === 'failed' && prior.observedRun.diagnostic === 'execution_deadline'
      || (options.harness ?? 'hermes') === 'hermes' && prior.observedRun.status === 'cancelled' && prior.stopRequested;
    if (!interrupted) return true;
    const { nativeRunId, terminalProof, observedRun } = prior;
    if (!nativeRunId || !terminalProof?.writerExited || terminalProof.nativeRunId !== nativeRunId
      || observedRun.nativeRunId !== nativeRunId || observedRun.nativeSessionId !== assignment.nativeSessionId
      || prior.assignment.principalId !== assignment.principalId || !options.hermes.acknowledgeInterruption) return false;
    return options.hermes.acknowledgeInterruption(nativeRunId, assignment.nativeSessionId, signal);
  }
  function *expectedTurns(assignment:AssignmentIdentity, observe:(record:ConnectorRecord)=>void) {
    for (const record of journal.priorTurns(assignment)) {
      observe(record);
      const {nativeSessionId,attemptId}=record.assignment;
      const suffix=files ? hermesFileContext(record.assignment) : '';
      const reply=record.observedRun?.status==='completed' ? record.observedRun.output : record.reply;
      yield {
        matchesInput:(wire:string)=>wire.endsWith(suffix) && record.startHash===startDigest({
          nativeSessionId,text:wire.slice(0,wire.length-suffix.length),idempotencyKey:attemptId,
        }),
        ...(reply!==undefined?{reply}:{}),
      };
    }
  }
  async function inspectOutput(assignment: AssignmentIdentity, run: HermesRun): Promise<HermesRun> {
    // Use the completed turn's observed response label for native usage only.
    // Writer-exit proof remains independent, including during stop recovery.
    if (run.status === 'completed' && files && options.responseSource && (options.harness ?? 'hermes') === 'hermes') {
      const source = await options.responseSource().catch(() => undefined);
      const label = source && await files.responseModel(assignment, source);
      if (label && !run.model) run = { ...run, model: label };
      else if (label && run.model !== label) {
        const {nativeRunId,nativeSessionId,tokens} = run;
        run = {nativeRunId,nativeSessionId,status:'failed',diagnostic:'model_mismatch',...(tokens && {tokens})};
      }
    }
    if (containsSecret(run,secrets(assignment))) {
      if (run.status!=='completed' && run.status!=='failed') throw new CredentialOutput();
      const {nativeRunId,nativeSessionId,tokens}=run;
      return {nativeRunId,nativeSessionId,status:'failed',...(tokens && {tokens})};
    }
    if (run.status === 'failed' && !run.diagnostic && await files?.modelRejected(assignment)) {
      return { ...run, diagnostic: 'model_mismatch' };
    }
    if (outputLimit === undefined || run.status !== 'completed') return run;
    if (Buffer.byteLength(run.output) + (files ? await files.outputSize(assignment) : 0) <= outputLimit) return run;
    const { output: _overLimit, ...identity } = run;
    return { ...identity, status: 'failed' };
  }
  async function stopWriter(assignment:AssignmentIdentity,id:string,signal:AbortSignal,naturalTerminal:boolean) {
    const proof=await options.authority.requestStop(assignment,id,signal,naturalTerminal);
    if (proof && containsSecret(proof.servedModel,secrets(assignment))) {
      const {servedModel:_private,...safe}=proof;
      return safe;
    }
    return proof;
  }
  const shutdown = new AbortController();
  let queued = 0;
  let chain: Promise<void> = Promise.resolve();
  let closed = false;
  let closing: Promise<void> | undefined;

  const bound = (assignment: AssignmentIdentity) =>
    ((options.harness!=='octop' && !isPluginHarness(options.harness)) || assignment.nativeSessionId===options.hermes.nativeSessionId) &&
    (Object.keys(binding) as (keyof ConnectorBinding)[]).every(key => key === 'inputSnapshotId' || assignment[key] === binding[key]);
  async function reclaimFiles(assignment: AssignmentIdentity, signal: AbortSignal): Promise<boolean> {
    if (!files || !bound(assignment)) return false;
    const record = journal.read(assignment);
    if (record?.phase !== 'terminal' || !record.nativeRunId
      || record.observedRun?.nativeRunId !== record.nativeRunId
      || record.observedRun.nativeSessionId !== assignment.nativeSessionId
      || !['completed', 'failed', 'cancelled'].includes(record.observedRun.status)
      || record.terminalProof?.nativeRunId !== record.nativeRunId || record.terminalProof.writerExited !== true) return false;
    try { return await files.reclaim(assignment, record.terminalProof, signal); }
    catch { return false; } // Cleanup failure must not replace durable stop/result evidence.
  }
  let reclamationQueued = false;
  let nextReclamationAt = 0;
  function scheduleReclamation(): void {
    if (!files || closed || reclamationQueued || performance.now() < nextReclamationAt) return;
    reclamationQueued = true;
    chain = chain.then(async () => {
      const candidates = journal.reclamationCandidates();
      if (!candidates.length) return;
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(2000)]);
      for (const assignment of candidates) {
        if (signal.aborted) break;
        journal.recordReclamation(assignment, await reclaimFiles(assignment, signal));
      }
    }).catch(() => {}).finally(() => {
      nextReclamationAt = performance.now() + 1000;
      reclamationQueued = false;
    });
  }
  scheduleReclamation();
  async function grantExpiry(assignment: Readonly<AssignmentIdentity>, signal: AbortSignal, stop = false): Promise<number | undefined> {
    if (!bound(assignment)) return;
    const grant = stop ? await options.authority.authorizeStop(assignment, signal)
      : await options.authority.authorize(assignment, signal, prior => {
        const record = journal.read(prior);
        return record?.phase === 'terminal' && !!record.stopRequested && record.observedRun?.status === 'cancelled';
      });
    signal.throwIfAborted();
    if (grant && Number.isSafeInteger(grant.expiresAt)
      && grant.expiresAt > Date.now() && grant.expiresAt <= Date.now() + 120_000) return grant.expiresAt;
  }

  async function execute(message: ConnectorRequest, signal: AbortSignal): Promise<unknown> {
    const assignment = Object.freeze(message.assignment);
    if (!bound(assignment)) {
      if (message.operation === 'open') return { allowed: false };
      if (message.operation === 'assert_live') return { live: false };
      throw new HermesConnectorError('access_denied');
    }
    const completed = journal.read(assignment);
    if (completed?.startHash && ((message.operation==='lookup_start' && completed.startHash!==message.payload.requestSha256)
      || (message.operation==='start' && completed.startHash!==startDigest(message.payload)))) {
      throw new HermesConnectorError('identity_mismatch');
    }
    if (completed?.refusal) throw new NativeFault(completed.refusal,'refusal_replay');
    if (message.operation === 'read_native_events') {
      const { nativeRunId, after } = message.payload;
      if (!completed?.nativeRunId || !options.hermes.followEvents) throw new HermesConnectorError('access_denied');
      if (completed.nativeRunId !== nativeRunId) throw new HermesConnectorError('identity_mismatch');
      if (completed.stopRequested || completed.phase === 'terminal') {
        return { nativeRunId, page: { events: [], state: 'unavailable' } };
      }
      // Event recovery is observation: this authority only inspects the exact existing resources.
      const expiresAt = await grantExpiry(assignment, signal, true);
      if (expiresAt === undefined) throw new HermesConnectorError('access_denied');
      const authorized = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, expiresAt - Date.now()))]);
      const page = await readNativeEventPage({ followEvents: options.hermes.followEvents.bind(options.hermes) },
        nativeRunId, after, authorized);
      authorized.throwIfAborted();
      return { nativeRunId, page:protectPage(page,secrets(assignment)) };
    }
    if (message.operation === 'ack_artifacts') {
      if (!files || !completed?.nativeRunId) throw new HermesConnectorError('access_denied');
      await files.acknowledge(assignment, message.payload.files);
      const reclaimed = await reclaimFiles(assignment, signal);
      return { acknowledged: true, reclaimed };
    }
    // Never admit or renew execution during a receipt lookup.
    if (message.operation === 'lookup_start') {
      if ((options.harness==='openclaw' || options.harness==='opencode' || options.harness==='octop' || isPluginHarness(options.harness)) && options.hermes.recoverStart && completed?.phase==='starting'
        && completed.startHash===message.payload.requestSha256 && !completed.stopRequested && !completed.nativeRunId) {
        const expiry=await grantExpiry(assignment,signal,true);
        if (expiry===undefined) throw new HermesConnectorError('access_denied');
        const authorized=AbortSignal.any([signal,AbortSignal.timeout(Math.max(0,expiry-Date.now()))]);
        const nativeRunId=await options.hermes.recoverStart(assignment.nativeSessionId,assignment.attemptId,authorized);
        authorized.throwIfAborted();
        if (nativeRunId) {
          if (nativeRunId!=='run_'+assignment.attemptId.replaceAll('-','')) throw new HermesConnectorError('identity_mismatch');
          journal.update({...completed,phase:'running',nativeRunId});
          return {nativeRunId};
        }
      }
      return { nativeRunId: completed?.startHash === message.payload.requestSha256
        ? completed.nativeRunId ?? null : null };
    }
    // Frozen output bytes belong to the persisted assignment; reading them
    // does not restart the runtime or renew its expired execution grant.
    if (files && completed && (message.operation === 'list_artifacts' || message.operation === 'read_artifact')) {
      const frozen = await files.cachedArtifacts(assignment);
      if (frozen) return message.operation === 'list_artifacts' ? frozen
        : files.readArtifact(assignment, message.payload.uploadId, message.payload.offset);
    }
    // A missing continuation is terminal only after fencing attach/start and
    // retiring this exact grant. Replay the refusal even after a lost response.
    if (completed?.stopRequested && !completed.nativeRunId && !completed.startHash
      && (completed.phase === 'admitted' || completed.phase === 'terminal')) {
      if (message.operation === 'open') return { allowed: true };
      if (message.operation === 'assert_live') return { live: true };
      if (message.operation === 'has_native_session') {
        if (completed.phase !== 'terminal') {
          if (!await options.authority.retireUnstarted?.(assignment, signal)) throw new HermesConnectorError('unavailable');
          journal.update({ ...completed, phase: 'terminal' });
        }
        return { exists: false, retired: true };
      }
      throw new HermesConnectorError('access_denied');
    }
    if (completed?.phase === 'terminal') {
      // A natural result may win a simultaneous stop before artifact collection.
      // Its dedicated per-attempt directory survives the writer and can still be
      // frozen without allocating a new execution or touching another attempt.
      if (files && message.operation === 'list_artifacts'
        && completed.observedRun && ['completed', 'failed'].includes(completed.observedRun.status)) {
        return files.collect(assignment, signal, artifactsBudget(completed.observedRun));
      }
      if (message.operation === 'open') return { allowed: true };
      if (message.operation === 'assert_live') return { live: true };
      if (message.operation === 'inspect' && completed.nativeRunId === message.payload.nativeRunId) {
        return completed.observedRun;
      }
      if (message.operation === 'read_reply' && completed.nativeRunId === message.payload.run.nativeRunId
        && completed.observedRun?.status === 'completed' && completed.observedRun.output === message.payload.run.output) {
        return { reply: completed.reply ?? null };
      }
      if (message.operation === 'confirm_terminal' && completed.nativeRunId === message.payload.nativeRunId) {
        await reclaimFiles(assignment, signal);
        return { proof: completed.terminalProof ?? null };
      }
      if (message.operation === 'request_stop' && completed.nativeRunId === message.payload.nativeRunId) {
        await reclaimFiles(assignment, signal);
        return { proof: completed.stopRequested && completed.observedRun?.status === 'cancelled'
          ? completed.terminalProof ?? null : null };
      }
      throw new HermesConnectorError('access_denied');
    }
    const naturalResult = completed?.nativeRunId && completed.observedRun?.nativeRunId === completed.nativeRunId
      && completed.observedRun.nativeSessionId === assignment.nativeSessionId
      && ['completed', 'failed'].includes(completed.observedRun.status);
    if (naturalResult) {
      // These facts were committed before the controller received them. Reading
      // them after a crash cannot allocate or renew an execution grant.
      if (message.operation === 'open') return { allowed: true };
      if (message.operation === 'assert_live') return { live: true };
      if (message.operation === 'inspect' && completed.nativeRunId === message.payload.nativeRunId) return completed.observedRun;
      if (message.operation === 'read_reply' && completed.nativeRunId === message.payload.run.nativeRunId
        && completed.observedRun?.status === 'completed' && completed.observedRun.output === message.payload.run.output
        && completed.reply !== undefined) return { reply: completed.reply };
    }
    if (message.operation === 'respond_approval' || message.operation === 'answer_question') {
      const { nativeRunId, nativeSessionId, expiresAtMs } = message.payload;
      const seen = completed?.observedRun;
      if (completed?.phase !== 'running' || completed.stopRequested || completed.nativeRunId !== nativeRunId
        || !seen || seen.nativeRunId !== nativeRunId || seen.nativeSessionId !== nativeSessionId
        || (seen.status !== 'waiting_for_approval' && seen.status !== 'running')) {
        throw new HermesConnectorError('access_denied');
      }
      const grant = await options.authority.authorizeInteraction?.(assignment, signal);
      const deadline = Math.min(expiresAtMs, grant?.expiresAt ?? 0);
      if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) throw new HermesConnectorError('access_denied');
      signal.throwIfAborted();
      let resolved;
      if (message.operation === 'respond_approval') {
        const { approval, decision } = message.payload;
        if (seen.status !== 'waiting_for_approval' || !isDeepStrictEqual(seen.approval, approval) || !options.hermes.respondApproval) {
          throw new HermesConnectorError('access_denied');
        }
        resolved = await options.hermes.respondApproval(nativeRunId, nativeSessionId, approval, decision, deadline, signal);
      } else {
        const { question, answer } = message.payload;
        if (seen.status !== 'running' || !isDeepStrictEqual(seen.question, question) || !options.hermes.answerQuestion) {
          throw new HermesConnectorError('access_denied');
        }
        resolved = await options.hermes.answerQuestion(nativeRunId, nativeSessionId, question, answer, deadline, signal);
      }
      // A new observation is required before another decision. Hermes also
      // consumes the exact prompt id once, including on loss of this receipt.
      const { approval: _consumed, question: _answered, ...cleared } = seen;
      journal.update({ ...completed, observedRun: cleared });
      return resolved;
    }
    const observation = !!completed?.nativeRunId && ['open', 'assert_live', 'inspect', 'read_reply',
      'confirm_terminal', 'list_artifacts', 'read_artifact'].includes(message.operation);
    if (completed?.nativeRunId && !observation && message.operation !== 'request_stop') {
      throw new HermesConnectorError('access_denied');
    }
    // Once a native start is durable, observation and stop may use only the
    // existing exact resource. Never call execution authorize on recovery: an
    // authority must not create/restart a missing execution grant for this Run.
    const stopControl = message.operation === 'request_stop' || !!completed?.stopRequested || observation;
    let expiresAt = await grantExpiry(assignment, signal, stopControl);
    // An existing assignment can still be stopped when its native API is down.
    // This control grant never authorizes attach/start or admits a new assignment.
    if (!stopControl && expiresAt === undefined && completed && (message.operation === 'open' || message.operation === 'assert_live')) {
      expiresAt = await grantExpiry(assignment, signal, true);
    }
    const allowed = expiresAt !== undefined;
    if (message.operation === 'open') return { allowed: allowed && (!!completed || journal.admit(assignment)) };
    if (message.operation === 'assert_live') return { live: allowed && !!journal.read(assignment) };
    if (expiresAt === undefined) throw new HermesConnectorError('access_denied');
    signal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, expiresAt - Date.now()))]);
    const stored = journal.read(assignment);
    if (!stored) throw new HermesConnectorError('access_denied');
    if (stored.stopRequested && (message.operation === 'attach' || message.operation === 'start')) {
      throw new HermesConnectorError('access_denied');
    }
    switch (message.operation) {
      case 'prepare_inputs':
      case 'write_input':
      case 'seal_inputs': {
        if (!files || stored.stopRequested || !['admitted', 'attached'].includes(stored.phase)) throw new HermesConnectorError('access_denied');
        if (message.operation === 'prepare_inputs') return files.prepare(assignment, message.payload);
        if (message.operation === 'write_input') return files.write(assignment, message.payload.uploadId, message.payload.offset, Buffer.from(message.payload.data, 'base64'));
        return files.seal(assignment, signal);
      }
      case 'list_artifacts':
      case 'read_artifact': {
        if (!files || !stored.observedRun || !['completed', 'failed'].includes(stored.observedRun.status)) throw new HermesConnectorError('access_denied');
        return message.operation === 'list_artifacts' ? files.collect(assignment, signal, artifactsBudget(stored.observedRun))
          : files.readArtifact(assignment, message.payload.uploadId, message.payload.offset);
      }
      case 'has_native_session': {
        const verify=options.hermes.verifyHistory;
        if ((stored.phase!=='admitted' && !(verify && stored.phase==='attached')) || stored.startHash)
          throw new HermesConnectorError('access_denied');
        if (await options.authority.hasNativeSession(assignment,signal)
          && await verifyResume(assignment, signal)) {
          // Verified Hermes resumes must never POST /api/sessions, even after a connector restart.
          if (verify) journal.update({...stored,phase:'attached'});
          return {exists:true};
        }
        if (!options.authority.retireUnstarted) throw new HermesConnectorError('unavailable');
        journal.update({ ...stored, phase:'admitted', stopRequested: true });
        if (!await options.authority.retireUnstarted(assignment, signal)) throw new HermesConnectorError('unavailable');
        journal.update({ ...stored, stopRequested: true, phase: 'terminal' });
        return { exists: false, retired: true };
      }
      case 'attach':
        if (stored.phase === 'attached') return { nativeSessionId: assignment.nativeSessionId };
        if (stored.phase !== 'admitted') throw new HermesConnectorError('unavailable');
        journal.update({ ...stored, phase: 'attaching' });
        if (await grantExpiry(assignment, signal) === undefined) throw new HermesConnectorError('access_denied');
        const attached = await options.hermes.attach(message.payload.nativeSessionId, message.payload.title, signal);
        if (attached.nativeSessionId !== assignment.nativeSessionId) throw new HermesConnectorError('identity_mismatch');
        journal.update({ ...stored, phase: 'attached' });
        signal.throwIfAborted();
        return attached;
      case 'start': {
        const digest = startDigest(message.payload);
        if (stored.startHash && stored.startHash !== digest) throw new HermesConnectorError('identity_mismatch');
        if (stored.nativeRunId) return { nativeRunId: stored.nativeRunId, replayed: true };
        if (stored.phase !== 'attached') throw new HermesConnectorError('unavailable');
        const context = files ? await files.context(assignment) : '';
        const nativeInput = { ...message.payload, text: message.payload.text + context };
        if (Buffer.byteLength(JSON.stringify({ session_id: nativeInput.nativeSessionId, input: nativeInput.text })) > 64 * 1024) {
          throw new HermesConnectorError('invalid_request');
        }
        journal.update({ ...stored, phase: 'starting', startHash: digest });
        if (await grantExpiry(assignment, signal) === undefined) throw new HermesConnectorError('access_denied');
        const started = await options.hermes.start(nativeInput, signal);
        const result = { version: 1, assignment, result: started };
        parseConnectorResponse(message, result);
        journal.update({ ...stored, phase: 'running', startHash: digest, nativeRunId: started.nativeRunId });
        signal.throwIfAborted();
        return started;
      }
      case 'inspect': {
        if (stored.nativeRunId !== message.payload.nativeRunId) throw new HermesConnectorError('identity_mismatch');
        if (stored.observedRun?.status === 'completed' || stored.phase === 'terminal') return stored.observedRun;
        const deadline = stored.phase === 'running' && !stored.stopRequested
          // A queued or unobserved admission can dispatch after a native owner restart.
          && (stored.observedRun?.status === 'running' || stored.observedRun?.status === 'waiting_for_approval')
          && await options.authority.deadlineStopped?.(assignment, signal);
        const native: HermesRun = deadline ? {
          nativeRunId: stored.nativeRunId, nativeSessionId: assignment.nativeSessionId,
          status: 'failed', diagnostic: 'execution_deadline',
        } : retainTerminalMetering(stored.observedRun,
          await inspectOutput(assignment, await options.hermes.inspect(message.payload.nativeRunId, message.payload.nativeSessionId, signal)));
        parseConnectorResponse(message, { version: 1, assignment, result: native });
        journal.update({ ...stored, observedRun: native });
        return native;
      }
      case 'read_reply': {
        const run = stored.observedRun;
        if (!run || run.status !== 'completed' || run.nativeRunId !== message.payload.run.nativeRunId
          || run.nativeRunId !== stored.nativeRunId || run.output !== message.payload.run.output) {
          throw new HermesConnectorError('identity_mismatch');
        }
        if (stored.reply !== undefined) return { reply: stored.reply };
        const verified = await options.hermes.readReply(run, signal);
        if (containsSecret(verified,secrets(assignment))) throw new CredentialOutput();
        const reply = verified && outputLimit !== undefined ? run.output : verified;
        if (reply !== undefined) {
          parseConnectorResponse(message, { version: 1, assignment, result: { reply } });
          journal.update({ ...stored, reply });
        }
        return { reply: reply ?? null };
      }
      case 'request_stop': {
        if (stored.nativeRunId !== message.payload.nativeRunId) throw new HermesConnectorError('identity_mismatch');
        let observed = stored.observedRun;
        if (!stored.stopRequested && observed?.status !== 'completed' && observed?.status !== 'failed') {
          try {
            // Stop control must not wait indefinitely behind an unhealthy native
            // API; the host independently checks the writer's actual resources.
            observed = retainTerminalMetering(stored.observedRun, await inspectOutput(assignment, await options.hermes.inspect(message.payload.nativeRunId, assignment.nativeSessionId,
              AbortSignal.any([signal, AbortSignal.timeout(1000)]))));
            parseConnectorResponse({ ...message, operation: 'inspect' }, { version: 1, assignment, result: observed });
          } catch (error) {
            // A missing native API is not evidence of completion. The independent
            // host authority may still prove this exact writer stopped.
            if (error instanceof HermesConnectorError && !(error instanceof CredentialOutput)) throw error;
            observed = stored.observedRun;
          }
        }
        const naturalTerminal = observed?.status === 'completed' || observed?.status === 'failed';
        let stoppedRecord = { ...stored, stopRequested: true, ...(observed ? { observedRun: observed } : {}) };
        journal.update(stoppedRecord);
        // Save an available natural reply before stopping its server. Missing
        // reply evidence remains missing; it cannot turn into a cancellation.
        if (observed?.status === 'completed' && stored.reply === undefined) {
          try {
            const verified = await options.hermes.readReply(observed,
              AbortSignal.any([signal, AbortSignal.timeout(1000)]));
            if (containsSecret(verified,secrets(assignment))) throw new CredentialOutput();
            const reply = verified && outputLimit !== undefined ? observed.output : verified;
            parseConnectorResponse({ ...message, operation: 'read_reply' },
              { version: 1, assignment, result: { reply: reply ?? null } });
            if (reply !== undefined) {
              stoppedRecord = { ...stoppedRecord, reply };
              journal.update(stoppedRecord);
            }
          } catch { /* Preserve the actual outcome and stop the writer even if its reply is unavailable. */ }
        }
        const proof = await stopWriter(assignment,message.payload.nativeRunId,signal,naturalTerminal);
        parseConnectorResponse(message, { version: 1, assignment, result: { proof } });
        if (proof) {
          journal.update({ ...stoppedRecord, phase: 'terminal', terminalProof: proof,
            observedRun: naturalTerminal ? observed! : retainTerminalMetering(observed, {
              nativeRunId: message.payload.nativeRunId, nativeSessionId: assignment.nativeSessionId, status: 'cancelled',
            }) });
          await reclaimFiles(assignment, signal);
        }
        return { proof: naturalTerminal ? null : proof };
      }
      case 'confirm_terminal': {
        if (stored.nativeRunId !== message.payload.nativeRunId) throw new HermesConnectorError('identity_mismatch');
        if (stored.terminalProof) return { proof: stored.terminalProof };
        if (!stored.observedRun || !['failed', 'completed'].includes(stored.observedRun.status)
          || (stored.observedRun.status === 'completed' && !stored.reply)) return { proof: null };
        const stopping = { ...stored, stopRequested: true };
        journal.update(stopping);
        const proof = await stopWriter(assignment,message.payload.nativeRunId,signal,true);
        parseConnectorResponse(message, { version: 1, assignment, result: { proof } });
        if (proof) {
          journal.update({ ...stopping, phase: 'terminal', terminalProof: proof });
          await reclaimFiles(assignment, signal);
        }
        return { proof };
      }
    }
  }

  const endpoint = connectorPaths(options.harness,outputApproval);
  // Guest images run these two modules directly, without a Git checkout.
  const component = (name: string, source: URL) => ({
    component: name, build_id: createHash('sha256').update(readFileSync(source)).digest('hex'),
    software_version: release.version, supported_contract_versions: ['0.1.0'],
  });
  const components = {
    agent: component('execution_agent', new URL(import.meta.url)),
    adapter: component('adapter', new URL(`../../../packages/adapters/${isPluginHarness(options.harness) ? 'plugin' : options.harness ?? 'hermes'}/adapter.ts`, import.meta.url)),
  };
  const server = createServer({
    ...options.tls, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2',
    handshakeTimeout: 5000, maxHeaderSize: 8192, headersTimeout: 5000,
    requestTimeout: 10_000, keepAliveTimeout: 1000,
  }, (request, reply) => {
    const socket = request.socket;
    if (closed || !(socket instanceof TLSSocket) || !socket.authorized
      || socket.getPeerCertificate().fingerprint256?.replaceAll(':', '').toUpperCase() !== pin) {
      response(reply, 403, { error: 'access_denied' });
      return;
    }
    if (request.method === 'GET' && request.url === endpoint.ready) {
      scheduleReclamation();
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]);
      // A failed native health probe denies new starts. Keep advertising the
      // connector protocols so the bound writer can still be observed/stopped.
      void Promise.resolve().then(() => options.authority.ready?.(signal) ?? false).catch(() => false).then(
        async ready => {
          const digest = ready && request.headers['x-harniqo-configuration-proof'] === '1' ? await options.authority.configurationDigest?.(signal) : undefined;
          response(reply, 200, { version: 1, binding, ready, acceptsInputs: !!files, ...(digest ? { configurationSha256: digest } : {}),
          ...(request.headers['x-harniqo-component-handshake'] === '1' ? { components } : {}),
          ...(files ? { fileProtocolVersion: HERMES_FILE_PROTOCOL_VERSION } : {}),
          ...(options.hermes.followEvents && request.headers['x-harniqo-event-protocol'] === String(HERMES_EVENT_PROTOCOL_VERSION)
            ? { eventProtocolVersion: HERMES_EVENT_PROTOCOL_VERSION } : {}) });
        },
      ).catch(() => response(reply, 503, { error: 'unavailable' }));
      return;
    }
    if (request.method !== 'POST' || request.url !== endpoint.command) {
      response(reply, 404, { error: 'not_found' });
      return;
    }
    if (queued >= 8) { response(reply, 503, { error: 'unavailable' }); return; }
    queued++;
    const deadline = AbortSignal.timeout(25_000);
    const aborted = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, deadline, aborted.signal]);
    reply.once('close', () => { if (!reply.writableFinished) aborted.abort(); });
    const body = jsonRequest(request);
    // One local native workspace has one serialized mutator. A slow request cannot
    // make another assignment pass the durable active-writer guard.
    const operation = chain.then(async () => {
      signal.throwIfAborted();
      const message = parseConnectorRequest(await body);
      let payload;
      try { payload=await execute(message,signal); }
      catch (error) {
        // A definitive refusal differs from losing the POST acknowledgement.
        // Preserve the fence before requesting stop, including on process death.
        const {assignment,operation}=message;
        if ((error instanceof CredentialOutput || options.harness==='opencode' || options.harness==='octop') && operation==='list_artifacts' && bound(assignment)
          && ((error instanceof HermesConnectorError && error.code==='access_denied')
            || ['ELOOP','ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code??''))) {
          const stopped=journal.read(assignment);
          if (stopped?.phase==='terminal' && stopped.terminalProof?.writerExited) {
            response(reply,200,{version:1,assignment,result:{rejected:'file_boundary'}});
            return;
          }
        }
        if ((options.harness!=='opencode' && options.harness!=='octop') || !(error instanceof NativeFault) || !bound(assignment)
          || !['open','assert_live','has_native_session','attach','start','lookup_start','prepare_inputs','write_input','seal_inputs'].includes(operation)) throw error;
        const prior=journal.read(assignment);
        if (prior?.nativeRunId || (prior?.startHash && !prior.refusal && operation!=='start')
          || (operation==='lookup_start' && !prior?.refusal)
          || (prior?.stopRequested && !prior.refusal)) throw error;
        if (!prior && (operation!=='open' || !journal.admit(assignment))) throw error;
        const fenced={...journal.read(assignment)!,stopRequested:true,refusal:error.diagnostic};
        if (fenced.phase!=='terminal') {
          journal.update(fenced);
          if (!await options.authority.retireUnstarted?.(assignment,signal)) throw new HermesConnectorError('unavailable');
          journal.update({...fenced,phase:'terminal'});
        }
        response(reply,200,{version:1,assignment,result:{refused:fenced.refusal,retired:true}});
        return;
      }
      // Replayed terminal records may predate credential filtering.
      if (['inspect','read_reply','list_artifacts','request_stop','confirm_terminal'].includes(message.operation) &&
          containsSecret(payload,secrets(message.assignment))) throw new CredentialOutput();
      const envelope = { version: 1, assignment: message.assignment, result: payload };
      const result = parseConnectorResponse(message, envelope);
      if (message.operation === 'inspect' && 'tokens' in result && request.headers['x-harniqo-run-tokens'] !== '1') {
        const { tokens: _tokens, ...legacy } = result;
        response(reply, 200, { ...envelope, result: legacy });
      } else {
        response(reply, 200, envelope);
      }
    });
    chain = operation.catch(() => {});
    void operation.catch(error => {
      const code = error instanceof HermesConnectorError ? error.code
        : error instanceof HermesAdapterError && error.code === 'unsupported_operation' ? error.code : 'unavailable';
      response(reply, code === 'access_denied' ? 403 : code === 'invalid_request' ? 400
        : code === 'identity_mismatch' ? 409 : code === 'unsupported_operation' ? 422 : 503, { error: code });
    }).finally(() => { queued--; });
    void body.catch(() => {});
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 16;
  server.on('tlsClientError', () => {});
  return {
    server,
    close: () => closing ??= (async () => {
      closed = true;
      shutdown.abort();
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      await chain;
      journal.close();
    })(),
  };
}
