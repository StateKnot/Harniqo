import { randomUUID, X509Certificate } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { contractValidator } from '../../../packages/contracts/validation.ts';
import { ensureIdentity, transport, uuid } from './identity.mjs';
import { openState, privateFile, storageFull } from './state.mjs';
import { acknowledgePublishedArtifacts, observeTarget, openTargets, stepHermes } from './hermes.mjs';
import { gradingConfiguration, gradingPool } from './grading.mjs';
import { managedReader } from './managed-vm.mjs';
import { openBroker, recoveryReceipt, stepWorkspaceVm, verifyVmLease, vmStopReport } from './workspace-vm.mjs';
import { acceptsComponent, acceptsExecution, contractVersion, supportedPlatform } from '../../../packages/contracts/compatibility.ts';
import release from '../../../package.json' with {type:'json'};

const validateQuestion = contractValidator('RunnerQuestionReceipt');
const validateApproval = contractValidator('RunnerApprovalReceipt');
const validateAssignment = contractValidator('Assignment');
function publicConfig(config) {
  const { platformId, platformEpoch, organizationId, projectId, executionTargetId, buildId, targets } = config;
  if (![platformId,platformEpoch,organizationId,projectId,executionTargetId].every(id => uuid.test(id))
    || typeof buildId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/u.test(buildId) || !Array.isArray(targets) || targets.length>128
    || ![config.stateDirectory,config.platformCaFile,config.tokenFile].every(p=>typeof p==='string' && isAbsolute(p))) throw Error('invalid_runner_config');
  return JSON.stringify([config.platformOrigin,platformId,platformEpoch,organizationId,projectId,executionTargetId]);
}

function trustedAssignment(a, config, offered, recovery=false) {
  if (!validateAssignment(a) || !offered.includes(a.runtime_instance_id) || a.owner.kind!=='agent_attempt'
    || a.scope.organization_id!==config.organizationId || a.scope.project_id!==config.projectId
    || a.binding.platform_epoch!==config.platformEpoch || (!recovery && Date.parse(a.lease_expires_at)<=Date.now())
    || a.execution_grants.some(g=>!equal(g.scope,a.scope)||!equal(g.owner,a.owner)||!equal(g.binding,a.binding)
      || g.workspace_id!==a.workspace_id || g.runtime_instance_id!==a.runtime_instance_id
      || Date.parse(g.expires_at)>Date.parse(a.lease_expires_at) || Date.parse(g.expires_at)<=Date.parse(g.issued_at))) throw Error('invalid_assignment');
}

function immutable(a) {
  const {lease_expires_at, execution_grants, broker_lease, ...fixed}=a;
  return fixed;
}
function fenced(error) { return [401,403,404,409,410,412,426].includes(error?.status); }
const authDenied = error => [401,403].includes(error?.status);
const short = (signal,ms) => AbortSignal.any([signal,AbortSignal.timeout(ms)]);

async function configuration(config) {
  const pin = publicConfig(config);
  const post = transport(config.platformOrigin,await privateFile(config.platformCaFile,262144,false));
  const fixedBroker=openBroker(config.workspaceBroker);
  const managed=await managedReader(config);
  const connectors = await openTargets(config);
  return {pin,post,fixedBroker,managed,connectors,verification:config.verification};
}

// Validate the first enrollment without contacting the platform, binding grading
// sockets, or creating the durable identity and claim database.
export async function checkInstallation(config, role) {
  const {managed,connectors,verification}=await configuration(config);
  const issuer=new X509Certificate(await privateFile(config.platformCaFile,262144,false));
  if(issuer.validFromDate.getTime()>Date.now()||issuer.validToDate.getTime()<=Date.now()) throw Error('invalid_runner_trust');
  if(role==='grading' && verification) await gradingConfiguration(config);
  else if(role!=='execution'||verification||(!managed&&!connectors.size)) throw Error('invalid_runner_role');
  if(!/^[A-Za-z0-9_-]{43}$/u.test((await privateFile(config.tokenFile,256)).trim())) throw Error('invalid_enrollment_token');
}

