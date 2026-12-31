import { HermesConnectorError, RetiredRefusal, RejectedOutput } from '../workbench-connector/protocol.ts';
import { readableArtifacts } from './read-artifacts.ts';
import { validNativeEventPage, type NativeEventPage } from '../workbench-connector/event-protocol.ts';
import { prepareInputs } from './prepare-inputs.ts';
import type { ExecutionFile, InputManifest, FileProgress } from '../workbench-connector/file-protocol.ts';
import { createHash } from 'node:crypto';
import type { HermesAdapter, HermesRun } from '@harniqo/hermes-adapter';
import {
  authorizeStart, beginProvisioning, cancelUnstartedAssignment, HermesExecutionError, isHermesJob, markReconciling, readAssignedRun,
  syncQuestion, syncApproval, recordRetiredRefusal, recordStarted, recordTerminal, recordNativeEvents, refuseMissingSession,
} from './store.ts';
import type { AssignmentIdentity, Db } from './store.ts';

export { assignHermesJob, HermesExecutionError, listHermesAssignments } from './store.ts';
export type { AssignmentIdentity, HermesJob } from './store.ts';

export type ExecutionArtifact = ExecutionFile & { read(signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> };
export type InputSnapshotLoader = (identity: Readonly<AssignmentIdentity>, signal: AbortSignal) =>
  Promise<{ snapshotId: string; files: (ExecutionFile & {
    read(signal: AbortSignal, offset: number): Promise<AsyncIterable<Uint8Array>>;
  })[] }>;
export type ArtifactPublisher = (identity: Readonly<AssignmentIdentity>, artifacts: ExecutionArtifact[], signal: AbortSignal) => Promise<void>;

export type AuthorizedExecution = {
  readNativeEvents?(nativeRunId: string, after: number | null, signal: AbortSignal): Promise<NativeEventPage>;
  files?: {
    prepare(manifest: InputManifest, signal: AbortSignal): Promise<{ files: FileProgress[] }>;
    write(uploadId: string, offset: number, data: string, signal: AbortSignal): Promise<{ offset: number }>;
    seal(signal: AbortSignal): Promise<{ sealed: true }>;
    listArtifacts(signal: AbortSignal): Promise<{ files: ExecutionFile[] }>;
    readArtifact(uploadId: string, offset: number, signal: AbortSignal): Promise<{ data: string }>;
    acknowledgeArtifacts(files: ExecutionFile[], signal: AbortSignal): Promise<{ acknowledged: true; reclaimed: boolean }>;
  };
  readonly identity: Readonly<AssignmentIdentity>;
  readonly hermes: Pick<HermesAdapter, 'attach' | 'start' | 'inspect' | 'readReply'> & Partial<Pick<HermesAdapter, 'respondApproval' | 'answerQuestion'>>;
  // Implemented by the authority for the isolated Runner or dedicated external deployment.
  // New execution requires a live grant. A persisted terminal handle may instead
  // authorize only observation/stop; attach/start must still check their own grant.
  assertLive(signal: AbortSignal): Promise<boolean>;
  // Native continuation must exist before calling attach, which can otherwise create a session.
  hasNativeSession(signal: AbortSignal): Promise<boolean>;
  confirmTerminal(nativeRunId: string, signal: AbortSignal): Promise<{
    nativeRunId: string;
    writerExited: true;
    servedModel?: string;
  } | null>;
  // An ACK is insufficient: the authority must confirm this exact writer exited.
  requestStop(nativeRunId: string, signal: AbortSignal): Promise<{
    nativeRunId: string;
    writerExited: true;
    servedModel?: string;
  } | null>;
};

export type OpenAuthorizedExecution = ((identity: Readonly<AssignmentIdentity>, signal: AbortSignal, purpose?: 'start' | 'existing') =>
  Promise<AuthorizedExecution | null>) & {
  // A heartbeat during writer shutdown may have withdrawn the deployment.
  refreshAfterExit?(identity: Readonly<AssignmentIdentity>): Promise<void>;
  loadInputSnapshot?: InputSnapshotLoader;
  publishArtifacts?: ArtifactPublisher;
  // Read the durable receipt without opening or renewing an execution grant.
  lookupStart?(identity: Readonly<AssignmentIdentity>, requestSha256: string, signal: AbortSignal):
    Promise<{ nativeRunId: string | null }>;
};
type PollResult = 'pending' | 'reconciling' | 'terminal';

function matchesAssignment(expected: AssignmentIdentity, result: AssignmentIdentity): boolean {
  return (Object.keys(expected) as (keyof AssignmentIdentity)[]).every(key => result[key] === expected[key]);
}

function validModel(model: string | undefined): model is string {
  return typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(model) && !model.includes('://');
}

async function publishOutputs(identity: AssignmentIdentity, execution: AuthorizedExecution, publish: ArtifactPublisher, signal: AbortSignal) {
  if (!execution.files) throw new Error('execution_outputs_unavailable');
  const remote = execution.files;
  const { files } = await remote.listArtifacts(signal);
  await publish(identity, readableArtifacts(remote,files), signal);
  // Only a completed authoritative publication can acknowledge these exact
  // frozen bytes. A transfer response alone never authorizes spool deletion.
  await remote.acknowledgeArtifacts(files, signal);
}

export async function executeHermesAssignment(db: Db, untrustedJob: unknown, open: OpenAuthorizedExecution,
  signal?: AbortSignal): Promise<PollResult> {
  if (!isHermesJob(untrustedJob)) throw new HermesExecutionError('invalid_job');
  const job = untrustedJob;
  if (await cancelUnstartedAssignment(db, job)) return 'terminal';
  const run = await readAssignedRun(db, job);
  if (!run) return 'terminal';
  const identity = Object.freeze(run.assignment);
  const attemptId = identity.attemptId;
  const deadline = AbortSignal.timeout(25_000);
  const operation = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const reconcile = async (reason: string) => {
    await markReconciling(db, job, attemptId, reason);
    return 'reconciling' as const;
  };
  const retire=async (error:RetiredRefusal):Promise<PollResult> =>
    await recordRetiredRefusal(db,job,attemptId,error.diagnostic)?'terminal':reconcile('execution_binding_unavailable');
  if (run.startAuthorizedAt && !run.nativeRunId) {
    if (!run.bindingCurrent) return reconcile('execution_binding_unavailable');
    if (open.lookupStart) {
      try {
        const requestSha256 = createHash('sha256')
          .update(JSON.stringify([identity.nativeSessionId, run.prompt, attemptId])).digest('hex');
        const receipt = await open.lookupStart(identity, requestSha256, operation);
        operation.throwIfAborted();
        if (receipt.nativeRunId !== null) {
          if (typeof receipt.nativeRunId !== 'string' || receipt.nativeRunId.length !== 36
            || !/^run_[0-9a-f]{32}$/.test(receipt.nativeRunId)) return reconcile('native_start_receipt_unexpected');
          return await recordStarted(db, job, attemptId, receipt.nativeRunId)
            ? 'pending' : reconcile('execution_binding_unavailable');
        }
      } catch (error) {
        if (error instanceof RetiredRefusal) return retire(error);
        return reconcile('native_start_unconfirmed');
      }
    }
    const expired = Date.now() - run.startAuthorizedAt.getTime() >= 60_000;
    if (expired || run.state === 'reconciling') return reconcile('native_start_unconfirmed');
    return 'pending';
  }
  if (!(run.nativeRunId || run.stop_requested ? run.bindingCurrent : run.bindingLive)) {
    const waitingForStartup = !run.startAuthorizedAt && !run.nativeRunId
      && (run.state === 'queued' || run.state === 'provisioning');
    return waitingForStartup ? 'pending' : reconcile('execution_binding_unavailable');
  }

  let startIssued = !!run.startAuthorizedAt;
  try {
    const provisioning = run.nativeRunId ? undefined : await beginProvisioning(db, job, attemptId);
    if (provisioning === 'terminal') return 'terminal';
    if (!run.nativeRunId && !provisioning) return 'pending';
    const execution = await open(identity, operation, run.nativeRunId ? 'existing' : 'start');
    if (!execution || !matchesAssignment(identity, execution.identity) || !await execution.assertLive(operation)) {
      return startIssued ? await reconcile('execution_binding_unavailable') : 'pending';
    }
    const { hermes } = execution;
    if (!run.nativeRunId) {
      if (provisioning === 'native_resume' && !await execution.hasNativeSession(operation)) {
        return await refuseMissingSession(db, job, attemptId) ? 'terminal' : 'pending';
      }
      if (open.loadInputSnapshot) await prepareInputs(identity, execution, open.loadInputSnapshot, operation);
      else if (execution.files) throw new Error('execution_inputs_unavailable');
      if (!await authorizeStart(db, job, attemptId)) return 'pending';
      startIssued = true;
      if (!await execution.assertLive(operation)) return reconcile('execution_binding_unavailable');
      operation.throwIfAborted();
      const attached = await hermes.attach(identity.nativeSessionId, undefined, operation);
      if (attached.nativeSessionId !== identity.nativeSessionId) return reconcile('native_session_identity_mismatch');
      if (!await execution.assertLive(operation)) return reconcile('execution_binding_unavailable');
      operation.throwIfAborted();
      const started = await hermes.start({
        nativeSessionId: identity.nativeSessionId,
        text: run.prompt,
        idempotencyKey: attemptId,
      }, operation);
      if (started.replayed || !/^run_[0-9a-f]{32}$/.test(started.nativeRunId)) {
        return reconcile('native_start_receipt_unexpected');
      }
      return await recordStarted(db, job, attemptId, started.nativeRunId)
        ? 'pending' : reconcile('execution_binding_unavailable');
    }

    async function refreshAfterExit() {
      try { await open.refreshAfterExit?.(identity); }
      catch {
        // A readiness failure cannot invalidate a confirmed terminal result.
        console.error('Worker could not refresh the deployment after writer exit.');
      }
    }

    const stop = async (observed?: HermesRun) => {
      const proof = await execution.requestStop(run.nativeRunId!, operation);
      if (!proof || proof.writerExited !== true || proof.nativeRunId !== run.nativeRunId
        || (proof.servedModel !== undefined && !validModel(proof.servedModel))) {
        return reconcile('execution_stop_unconfirmed');
      }
      // A stop can race a last usage report. Read the connector's stopped
      // observation; a missing measurement cannot undo a proven writer exit.
      try {
        const frozen = await hermes.inspect(run.nativeRunId!, identity.nativeSessionId,
          AbortSignal.any([operation, AbortSignal.timeout(1000)]));
        if (frozen.nativeRunId === run.nativeRunId && frozen.nativeSessionId === identity.nativeSessionId
          && frozen.status === 'cancelled') observed = frozen;
      } catch { /* Keep the last attributed observation if the runtime is offline. */ }
      await refreshAfterExit();
      const persisted = await recordTerminal(db, job, attemptId, {
        nativeRunId: run.nativeRunId!, writerExited: true, state: 'cancelled',
        ...(observed?.tokens ? { tokens: observed.tokens } : {}),
        ...(validModel(observed?.model) && (!proof.servedModel || proof.servedModel === observed.model)
          ? { usageModel: observed.model } : {}),
        ...(proof.servedModel ? { servedModel: proof.servedModel } : {}),
      });
      return persisted ? 'terminal' as const : reconcile('execution_binding_unavailable');
    };
    let native;
    try { native = await hermes.inspect(run.nativeRunId, identity.nativeSessionId, operation); }
    catch (error) {
      // A broken native API cannot prevent an authorized host from stopping its
      // exact assigned writer. The connector still checks identity and evidence.
      if (run.stop_requested) return await stop();
      throw error;
    }
    if (native.nativeRunId !== run.nativeRunId || native.nativeSessionId !== identity.nativeSessionId) {
      return reconcile('native_run_identity_mismatch');
    }
    if (run.stop_requested && native.status !== 'completed' && native.status !== 'failed') return await stop(native);
    if (run.state === 'waiting_input' && (native.status !== 'running' || !native.question)) {
      await syncQuestion(db, identity, run.nativeRunId);
      return 'pending';
    }
    if (native.status === 'waiting_for_approval') {
      if (!native.approval || !hermes.respondApproval) {
        if (run.state === 'waiting_approval') await syncApproval(db, identity, run.nativeRunId);
        return 'pending';
      }
      const dispatch = await syncApproval(db, identity, run.nativeRunId, native.approval);
      if (dispatch) {
        try {
          const ack = await hermes.respondApproval(run.nativeRunId, identity.nativeSessionId,
            native.approval, dispatch.decision, dispatch.expiresAtMs, operation);
          if (ack.resolved) await syncApproval(db, identity, run.nativeRunId, undefined, dispatch.commandId);
        } catch { /* Uncertain delivery. Observe again, never resend an allow. */ }
      }
      return 'pending';
    }
    if (run.state === 'waiting_approval') {
      await syncApproval(db, identity, run.nativeRunId);
      return 'pending';
    }
    if (native.status === 'running' && native.question) {
      if (!hermes.answerQuestion) return 'pending';
      const dispatch = await syncQuestion(db, identity, run.nativeRunId, native.question);
      if (dispatch && dispatch.promptId === native.question.promptId && dispatch.generation === native.question.generation) {
        try {
          const ack = await hermes.answerQuestion(run.nativeRunId, identity.nativeSessionId,
            native.question, dispatch.answer, dispatch.expiresAtMs, operation);
          if (ack.resolved) await syncQuestion(db, identity, run.nativeRunId, undefined, dispatch.commandId);
        } catch { /* A missing receipt is not permission to answer again. */ }
      }
      return 'pending';
    }
    if (execution.readNativeEvents && !run.stop_requested
      && !['closed', 'truncated', 'limited'].includes(run.nativeEventState)) {
      let page: NativeEventPage;
      try {
        const after = run.nativeCursor < 0 ? null : run.nativeCursor;
        page = await execution.readNativeEvents(run.nativeRunId, after, operation);
        if (!validNativeEventPage(page, after, run.nativeRunId)) throw new Error('invalid_native_page');
      } catch {
        // A transient stream failure is retried from the durable cursor while
        // running. It must never convert an independently proven result to loss.
        page = { events: [], state: 'unavailable' };
      }
      const follow = await recordNativeEvents(db, job, attemptId, run.nativeRunId, run.nativeCursor, page);
      if (follow === 'more') return 'pending';
    }
    if (native.status === 'queued' || native.status === 'running') return 'pending';
    if (native.status !== 'failed' && native.status !== 'completed') return reconcile('native_result_unconfirmed');

    if (!await execution.assertLive(operation)) return reconcile('execution_binding_unavailable');
    const reply = native.status === 'completed' ? await hermes.readReply(native, operation) : undefined;
    if (native.status === 'completed' && (!reply || reply.length > 256 * 1024)) {
      return reconcile('native_reply_unconfirmed');
    }
    // Persist the native result and exact stopped-writer proof before publishing
    // files. A Worker death during S3 transfer must leave a replayable terminal
    // connector record, independent of the expired execution/health grant.
    const proof = await execution.confirmTerminal(run.nativeRunId, operation);
    if (!proof || proof.writerExited !== true || proof.nativeRunId !== run.nativeRunId) {
      return reconcile('execution_writer_unconfirmed');
    }
    const servedModel = proof.servedModel;
    if ((servedModel !== undefined && !validModel(servedModel))
      || (native.model && servedModel && native.model !== servedModel)) {
      return reconcile('served_model_unconfirmed');
    }
    let diagnostic=native.status==='failed'?native.diagnostic:undefined;
    if (execution.files && !diagnostic) {
      if (!open.publishArtifacts) throw new Error('execution_outputs_unavailable');
      try {await publishOutputs(identity, execution, open.publishArtifacts, operation);}
      catch (error) {
        if (!(error instanceof RejectedOutput)) throw error;
        diagnostic='file_boundary';
      }
    }
    await refreshAfterExit();
    const persisted = await recordTerminal(db, job, attemptId, {
      nativeRunId: run.nativeRunId, writerExited: true,
      state: native.status === 'completed' && !diagnostic ? 'succeeded' : 'failed',
      ...(diagnostic ? { diagnostic } : reply ? { reply } : {}),
      ...(native.tokens ? { tokens: native.tokens } : {}),
      ...(validModel(native.model) ? { usageModel: native.model } : {}),
      ...(validModel(servedModel) ? { servedModel } : {}),
    });
    return persisted ? 'terminal' : await reconcile('execution_binding_unavailable');
  } catch (error) {
    if (error instanceof RetiredRefusal && !run.nativeRunId) return retire(error);
    if (error instanceof HermesExecutionError) throw error;
    // An unsupported method cannot prove whether a writer already started.
    if (startIssued && error instanceof HermesConnectorError && error.code === 'unsupported_operation') {
      return reconcile('native_operation_unsupported');
    }
    return startIssued ? await reconcile('native_result_unconfirmed') : 'pending';
  }
}
