import { createHash } from 'node:crypto';
import { loadHermesConnector } from '../../control-plane/workbench-connector/index.ts';
import { parseAssignmentIdentity } from '../../control-plane/workbench-connector/protocol.ts';
import { uuid } from './identity.mjs';
import { prepareInputs } from '../../control-plane/workbench-execution/prepare-inputs.ts';
import { readableArtifacts } from '../../control-plane/workbench-execution/read-artifacts.ts';
import { validManifest, validArtifacts, artifactManifest } from '../../control-plane/workbench-connector/file-protocol.ts';
import { flushProgress, followProgress, followSummary } from './events.mjs';
import { acceptsExecution } from '../../../packages/contracts/compatibility.ts';
import { assertDispatchLease, coldOffer } from './workspace-vm.mjs';

export async function openTargets(config) {
  const targets = new Map();
  const resources=new Set(), workspaces=new Set();
  for (const {runtimeInstanceId, workspaceVm, ...tls} of config.targets) {
    if (!uuid.test(runtimeInstanceId) || targets.has(runtimeInstanceId)) throw Error('invalid_target');
    const offer=workspaceVm===undefined ? undefined : coldOffer(runtimeInstanceId,workspaceVm);
    if (offer) {
      if (!config.workspaceBroker || resources.has(workspaceVm.resourceId) || workspaces.has(workspaceVm.workspaceId))
        throw Error('invalid_vm_target');
      resources.add(workspaceVm.resourceId);
      workspaces.add(workspaceVm.workspaceId);
    }
    targets.set(runtimeInstanceId,{connector:await loadHermesConnector(tls),offer,workspaceId:workspaceVm?.workspaceId});
  }
  return targets;
}

export async function observeTarget(config, id, connector, signal) {
  const info = await connector.ready(signal);
  const b = info.binding;
  if (b.runtimeInstanceId !== id || b.organizationId !== config.organizationId || b.projectId !== config.projectId
    || b.platformEpoch !== config.platformEpoch || b.executionTargetId !== config.executionTargetId) throw Error('connector_scope_changed');
  return info;
}

function identityFor(config, a, input, info) {
  const i = parseAssignmentIdentity(input.assignment);
  if (!validManifest({snapshotId:a.input_snapshot_id,files:input.files ?? []})
    || (input.files?.length && !info.acceptsInputs) || !uuid.test(input.session_id) || i.nativeSessionId !== 'harniqo_'+input.session_id
    || typeof input.native_resume !== 'boolean' || typeof input.prompt !== 'string' || !input.prompt.trim()
    || Buffer.byteLength(JSON.stringify({session_id:i.nativeSessionId,input:input.prompt})) > 65536
    || i.runId !== a.owner.run_id || i.attemptId !== a.owner.attempt_id
    || i.organizationId !== a.scope.organization_id || i.projectId !== a.scope.project_id
    || i.workspaceId !== a.workspace_id || i.runtimeInstanceId !== a.runtime_instance_id
    || i.inputSnapshotId !== a.input_snapshot_id || input.input_snapshot_id !== a.input_snapshot_id
    || i.configurationRevisionId !== a.configuration_revision_id || i.configurationSha256 !== a.configuration_sha256
    || i.deploymentRevisionId !== a.deployment_revision_id || i.platformEpoch !== a.binding.platform_epoch
    || i.leaseGeneration !== a.binding.lease_generation || i.executionTargetId !== config.executionTargetId
    || Object.entries(info.binding).some(([key,value])=>key !== 'inputSnapshotId' && i[key] !== value)
    || !info.ready || info.configurationSha256 !== a.configuration_sha256) throw Error('input_binding_mismatch');
  return i;
}

function stoppedResult(a, local, proof, state, output, observed) {
  if (proof?.writerExited !== true || proof.nativeRunId !== local.nativeRunId) throw Error('unconfirmed_writer');
  if (observed && (observed.nativeRunId!==local.nativeRunId || observed.nativeSessionId!==local.identity.nativeSessionId))
    throw Error('native_binding_changed');
  const model=observed?.model && proof.servedModel && observed.model!==proof.servedModel
    ? undefined : observed?.model ?? proof.servedModel;
  const usage={...(model ? {model} : {}),...(observed?.tokens ? {tokens:observed.tokens} : {})};
  return {...followSummary(local),...(model || observed?.tokens ? {model_usage:usage} : {}),state,output_text:output,native_session_id:local.identity.nativeSessionId,native_run_id:local.nativeRunId,
    stop_proof:{resource_identity:a.resource_identity, runtime_instance_id:a.runtime_instance_id,
      attempt_id:a.owner.attempt_id,writer_exited:true}};
}

