import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openState } from './state.mjs';
import { coldOffer, stepWorkspaceVm, verifyVmLease } from './workspace-vm.mjs';

function fixture() {
  const now=Math.floor(Date.now()/1000);
  const vm={resourceId:randomUUID(),workspaceId:randomUUID(),templateId:'hermes-vm',
    brokerConfigurationSha256:'b'.repeat(64),configurationSha256:'c'.repeat(64)};
  const offer=coldOffer(randomUUID(),vm);
  const launch={...offer.vm_slot,workspace_id:vm.workspaceId,organization_id:randomUUID(),attempt_id:randomUUID(),
    generation:10,recovery_generation:1,issued_at:now,expires_at:now+30,signature:'d'.repeat(64)};
  const a={id:randomUUID(),scope:{organization_id:launch.organization_id},owner:{run_id:randomUUID(),attempt_id:launch.attempt_id},
    workspace_id:launch.workspace_id,runtime_instance_id:offer.runtime_instance_id,configuration_sha256:vm.configurationSha256,
    resource_identity:launch.resource_id,lease_expires_at:new Date((now+30)*1000).toISOString(),broker_lease:{purpose:'assignment',claims:launch}};
  const renewal={...launch,generation:11};
  const running={resource_id:vm.resourceId,generation:11,recovery_generation:1,state:'running'};
  const {issued_at,expires_at,...scope}=launch;
  const proof={...scope,generation:11,confirmed_at:now,method:'libvirt_destroy_then_absent',signature:'a'.repeat(64)};
  const stopped={...running,state:'stopped',signed_stop:proof};
  return {vm,slot:offer.vm_slot,a,launch,renewal,running,stopped,proof};
}

test('cold offer pins both template and deployment; renewed ticket cannot change workspace, Attempt, generation or deadline',()=>{
  const {a,slot,launch,renewal}=fixture();
  assert.notEqual(a.configuration_sha256,slot.configuration_sha256);
  assert.equal(verifyVmLease(a,'assignment',slot),launch);
  a.broker_lease={purpose:'renewal',claims:renewal};
  assert.equal(verifyVmLease(a,'renewal',slot,launch),renewal);
  for (const change of [{resource_id:randomUUID()},{configuration_sha256:a.configuration_sha256},{attempt_id:randomUUID()},
    {workspace_id:randomUUID()},{recovery_generation:2},{generation:launch.generation},{expires_at:launch.expires_at+1}]) {
    a.broker_lease.claims={...renewal,...change};
    assert.throws(()=>verifyVmLease(a,'renewal',slot,launch),/vm_lease_mismatch/);
  }
});

test('restart after an ambiguous launch or renewal receipt recovers the same VM then fences it after verified output publication',async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'harniqo-workspace-vm-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let ledger=await openState(dir,'vm-test');
  const {a,slot,launch,renewal,running,stopped,proof}=fixture();
  const operations=[];
  const broker=async (op,envelope)=>{
    operations.push(op);
    assert.deepEqual(envelope,op==='renew' ? renewal : launch);
    if (op==='ensure' || op==='renew') throw Error('lost_broker_reply');
    if (op==='observe') return running;
    assert.equal(op,'revoke');
    return stopped;
  };
  let attempts=0;
  const step=async()=>{
    const {assignment,local}=ledger.assignments()[0];
    assignment.broker_lease={purpose:'renewal',claims:renewal};
    const save=()=>ledger.update(assignment,local);
    await stepWorkspaceVm({a:assignment,local,broker,save,authorized:true,stopping:false,signal:AbortSignal.timeout(1000),
      run:async()=>{
        operations.push('guest');
        if (!attempts++) throw Error('guest_booting');
        local.result={state:'succeeded'};
        local.publishedFiles=[{uploadId:a.id,filename:'result.txt'}];
        save();
      },
      ackFiles:async()=>{
        assert.deepEqual(local.publishedFiles,[{uploadId:a.id,filename:'result.txt'}]);
        operations.push('ack_files');
      }});
  };
  try {
    ledger.accept(a,{vmLaunch:launch,vmSlot:slot});
    await assert.rejects(step(),/guest_booting/);
    ledger.close();
    ledger=await openState(dir,'vm-test');
    assert.equal(ledger.assignments()[0].local.vmRunning,true);
    await step();
    assert.equal(ledger.assignments()[0].local.vmStopProof,undefined);
    await step();
    await step();
    assert.deepEqual(ledger.assignments()[0].local.vmStopProof,proof);
    assert.deepEqual(operations,['ensure','observe','renew','observe','guest','renew','observe','guest','ack_files','revoke']);
  } finally {ledger.close();}
});

test('expired unstarted lease requires a matching signed stop, and stale renewable observations cannot dispatch input',async()=>{
  const {a,launch,renewal,running,stopped,proof}=fixture();
  a.broker_lease={purpose:'renewal',claims:renewal};
  const local={vmLaunch:launch};
  let invoked=false;
  const ctx={a,local,save:()=>{},signal:AbortSignal.timeout(1000),authorized:true,stopping:false,
    run:async()=>{invoked=true;},ackFiles:async()=>{throw Error('unexpected');}};
  await assert.rejects(stepWorkspaceVm({...ctx,broker:async()=>({...running,generation:launch.generation})}),/vm_renew_unconfirmed/);
  assert.equal(invoked,false);
  delete local.vmRunning;
  local.vmLaunch={...launch,issued_at:launch.issued_at-60,expires_at:launch.issued_at-30};
  for(const wrong of [{...stopped,signed_stop:undefined},{...stopped,signed_stop:{...proof,attempt_id:randomUUID()}},
    {...stopped,signed_stop:{...proof,generation:launch.generation}},{...running,state:'reconciling'}]) {
    await assert.rejects(stepWorkspaceVm({...ctx,broker:async(op,envelope)=>{
      assert.equal(op,'revoke'); assert.deepEqual(envelope,local.vmLaunch); return wrong;
    }}),/vm_stop_unconfirmed/);
    assert.equal(local.vmStopProof,undefined);
  }
  assert.equal(invoked,false);
  await stepWorkspaceVm({...ctx,broker:async()=>stopped});
  assert.deepEqual(local.vmStopProof,proof);
});
