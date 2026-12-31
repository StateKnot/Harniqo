import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contractValidator } from '../../../packages/contracts/validation.ts';
import { uuid } from './identity.mjs';

const validSlot=contractValidator('WorkspaceVmSlot');
const validStop=contractValidator('WorkspaceVmStoppedProof');
const scopeKeys=['resource_id','organization_id','workspace_id','attempt_id','template_id','configuration_sha256','recovery_generation'];
const root=fileURLToPath(new URL('../../../',import.meta.url));

export function coldOffer(id, vm) {
  if (!vm || typeof vm!=='object') throw Error('invalid_vm_target');
  const slot={resource_id:vm.resourceId,template_id:vm.templateId,configuration_sha256:vm.brokerConfigurationSha256};
  if (!validSlot(slot) || !uuid.test(vm.workspaceId) || !/^[0-9a-f]{64}$/u.test(vm.configurationSha256)) throw Error('invalid_vm_target');
  return {runtime_instance_id:id,configuration_sha256:vm.configurationSha256,vm_slot:slot};
}

export function dispatchDeadline(a) {
  const assignment=Date.parse(a.lease_expires_at);
  return a.broker_lease ? Math.min(assignment,a.broker_lease.claims.expires_at*1000) : assignment;
}

// An event loop timeout may not have fired after a slow journal write or
// broker reply. Check wall time at dispatch, never on the stop/proof path.
export function assertDispatchLease(a,signal) {
  signal.throwIfAborted();
  if (!(Date.now()<dispatchDeadline(a))) throw Error(a.broker_lease?'vm_lease_expired':'assignment_lease_expired');
}

export function verifyVmLease(a, purpose, slot, launch) {
  const lease=a.broker_lease, c=lease?.claims;
  if (!c || lease.purpose!==purpose || !slot || a.resource_identity!==slot.resource_id || c.resource_id!==slot.resource_id
    || c.template_id!==slot.template_id || c.configuration_sha256!==slot.configuration_sha256
    || c.organization_id!==a.scope.organization_id || c.workspace_id!==a.workspace_id || c.attempt_id!==a.owner.attempt_id
    || c.expires_at<=c.issued_at || c.expires_at*1000>Date.parse(a.lease_expires_at)
    || (launch && (scopeKeys.some(key=>launch[key]!==c[key]) || c.generation<=launch.generation))) throw Error('vm_lease_mismatch');
  return c;
}

// Run the credential-checking SOCK_SEQPACKET client in our service UID. Only the four
// broker operations cross the process boundary. Neither stdin nor stderr enters the log.
export function openBroker(options) {
  if (!options) return undefined;
  const {directory,uid,gid}=options;
  if (typeof directory!=='string' || !isAbsolute(directory)
    || ![uid,gid].every(id=>Number.isSafeInteger(id) && id>0 && id<4294967295)) throw Error('invalid_vm_broker');
  return (operation, envelope, signal, cause)=>{
    const wire=JSON.stringify({operation,envelope,...(cause && {cause})});
    if (Buffer.byteLength(wire)>16384) throw Error('invalid_broker_request');
    return new Promise((resolve,reject)=>{
      const child=execFile('/usr/bin/python3',['-B','-E','-s','-m','apps.runner.resource_broker.workspace_client',
        '--directory',directory,'--uid',String(uid),'--gid',String(gid)],{
        cwd:root,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},encoding:'utf8',signal,timeout:30000,maxBuffer:16384,
      },(error,stdout)=>{
        if (!error) {
          try { const message=JSON.parse(stdout); if (message.observation) {resolve(message.observation); return;} } catch {}
        }
        reject(Error('vm_broker_unconfirmed'));
      });
      child.stdin.on('error',()=>{}); // Only the completed bridge reply establishes an outcome.
      child.stdin.end(wire);
    });
  };
}

function verifyStop(proof,launch) {
  if (!validStop(proof) || scopeKeys.some(k=>proof[k]!==launch[k]) || proof.generation<launch.generation)
    throw Error('vm_stop_unconfirmed');
}

function inspect(observation, launch) {
  if (!observation || observation.resource_id!==launch.resource_id || observation.recovery_generation!==launch.recovery_generation
    || !Number.isSafeInteger(observation.generation) || observation.generation<launch.generation
    || !['running','stopped','reconciling'].includes(observation.state)) throw Error('vm_broker_unconfirmed');
  if (observation.state==='stopped') {
    const proof=observation.signed_stop;
    verifyStop(proof,launch);
    if (proof.generation!==observation.generation) throw Error('vm_stop_unconfirmed');
  }
  return observation;
}