export async function checkUpgrade(config) {
  const {managed,pin}=await configuration(config);
  if(!managed || config.verification) throw Error('not_managed_runner');
  const state=await openState(config.stateDirectory,pin,true);
  try {
    if(state.value('identity')?.runner_id!==config.managedWorkspaces.runnerId) throw Error('unexpected_runner_identity');
    if(state.assignments().length) throw Error('runner_not_drained');
  } finally { state.close(); }
}

export async function startSupervisor(config,{signal,existingOnly=false,onIssue=code=>console.error('Harniqo Runner: '+code)}={}) {
  if (!signal) throw Error('shutdown_signal_required');
  const {pin,post,fixedBroker,managed,connectors,verification}=await configuration(config);
  const state = await openState(config.stateDirectory,verification ? JSON.stringify(['grading',pin,verification.runnerId]) : pin,existingOnly);
  signal=AbortSignal.any([signal,state.storageFailure]);
  let grading;
  const jobs = new Map();
  let identity, platform, handshaken=false, authFailure=false, claiming;
  let rotation;
  async function call(path,body,options={}) {
    state.storageFailure.throwIfAborted();
    const previous=identity;
    try { return await post(path,body,{identity:previous,signal,...options}); }
    catch (error) {
      // Rotation fences the old leaf. Retry an idempotent control request only after a successful local switch.
      if (!authDenied(error)) throw error;
      await rotation;
      if (!identity || identity.certificate_pem===previous?.certificate_pem) throw error;
      return await post(path,body,{identity,signal,...options});
    }
  }
  const update = (a,local) => state.update(a,local);
  async function advance(a,local) {
    const base = '/runner/v1/assignments/'+a.id+'/';
    const leaseRequest = {binding:a.binding,build_id:config.buildId};
    let stopping = !!local.stop || authFailure || Date.parse(a.lease_expires_at)<=Date.now();
    const target=connectors.get(a.runtime_instance_id);
    const {vmLaunch,vmSlot}=local;
    const broker=target?.broker??fixedBroker;
    if (managed && vmLaunch && !target && !local.vmStopProof) throw Error('restore_vm_broker');
    const targetChanged=vmLaunch && (!equal(target?.offer?.vm_slot,vmSlot)
      || target.workspaceId!==a.workspace_id || target.offer.configuration_sha256!==a.configuration_sha256);
    if (targetChanged) stopping=true;
    let authorized=false;
    if (handshaken && !local.result && !local.stop && !targetChanged) {
      try {
        const renewed=await call(base+'renew',leaseRequest);
        trustedAssignment(renewed,config,[a.runtime_instance_id]);
        if (!equal(immutable(a),immutable(renewed))) throw Error('assignment_changed');
        if (vmLaunch) verifyVmLease(renewed,'renewal',vmSlot,vmLaunch);
        else if (renewed.broker_lease) throw Error('vm_lease_mismatch');
        a=renewed;
        update(a,local);
        stopping=false;
        authorized=true;
      } catch (error) {
        if (error.status===410 && !vmLaunch && !local.startIntent && !local.nativeRunId) { state.release(a.id); return; }
        stopping ||= fenced(error) || Date.parse(a.lease_expires_at)<=Date.now();
        if (!stopping) throw error;
      }
    }
    if (stopping && !local.stop) { local.stop=true; update(a,local); }
    if (!vmLaunch && !local.result && stopping && !local.startIntent && !local.nativeRunId && local.claimRequestId) {
      // A read-only claim lookup can confirm that the control plane reconciled an unstarted Run.
      // Renewing a stopped operation here could indefinitely extend a lease we will never use.
      if (handshaken) {
        try { await call('/runner/v1/assignments:claim',{request_id:local.claimRequestId,build_id:config.buildId,runtime_proofs:[]}); }
        catch (error) { if (error.status===410) state.release(a.id); else throw error; }
      }
      return;
    }
    const remaining= Math.min(Date.parse(a.lease_expires_at), vmLaunch ? a.broker_lease.claims.expires_at*1000 : Infinity)-Date.now();
    const op = stopping ? short(signal,10000) : short(signal, Math.max(1,Math.min(15000,remaining)));
    const run=async()=>{
      if (!target?.connector) throw Error('restore_assigned_connector');
      await stepHermes({config,platform,a,local,connector:target.connector,signal:op,stopping,save:item=>update(a,item),
        readInputFile:(file,signal,components)=>call(base+'input/'+file.uploadId,{...leaseRequest,components},{signal,binary:true,timeout:30000}),
        sendEvents:batch=>call('/runner/v1/events:batch',batch,{signal:op}),
        publish:async(files,artifacts)=>{
          const missing=async()=>{
            const receipt=await call(base+'artifacts',{...leaseRequest,files},{signal:op});
            const ids=receipt?.missing;
            if (!Array.isArray(ids) || ids.length>files.length || new Set(ids).size!==ids.length ||
                ids.some(id=>!files.some(file=>file.uploadId===id))) throw Error('artifact_ack_unconfirmed');
            return ids;
          };
          const pending=await missing();
          for (const file of artifacts) {
            if (!pending.includes(file.uploadId)) continue;
            const receipt=await call(base+'artifacts/'+file.uploadId,leaseRequest,{signal:op,upload:file,timeout:25000});
            if (receipt!==null) throw Error('artifact_ack_unconfirmed');
          }
          if (pending.length && (await missing()).length) throw Error('artifact_ack_unconfirmed');
        },
        input:components=>call(base+'input',{...leaseRequest,components},{signal:op}),
        question:async(native_run_id,prompt,received_command_id)=>{
          const receipt=await call(base+'question',{...leaseRequest,native_run_id,prompt,received_command_id},{signal:op});
          if (!validateQuestion(receipt) || receipt.native_run_id!==native_run_id) throw Error('invalid_question_ack');
          return receipt.dispatch;
        },
        approval:async(native_run_id,prompt,received_command_id)=>{
          const receipt=await call(base+'approval',{...leaseRequest,native_run_id,prompt,received_command_id},{signal:op});
          if (!validateApproval(receipt) || receipt.native_run_id!==native_run_id) throw Error('invalid_approval_ack');
          return receipt.dispatch;
        },
        started:(nativeRunId,nativeSessionId)=>call(base+'started',
          {...leaseRequest,native_run_id:nativeRunId,native_session_id:nativeSessionId},{signal:op})});
    };
    const ackFiles=()=>acknowledgePublishedArtifacts(config,a,local,target.connector,op);
    if (vmLaunch) {
      if (!broker && !local.vmStopProof) throw Error('restore_vm_broker');
      await stepWorkspaceVm({a,local,authorized,stopping,broker,signal:op,save:item=>update(a,item),run,ackFiles,
        lookupStart:targetChanged ? undefined : target.connector.lookupStart});
      if (!local.vmStopProof || !handshaken) return;
      if (!local.vmStopAcknowledged) {
        const receipt=await call(base+'vm-stopped',{...leaseRequest,...vmStopReport(local)});
        if (receipt?.run_id!==a.owner.run_id || receipt.attempt_id!==a.owner.attempt_id) throw Error('vm_stop_unconfirmed');
        local.vmStopAcknowledged=true;
        update(a,local);
      }
      if (!local.result) { state.release(a.id); return; }
    } else if (!local.result && (authorized || stopping)) {
      await run();
    }
    if (local.result && handshaken && !local.committed) {
      const receipt=await call(base+'complete',{...leaseRequest,result:local.result});
      if (receipt?.run_id!==a.owner.run_id || receipt.state!==local.result.state) throw Error('terminal_receipt_mismatch');
      local.committed=true;
      update(a,local);
    }
    if (local.committed) {
      if ((local.publishedFiles || local.ackEmptyArtifacts) && !vmLaunch) await acknowledgePublishedArtifacts(config,a,local,target.connector,short(signal,10000));
      state.release(a.id);
    }
  }
  const diagnostics=new Set(['native_start_unconfirmed','native_reply_unconfirmed','unconfirmed_writer','native_binding_changed',
    'input_binding_mismatch','progress_ack_unconfirmed','artifact_ack_unconfirmed','runtime_unavailable','restore_assigned_connector','unexpected_platform','version_incompatible','unexpected_runner_identity',
    'invalid_assignment','invalid_runner_certificate','connector_scope_changed','unoffered_assignment',
    'vm_lease_mismatch','restore_vm_broker','vm_lease_expired','vm_provisioning','vm_stop_unconfirmed','vm_broker_unconfirmed','vm_renew_unconfirmed']);
  const scheduled = err => {
    if (!signal.aborted) onIssue(err?.status ? 'platform_request_'+err.status
      : diagnostics.has(err?.message) ? err.message : 'operation_unconfirmed',err);
  };
  let offerCursor=0;
  async function claim() {
    let pending = state.value('claim');
    const replay=!!pending;
    if (!pending) {
      const busy = new Set(state.assignments().map(({assignment})=>assignment.runtime_instance_id));
      const proofs = await Promise.all([...connectors].filter(([id,item])=>!busy.has(id) && !item.unavailable).map(async ([id,{offer,connector}]) => {
        if (offer) return {...offer,file_protocol_version:2};
        try {
          const observation=await observeTarget(config,id,connector,short(signal,4000));
          if (observation.ready && !acceptsExecution(platform,observation.components)) {
            scheduled(Error('version_incompatible'));
            return undefined;
          }
          if (observation.ready && /^[0-9a-f]{64}$/u.test(observation.configurationSha256))
            return {runtime_instance_id:id,configuration_sha256:observation.configurationSha256,
              ...(observation.acceptsInputs ? {file_protocol_version:2} : {})};
        } catch { return undefined; }
      }));
      const all=proofs.filter(Boolean);
      const ready=all.slice(offerCursor % (all.length || 1)).concat(all.slice(0,offerCursor % (all.length || 1))).slice(0,50);
      offerCursor=(offerCursor+ready.length) % (all.length || 1);
      if (!ready.length) return;
      pending={request_id:randomUUID(),build_id:config.buildId,runtime_proofs:ready};
      state.save('claim',pending);
    }
    let a;
    try { a=await call('/runner/v1/assignments:claim',replay ? {...pending,build_id:config.buildId,runtime_proofs:[]} : pending,{timeout:35000}); }
    catch (error) {
      if (error.status===410) { state.save('claim',null); return; }
      throw error;
    }
    if (a===null) { state.save('claim',null); return; }
    const offered=pending.runtime_proofs.find(i=>i.runtime_instance_id===a.runtime_instance_id && i.configuration_sha256===a.configuration_sha256);
    if (!offered) throw Error('unoffered_assignment');
    trustedAssignment(a,config,[offered.runtime_instance_id],true);
    if (offered.vm_slot) {
      const vmLaunch=verifyVmLease(a,'assignment',offered.vm_slot);
      state.accept(a,{vmLaunch,vmSlot:offered.vm_slot});
    } else {
      if (a.broker_lease) throw Error('vm_lease_mismatch');
      state.accept(a);
    }
  }
  async function refresh() {
    const prior=identity;
    rotation=ensureIdentity(state,post,config.tokenFile,signal).then(next=>{identity=next;});
    try { await rotation; } finally { rotation=undefined; }
    if (grading && verification.runnerId!==identity.runner_id) throw Error('unexpected_runner_identity');
    if (!grading || !handshaken || prior?.certificate_pem!==identity.certificate_pem) {
      const metadata = await call('/runner/v1/handshakes',{component:'runner',build_id:config.buildId,
        software_version:release.version,supported_contract_versions:[contractVersion]}).catch(error=>{
          if (error.status===409) throw Error('version_incompatible');
          throw error;
        });
      if (!supportedPlatform(metadata) || !acceptsComponent(metadata,'runner',release.version,[contractVersion]))
        throw Error('version_incompatible');
      if (metadata.platform_id!==config.platformId || metadata.platform_epoch!==config.platformEpoch) {
        authFailure=true;
        throw Error('unexpected_platform');
      }
      platform=metadata;
    }
    const capacity=grading?.capacity ?? (managed ? await managed(identity.runner_id,connectors,state,scheduled) : connectors.size);
    await call('/runner/v1/heartbeats',{capacity,build_id:config.buildId});
    handshaken=true;
    authFailure=false;
  }
  let refreshAfter=0, refreshing;
  try {
    if (existingOnly && (!managed || verification || state.value('identity')?.runner_id!==config.managedWorkspaces.runnerId))
      throw Error('unexpected_runner_identity');
    if (verification) grading=await gradingPool(config,state);
    if (managed && state.value('identity')) await managed(state.value('identity').runner_id,connectors,state,scheduled);
    while (!signal.aborted) {
      if (!refreshing && Date.now()>=refreshAfter) {
        refreshing=refresh().catch(error=>{ handshaken=false; authFailure ||= authDenied(error); scheduled(error); })
          .finally(()=>{refreshAfter=Date.now()+4000; refreshing=undefined;});
      }
      if (grading) {
        grading.tick({post:call,signal,online:handshaken,onIssue,scheduled});
        await delay(850,undefined,{signal}).catch(()=>{});
        continue;
      }
      for (const {assignment,local} of state.assignments()) {
        if (!jobs.has(assignment.id)) jobs.set(assignment.id,advance(assignment,local)
          .catch(scheduled).finally(()=>jobs.delete(assignment.id)));
      }
      if (handshaken && !claiming && (state.value('claim') || state.assignments().length<Math.min(config.managedWorkspaces?.capacity??128,connectors.size)))
        claiming=claim().catch(scheduled).finally(()=>{claiming=undefined;});
      await delay(850,undefined,{signal}).catch(()=>{});
    }
  } finally {
    await Promise.allSettled([refreshing,claiming,grading?.close(),...jobs.values()]);
    try { state.close(); } finally { state.storageFailure.throwIfAborted(); }
  }
}