async function naturalResult(a, local, execution, run, signal, publish) {
  const succeeded=run.status==='completed';
  const text=succeeded ? await execution.hermes.readReply(run,signal) : '';
  // Request physical exit even when the returned text cannot be represented by the RunOutput contract.
  const proof=await execution.confirmTerminal(local.nativeRunId,signal);
  const representable=typeof text==='string' && (!succeeded || text.length>0) && text.isWellFormed()
    && !text.includes('\0') && Buffer.byteLength(text)<=a.limits.max_output_bytes
    && (text.length<=262144 || Array.from(text).length<=262144);
  const diagnostic='native_reply_unrepresentable';
  const message=representable ? text : a.limits.max_output_bytes>=diagnostic.length ? diagnostic : '!';
  const result=stoppedResult(a,local,proof,succeeded && representable ? 'succeeded' : 'failed',message,run);
  if (execution.files) {
    const {files}=await execution.files.listArtifacts(signal);
    if (!validArtifacts(files) || new Set(files.map(f=>f.filename)).size!==files.length ||
        files.reduce((n,f)=>n+f.byteSize,Buffer.byteLength(message))>a.limits.max_output_bytes) {
      return {...result,state:'failed',output_text:a.limits.max_output_bytes>=23 ? 'invalid_output_manifest' : '!'};
    }
    if (files.length) {
      if (!publish) {
        // Authority was withdrawn while the native writer completed. Never
        // upload under a stale lease or acknowledge unpublished bytes.
        return {...result,state:'failed',output_text:a.limits.max_output_bytes>=24 ? 'artifact_transfer_fenced' : '!'};
      }
      await publish(files,readableArtifacts(execution.files,files));
    }
    local.publishedFiles=files;
  }
  return result;
}

export async function acknowledgePublishedArtifacts(config, a, local, connector, signal) {
  await observeTarget(config,a.runtime_instance_id,connector,signal);
  const execution=await connector(local.identity,signal);
  if (!execution?.files) throw Error('artifact_ack_unconfirmed');
  const receipt=await execution.files.acknowledgeArtifacts(local.publishedFiles ?? [],signal);
  if (!receipt.acknowledged) throw Error('artifact_ack_unconfirmed');
}