// A fenced Runner may still have an unacknowledged signed stop on disk.
// Export no other ledger data. The control plane verifies the signature.
export function recoveryReceipt(a,local) {
  const proof=local.vmStopProof, launch=local.vmLaunch;
  if (!launch || !proof || local.stop!==true || local.vmStopAcknowledged || local.committed || local.result)
    throw Error('no_pending_vm_stop');
  const renewed=a.broker_lease?.purpose==='renewal';
  const current=verifyVmLease(a,renewed?'renewal':'assignment',local.vmSlot,renewed?launch:undefined);
  // A renewal may have reached disk but never reached the Broker.
  verifyStop(proof,renewed?launch:current);
  if (proof.generation>current.generation) throw Error('vm_stop_unconfirmed');
  if (proof.method==='libvirt_absent_without_dispatch' && (local.vmRunning || local.startIntent || local.nativeRunId))
    throw Error('vm_dispatch_contradiction');
  return {assignment_id:a.id,binding:a.binding,proof};
}

// Retry this report from the durable journal. A native start is evidence of an
// attempted instruction only. It never substitutes for a result or host proof.
export function vmStopReport(local) {
  const report={proof:local.vmStopProof,abandon:!local.result};
  if (!local.result && local.startIntent) {
    report.interruption=local.nativeRunId
      ? {native_session_id:local.identity.nativeSessionId,native_run_id:local.nativeRunId}
      : {unconfirmed:true};
  }
  return report;
}

// One durable launch per Assignment. The original signed ticket must outlive each renewed
// assignment: observe/revoke use it to fence exactly the old writer, even after its deadline.
export async function stepWorkspaceVm({a,local,broker,save,signal,authorized,stopping,run,ackFiles,lookupStart}) {
  const launch=local.vmLaunch;
  const call=async(op,ticket,why)=>inspect(await broker(op,ticket,signal,why),launch);
  function stopped(observation) {
    local.vmStopProof=observation.signed_stop;
    local.stop=true;
    save(local);
  }
  if (local.vmStopProof) return;
  if (local.result && (local.publishedFiles || local.ackEmptyArtifacts) && !stopping) {
    await ackFiles();
    delete local.publishedFiles;
    local.ackEmptyArtifacts=false;
    save(local);
  }
  if (local.result || stopping || (!local.vmRunning && launch.expires_at*1000<=Date.now())) {
    local.stop=true;
    save(local);
    if (lookupStart && local.vmRunning && !local.result && local.startIntent && !local.nativeRunId && !local.vmLookupDone) {
      // Read the exact per-Attempt receipt before teardown destroys the boot
      // journal. Never open a new grant, wait on platform I/O or retry a start.
      const lookupSignal=AbortSignal.any([signal,AbortSignal.timeout(750)]);
      let receipt;
      try { receipt=await lookupStart(local.identity,local.requestHash,lookupSignal); }
      catch { /* Missing guest evidence cannot prevent a host stop. */ }
      if (/^run_[0-9a-f]{32}$/u.test(receipt?.nativeRunId)) local.nativeRunId=receipt.nativeRunId;
      local.vmLookupDone=true;
      save(local);
    }
    const observation=await call('revoke',launch,local.result ? 'stop_intent' : 'cancelled');
    if (observation.state!=='stopped') throw Error('vm_stop_unconfirmed');
    stopped(observation);
    return;
  }
  if (!authorized) return;
  if (!local.vmRunning) {
    assertDispatchLease(a,signal);
    // Duplicate ensure is safe before the first renewal is delivered; after that point
    // the saved vmRunning flag sends recovery through renew/observe exclusively.
    let observation;
    try { observation=await call('ensure',launch); }
    catch { observation=await call('observe',launch); }
    if (observation.state==='stopped') {stopped(observation); return;}
    if (observation.state!=='running') throw Error('vm_provisioning');
    local.vmRunning=true;
    save(local);
  }
  const renewal=a.broker_lease.claims;
  assertDispatchLease(a,signal);
  let current;
  try { current=await call('renew',renewal); }
  catch {
    // A lost reply or exact renewal replay is not a failed lease. The broker reconciles
    // physical state under the original launch binding.
    current=await call('observe',launch);
  }
  if (current.state==='stopped') {stopped(current); return;}
  if (current.state!=='running' || current.generation!==renewal.generation) throw Error('vm_renew_unconfirmed');
  assertDispatchLease(a,signal);
  await run();
}