async function exportVmStop(config,runId,path) {
  if (config.verification || !uuid.test(runId) || !isAbsolute(path)) throw Error('invalid_export');
  const state=await openState(config.stateDirectory,publicConfig(config),true);
  try {
    const found=state.assignments().filter(({assignment})=>assignment.owner?.run_id===runId);
    if (found.length!==1) throw Error('missing_or_ambiguous_run');
    const {assignment:a,local}=found[0];
    trustedAssignment(a,config,[a.runtime_instance_id],true);
    const receipt=recoveryReceipt(a,local);
    await writeFile(path,JSON.stringify(receipt)+'\n',{flag:'wx',mode:0o600,flush:true});
  } finally {state.close();}
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const shutdown=new AbortController();
  process.once('SIGTERM',()=>shutdown.abort());
  process.once('SIGINT',()=>shutdown.abort());
  try {
    const config=JSON.parse(await privateFile(process.argv[2],131072));
    if (process.argv.length===6 && process.argv[3]==='--export-vm-stop') {
      await exportVmStop(config,process.argv[4],process.argv[5]);
      console.log('VM stop receipt exported. Control plane verification required.');
    } else if(process.argv.length===5&&process.argv[3]==='--check-install') {
      await checkInstallation(config,process.argv[4]);
      console.log('Runner installation configuration checked. No enrollment attempted.');
    } else if(process.argv.length===4 && process.argv[3]==='--installed') {
      const installed=JSON.parse(await readFile(new URL('../../../release.json',import.meta.url),'utf8'));
      if(installed.identity!=='runner'||!/^[a-f0-9]{40}$/u.test(installed.revision)) throw Error('invalid_runner_release');
      await startSupervisor({...config,buildId:installed.revision},{signal:shutdown.signal,existingOnly:true});
    } else if(process.argv.length===3) await startSupervisor(config,{signal:shutdown.signal});
    else throw Error('invalid_arguments');
  }
  catch (error) {
    if (process.argv[3]==='--export-vm-stop') {
      console.error('VM stop export failed. Check the offline ledger, pending receipt, Run ID and unused output path.');
      process.exitCode=1;
    } else if (storageFull(error)) {
      console.error('Harniqo Runner: supervisor_storage_full. Restore free space and restart with the same state directory.');
      process.exitCode=73;
    } else {
      console.error('Harniqo Runner could not start with this configuration and state directory.');
      process.exitCode=1;
    }
  }
}
