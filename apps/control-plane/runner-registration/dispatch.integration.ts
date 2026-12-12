import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { acknowledgeRunnerStart, claimAssignment, completeAssignment, readAssignmentInput, reconcileRunnerAssignments, renewAssignment } from './dispatch.ts';

type Setup = {
  owner: Pool; runner: Pool; scope: { organizationId: string; projectId: string; executionTargetId: string; platformEpoch: string };
  poolId: string; runtimeInstanceId: string; configurationSha256: string; sessionId: string;
  submit(): Promise<{ run_id: string }>;
  history(id: string): Promise<{ run: { state: string }; output?: { text: string } }>;
};
// Real PG transactions and authenticated user intake. The CA/supervisor have a separate full integration case.
export async function verifyDispatchRecovery(env: Setup) {
  const { owner, runner, scope, poolId, runtimeInstanceId, configurationSha256 } = env;
  const { organizationId, projectId, executionTargetId, platformEpoch: epoch } = scope;
  const build = 'dispatch-recovery', policy = randomBytes(32).toString('hex');
  const register = async (pool: string) => {
    const fp = randomBytes(32).toString('hex');
    await owner.query(`INSERT INTO harniqo.runner_registrations(organization_id,project_id,execution_target_id,pool_id,platform_epoch,
      max_capacity,token_hash,fingerprint,certificate_pem,certificate_expires_at,last_request,last_csr_hash,build_id,policy_hash,capacity,heartbeat_until)
      VALUES($1,$2,$3,$4,$5,1,$6,$7,'test leaf',clock_timestamp()+interval '5 minutes',gen_random_uuid(),$6,$8,$9,1,clock_timestamp()+interval '30 seconds')`,
      [organizationId, projectId, executionTargetId, pool, epoch, randomBytes(32).toString('hex'), fp, build, policy]);
    return fp;
  };
  const fp = await register(poolId), outsider = await register(randomUUID());
  const proofs = [{runtime_instance_id:runtimeInstanceId, configuration_sha256:configurationSha256}];
  const args = [runner, fp, epoch, build, policy] as const;
  const claim = (key = randomUUID()) => claimAssignment(...args, key, proofs);
  const denied = (code: string) => (error: unknown) => error instanceof Error && 'code' in error && error.code === code;

  assert.equal(await claim(), null);
  const { run_id } = await env.submit();
  const closed = randomUUID();
  assert.equal(await claimAssignment(...args, closed, []), null);
  assert.equal(await claim(closed), null);
  assert.equal(await claimAssignment(runner, outsider, epoch, build, policy, randomUUID(), proofs), null);
  assert.equal(await claimAssignment(...args, randomUUID(), [{ ...proofs[0]!, configuration_sha256: '0'.repeat(64) }]), null);
  const key = randomUUID();
  const [a,b] = await Promise.all([claim(key), claim(key)]);
  assert.ok(a);
  assert.deepEqual(a,b);
  assert.deepEqual(await claimAssignment(...args, key, []), a);
  const x = [a.id, a.binding] as const;
  const input = await readAssignmentInput(...args,...x);
  assert.equal(input.assignment.runId,run_id);
  assert.equal(input.session_id,env.sessionId);
  await assert.rejects(readAssignmentInput(runner, outsider, epoch, build, policy,...x),denied('42501'));
  await assert.rejects(renewAssignment(...args,a.id,{...a.binding,lease_generation:a.binding.lease_generation+1}),denied('HQ409'));
  const { lease_expires_at } = await renewAssignment(...args,...x);
  assert.ok(Date.parse(lease_expires_at)>Date.now());
  const native = {native_session_id:input.assignment.nativeSessionId,native_run_id:'run_'+randomBytes(16).toString('hex')};
  assert.equal((await acknowledgeRunnerStart(...args,...x,native)).native_run_id,native.native_run_id);
  assert.equal((await env.history(run_id)).run.state,'running');
  await assert.rejects(acknowledgeRunnerStart(...args,...x,{...native,native_run_id:'run_'+randomBytes(16).toString('hex')}),denied('HQ409'));

  await owner.query("UPDATE harniqo.runner_assignments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[a.id]);
  await reconcileRunnerAssignments(runner,epoch);
  assert.equal((await env.history(run_id)).run.state,'reconciling');
  assert.equal(await claim(),null);
  await assert.rejects(renewAssignment(...args,...x),denied('HQ409'));
  const details=await owner.query('SELECT resource_identity FROM harniqo.runner_assignments WHERE id=$1',[a.id]);
  const stop_proof = {resource_identity:String(details.rows[0].resource_identity),runtime_instance_id:runtimeInstanceId,
    attempt_id:input.assignment.attemptId,writer_exited:true as const};
  const result={state:'cancelled' as const,output_text:'',...native,stop_proof};
  await assert.rejects(completeAssignment(...args,...x,{...result,stop_proof:{...stop_proof,resource_identity:randomUUID()}}),denied('HQ409'));
  assert.deepEqual(await completeAssignment(...args,...x,result),{state:'cancelled',run_id});
  assert.deepEqual(await completeAssignment(...args,...x,result),{state:'cancelled',run_id});
  await assert.rejects(completeAssignment(...args,...x,{...result,output_text:'different'}),denied('HQ410'));
  assert.equal((await env.history(run_id)).run.state,'cancelled');

  // Missing start authority is positive evidence that this second Run cannot have obtained its executable input.
  assert.equal(await claim(),null);
  const unstarted=await env.submit();
  const pending=await claim();
  assert.ok(pending);
  await owner.query("UPDATE harniqo.runner_assignments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[pending.id]);
  await reconcileRunnerAssignments(runner,epoch);
  assert.equal((await env.history(unstarted.run_id)).run.state,'failed');
  await assert.rejects(readAssignmentInput(...args,pending.id,pending.binding),denied('HQ410'));
}