// Perform at most one durable native transition. Native start is preceded by a durable intent;
// a lost response is recovered read-only from the existing connector's per-Attempt journal.
export async function stepHermes({config, platform, a, local, save, input, readInputFile, publish, sendEvents, started, approval, question, connector, signal, stopping=false}) {
  const progress={a,local,send:sendEvents,save};
  if (!stopping && local.pendingEvents) await flushProgress(progress);
  const info = await observeTarget(config,a.runtime_instance_id,connector,signal);
  // A cold VM was offered before the guest existed. Recheck warm agents
  // here too, since a connector may have changed after the offer.
  if (!stopping && !local.startIntent && !local.nativeRunId && !acceptsExecution(platform,info.components)) {
    local.stop = true;
    save(local);
    throw Error('version_incompatible');
  }
  if (!local.identity) {
    if (stopping) return;
    const value = await input(info.components);
    local.identity = identityFor(config,a,value,info);
    local.inputDigest=createHash('sha256').update(artifactManifest(value.files ?? [])).digest('hex');
    local.requestHash = createHash('sha256').update(JSON.stringify([local.identity.nativeSessionId,value.prompt,a.owner.attempt_id])).digest('hex');
    save(local);
  }
  const id = local.identity;
  if (local.startIntent && !local.nativeRunId) {
    const known = await connector.lookupStart(id,local.requestHash,signal);
    if (!known.nativeRunId) throw Error('native_start_unconfirmed');
    local.nativeRunId=known.nativeRunId;
    save(local);
  }
  if (!local.nativeRunId && stopping) return;
  // The native open can allocate a private deadline lease. Fence it behind current platform authority.
  if (!stopping && local.nativeRunId && !local.startAcknowledged) {
    const receipt=await started(local.nativeRunId,id.nativeSessionId);
    if (receipt.run_id!==a.owner.run_id || receipt.native_run_id!==local.nativeRunId) throw Error('invalid_native_ack');
    local.startAcknowledged=true;
    save(local);
  }
  if (!stopping) assertDispatchLease(a,signal);
  const execution = await connector(id,signal);
  if (!execution) throw Error('runtime_unavailable');
  if (!local.nativeRunId) {
    const value = await input(info.components);
    identityFor(config,a,value,info);
    const digest=createHash('sha256').update(JSON.stringify([id.nativeSessionId,value.prompt,a.owner.attempt_id])).digest('hex');
    if (digest !== local.requestHash || !await execution.assertLive(signal)) throw Error('native_input_changed');
    if (value.native_resume && !await execution.hasNativeSession(signal)) {
      // A negative lookup includes the connector's retirement acknowledgement.
      // Save before reporting so recovery never opens a replacement Session.
      local.result = { state:'failed', continuation_refusal:'native_session_unavailable', native_session_id:id.nativeSessionId,
        stop_proof:{resource_identity:a.resource_identity,runtime_instance_id:a.runtime_instance_id,
          attempt_id:a.owner.attempt_id,writer_exited:true} };
      save(local);
      return;
    }
    const files=value.files ?? [];
    const manifestDigest=createHash('sha256').update(artifactManifest(files)).digest('hex');
    if (local.inputDigest ? local.inputDigest!==manifestDigest : files.length>0) throw Error('native_input_changed');
    await prepareInputs(id,execution,async()=>({
      snapshotId:value.input_snapshot_id,
      files:files.map(file=>({...file,read:(requestSignal,offset)=>readInputFile(file,requestSignal,info.components,offset)})),
    }),signal);
    const attached = await execution.hermes.attach(id.nativeSessionId,undefined,signal);
    if (attached.nativeSessionId !== id.nativeSessionId || !await execution.assertLive(signal)) throw Error('native_binding_changed');
    assertDispatchLease(a,signal);
    local.startIntent = true;
    save(local);
    try {
      assertDispatchLease(a,signal);
    } catch (error) {
      // Only this window is known not to have reached the connector. After
      // invoking start, even a timeout requires read-only receipt recovery.
      delete local.startIntent;
      save(local);
      throw error;
    }
    const receipt=await execution.hermes.start({nativeSessionId:id.nativeSessionId,text:value.prompt,idempotencyKey:id.attemptId},signal);
    if (!/^run_[0-9a-f]{32}$/u.test(receipt.nativeRunId)) throw Error('native_start_unconfirmed');
    local.nativeRunId=receipt.nativeRunId;
    save(local);
    return;
  }
  if (stopping) {
    const proof=await execution.requestStop(local.nativeRunId,signal);
    // Native completion can race with cancellation. Preserve any independently observed terminal outcome.
    if (!proof) {
      const observed=await execution.hermes.inspect(local.nativeRunId,id.nativeSessionId,signal);
      if (observed.status !== 'completed' && observed.status !== 'failed') throw Error('unconfirmed_writer');
      local.result=await naturalResult(a,local,execution,observed,signal);
      save(local);
      return;
    }
    // The stop proof is independent of usage. Read only the journaled
    // cancelled observation for the same native Run, never a Session total.
    let frozen;
    try {
      const observed=await execution.hermes.inspect(local.nativeRunId,id.nativeSessionId,
        AbortSignal.any([signal,AbortSignal.timeout(1000)]));
      if (observed.status==='cancelled' && observed.nativeRunId===local.nativeRunId &&
          observed.nativeSessionId===id.nativeSessionId) frozen=observed;
    } catch { /* Keep unknown counters when no attributable reading is available. */ }
    local.result=stoppedResult(a,local,proof,'cancelled','',frozen);
    save(local);
    return;
  }
  const run=await execution.hermes.inspect(local.nativeRunId,id.nativeSessionId,signal);
  if (local.awaitingInput && !run.question) {
    await question(local.nativeRunId);
    delete local.awaitingInput;
    save(local);
  }
  if (run.status==='waiting_for_approval' && run.approval && execution.hermes.respondApproval) {
    // Persist only the need to reconcile. Never spool an allow for replay.
    if (!local.awaitingApproval) { local.awaitingApproval=true; save(local); }
    const prompt=run.approval;
    const dispatch=await approval(local.nativeRunId,prompt);
    if (!dispatch) return;
    if (dispatch.promptId!==prompt.promptId || dispatch.generation!==prompt.generation ||
        dispatch.parametersSha256!==prompt.parametersSha256 || prompt.attemptId!==id.attemptId ||
        Date.now()>=dispatch.expiresAtMs) throw Error('invalid_approval_ack');
    assertDispatchLease(a,signal);
    const result=await execution.hermes.respondApproval(local.nativeRunId,id.nativeSessionId,prompt,
      dispatch.decision,dispatch.expiresAtMs,signal);
    if (result.resolved) await approval(local.nativeRunId,undefined,dispatch.commandId);
    return;
  }
  if (local.awaitingApproval) {
    await approval(local.nativeRunId);
    delete local.awaitingApproval;
    save(local);
  }
  if (run.status==='waiting_for_approval') return;
  if (run.status==='running' && run.question) {
    if (!execution.hermes.answerQuestion) throw Error('invalid_question_ack');
    if (!local.awaitingInput) { local.awaitingInput=true; save(local); }
    const prompt=run.question;
    const dispatch=await question(local.nativeRunId,prompt);
    if (!dispatch) return;
    if (dispatch.promptId!==prompt.promptId || dispatch.generation!==prompt.generation ||
        Date.now()>=dispatch.expiresAtMs) throw Error('invalid_question_ack');
    assertDispatchLease(a,signal);
    const result=await execution.hermes.answerQuestion(local.nativeRunId,id.nativeSessionId,prompt,
      dispatch.answer,dispatch.expiresAtMs,signal);
    if (result.resolved) await question(local.nativeRunId,undefined,dispatch.commandId);
    return;
  }
  if (await followProgress(progress,execution,signal)) return;
  if (run.status !== 'completed' && run.status !== 'failed') return;
  local.result=await naturalResult(a,local,execution,run,signal,publish);
  save(local);
}
