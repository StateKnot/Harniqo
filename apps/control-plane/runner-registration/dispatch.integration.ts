import assert from 'node:assert/strict';
import {holdBatchCapacity} from '../workbench-store/trial-capacity.integration.ts';
import {verifyGrading} from '../workbench-store/verification.integration.ts';
import { manifestHash } from '../workbench-store/execution-manifest.ts';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import type { Pool,PoolClient } from 'pg';
import { validExperimentUsage,type ExperimentUsage } from '@harniqo/client/runtime';
import {reconcileUsagePage} from '@harniqo/client/experiment-ledger';
import { acknowledgeRunnerStart, claimAssignment, completeAssignment, readAssignmentInput, reconcileRunnerAssignments, renewAssignment } from './dispatch.ts';

// Exercise the operator settlement and correction path on both released attempts.
async function checkRetryCosts(c:PoolClient,org:string,project:string,id:string,eid:string) {
  const {manageSpend}=await import(new URL('../../../deploy/workbench/spend.mjs',import.meta.url).href);
  const rule=randomUUID();
  const scope={organization_id:org,project_id:project,currency:'USD'};
  const policy=(await c.query('SELECT budget_policy_id FROM harniqo.runs WHERE id=$1',[id])).rows[0].budget_policy_id;
  await manageSpend(c,'publish',{...scope,budget_policy_id:policy,previous_revision_id:null,revision_id:rule,
    amount_limit:'100',per_run_hold:'3'});
  await c.query("INSERT INTO harniqo.run_spend_holds(run_id,revision_id,state) VALUES($1,$2,'awaiting_bill')",[id,rule]);
  await c.query('UPDATE harniqo.project_spend_accounts SET held=3,awaiting_bills=1 WHERE revision_id=$1',[rule]);
  const read=async()=>{
    const {manifest,value:u}=(await c.query(`SELECT manifest,harniqo.experiment_usage($1,$2,0) AS value
      FROM harniqo.experiment_manifests WHERE id=$2`,[project,eid])).rows[0];
    assert.ok(validExperimentUsage(u),JSON.stringify(u));
    reconcileUsagePage(manifest,u);
    assert.equal(u.usage.attempts,2);
    assert.equal(u.usage.retries,1);
    assert.equal(u.usage.duration_known,2);
    assert.equal(u.usage.total_tokens,null);
    assert.equal(u.items[0]?.attempts.length,2);
    return u;
  };
  const open=await read();
  assert.equal(open.billing.held,'3');
  assert.equal(open.billing.pending_hold,'3');
  assert.equal(open.billing.amount,null);
  const attempts=open.items[0]!.attempts.map((a,i)=>({attempt_id:a.attempt_id,model:'0',environment:i?'1.12':'0.02'}));
  const bill={...scope,run_id:id,evidence_sha256:'a'.repeat(64),settlement_id:randomUUID(),attempts};
  await assert.rejects(manageSpend(c,'settle',{...bill,attempts:attempts.slice(1)}),/SPEND_NOT_FINAL/);
  await manageSpend(c,'settle',bill);
  const first=await read();
  assert.equal(first.billing.amount,'1.14');
  assert.equal(first.billing.held,null);
  assert.equal(first.billing.model,'0');
  assert.equal(first.billing.over_limit,false);
  attempts[1]!.environment='3.000000000001';
  const changed={...bill,previous_settlement_id:bill.settlement_id,settlement_id:randomUUID(),evidence_sha256:'b'.repeat(64)};
  await manageSpend(c,'adjust',changed);
  await manageSpend(c,'adjust',changed);
  const adjusted=await read();
  assert.equal(adjusted.billing.amount,'3.020000000001');
  assert.equal(adjusted.billing.environment,adjusted.billing.amount);
  assert.equal(adjusted.billing.over_limit,true);
  assert.equal(adjusted.billing.corrected,1);
  assert.equal(adjusted.items[0]?.previous_amount,'1.14');
  assert.equal(adjusted.items[0]?.attempts[0]?.environment,'0.02');
  assert.equal(adjusted.items[0]?.attempts[1]?.environment,'3.000000000001');
  console.log(JSON.stringify({scope:'M6-08 execution billing',pending:open.billing.held,
    settled:first.billing.amount,corrected:adjusted.billing.amount,over_limit:adjusted.billing.over_limit}));
  const {report}=await manageSpend(c,'reconcile',scope);
  assert.equal(report.retry_included,'3.000000000001');
  assert.equal(report.billed,'3.020000000001');
  assert.equal(report.settled_delta,'0');
}

// The plan/dispatch integration uses independent workspaces. Here bind one
// accepted HTTP Run to a frozen Trial to exercise the real Runner role and fences.
export async function retryFixture(owner:Pool,id:string,epoch:string) {
  const dataset=randomUUID(),eid=randomUUID();
  const {organization_id:org,project_id:project,principal_id:actor,prompt,input_snapshot_id:snapshot}=(
    await owner.query('SELECT organization_id,project_id,principal_id,prompt,input_snapshot_id FROM harniqo.runs WHERE id=$1',[id])).rows[0];
  const files=(await owner.query(`SELECT u.filename,u.size_bytes::int,u.sha256 FROM harniqo.input_snapshot_files f
    JOIN harniqo.workbench_uploads u ON u.id=f.file_id WHERE f.snapshot_id=$1 ORDER BY f.ordinal`,[snapshot])).rows;
  const spec={kind:'exact_text',expected:'已完成 📦'};
  const condition='去除首尾空白后逐字匹配';
  const pin=(await owner.query("SELECT id,program_sha256 FROM harniqo.verifier_revisions WHERE 'exact_text'=ANY(kinds)")).rows[0];
  const task={input_sha256:manifestHash([prompt,files]),verifier:spec.kind,verifier_sha256:manifestHash([condition,spec]),
    version_id:pin.id,version_sha256:pin.program_sha256};
  const body={platform_epoch:epoch,budget:{spend:{currency:'USD',per_run_hold:'3'}},draft:{experiment_id:eid,concurrency:1,retry_undispatched:true,max_spend:'3'},
    dataset:{id:dataset},tasks:[task],
    candidates:[{pin:{harness:'hermes',harness_version:'fixture',limits:{wall_time_seconds:60}}}],
    trials:[{ordinal:1,task:1,candidate:1,repetition:1,issues:[]}]};
  await owner.query(`INSERT INTO harniqo.dataset_versions
    (organization_id,project_id,author_id,id,name,license,confidential,version,sha256,task_count)
    VALUES($1,$2,$3,$4,$5,'MIT',false,1,$6,1)`,[org,project,actor,dataset,eid,randomBytes(32).toString('hex')]);
  await owner.query(`INSERT INTO harniqo.dataset_material(organization_id,project_id,id,samples,document)
    VALUES($1,$2,$3,$4,$5)`,[org,project,dataset,JSON.stringify([task]),{tasks:[{success_condition:condition,verifier:spec}]}]);
  await owner.query(`INSERT INTO harniqo.experiment_manifests
    (organization_id,project_id,author_id,id,dataset_id,request_key,manifest)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[org,project,actor,eid,dataset,randomUUID(),{
      ...body,sha256:manifestHash(body)}]);
  await owner.query(`INSERT INTO harniqo.experiment_commands VALUES($1,$2,$3,$4,$5,'{"action":"start"}',1)`,
    [org,project,actor,eid,randomUUID()]);
  await owner.query(`INSERT INTO harniqo.trial_jobs(organization_id,project_id,principal_id,experiment_id,ordinal,session_id,snapshot_id,run_id)
    SELECT organization_id,project_id,principal_id,$2,1,session_id,input_snapshot_id,id FROM harniqo.runs WHERE id=$1`,[id,eid]);
  async function issued(retry:boolean){
    for(let i=0;i<100;i++){
      const row=(await owner.query('SELECT issued_at FROM harniqo.harbor_exchanges WHERE run_id=$1 AND retry=$2',[id,retry])).rows[0];
      if(row?.issued_at) return;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.fail('Harbor did not issue the assigned attempt');
  }
  await issued(false);
  return async()=>{
    await issued(true);
    const c=await owner.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true)",[org,actor]);
      const {rows}=await c.query(`SELECT harniqo.experiment_execution($1,$2) AS progress,
        harniqo.run_execution_reference($3) AS ref, finalized_at FROM harniqo.workbench_budget_reservations WHERE run_id=$3`,[project,eid,id]);
      assert.equal(rows[0].progress.items.length,1);
      const item=rows[0].progress.items[0];
      assert.equal(item.run_id,id);
      assert.equal(item.retry.attempt_id,rows[0].ref.attempt_id);
      assert.equal(rows[0].finalized_at===null,rows[0].progress.state==='running');
      assert.ok(Number.isSafeInteger(item.retry.first_environment_ms));
      const usage=(await c.query<{value:ExperimentUsage}>(
        'SELECT harniqo.experiment_usage($1,$2,0) AS value',[project,eid])).rows[0]!.value;
      const attempts=usage.items[0]!.attempts;
      assert.deepEqual(attempts.map(a=>a.attempt_id),[item.retry.first_attempt_id,item.retry.attempt_id]);
      assert.equal(attempts[0]!.environment_ms,item.retry.first_environment_ms);
      if(item.state==='failed') console.log(JSON.stringify({scope:'M6-08 retry allocation',
        reason:item.retry.reason,attempts:attempts.length,firstDurationMatched:true}));
      if(item.state==='failed' && item.retry.reason==='not_dispatched') await checkRetryCosts(c,org,project,id,eid);
      return item;
    } finally {await c.query('ROLLBACK');c.release();}
  };
}

type Setup = {
  grading: Parameters<typeof verifyGrading>[4];
  endpoint:string;
  owner: Pool; runner: Pool; scope: { organizationId: string; projectId: string; executionTargetId: string; platformEpoch: string };
  poolId: string; runtimeInstanceId: string; configurationSha256: string; sessionId: string;
  fresh():Promise<{runtime:string;submit():Promise<{run_id:string}>}>;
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
  const read=await retryFixture(owner,unstarted.run_id,epoch);
  const oldKey=randomUUID();
  const pending=await claim(oldKey);
  assert.ok(pending);
  await owner.query("UPDATE harniqo.runner_assignments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[pending.id]);
  await reconcileRunnerAssignments(runner,epoch);
  const queued=await read();
  assert.equal(queued.state,'queued');
  assert.equal(queued.retry.reason,'never_authorized');
  await reconcileRunnerAssignments(runner,epoch);
  await assert.rejects(claim(oldKey),denied('HQ410'));
  const retry=await claim();
  assert.ok(retry && retry.binding.lease_generation>pending.binding.lease_generation);
  await reconcileRunnerAssignments(runner,epoch);
  assert.equal((await read()).state,'provisioning');
  await owner.query("UPDATE harniqo.runner_assignments SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[retry.id]);
  await reconcileRunnerAssignments(runner,epoch);
  assert.equal((await env.history(unstarted.run_id)).run.state,'failed');
  assert.deepEqual((await read()).retry,queued.retry);
  assert.equal(await claim(),null);
  await assert.rejects(readAssignmentInput(...args,pending.id,pending.binding),denied('HQ410'));

  // Exercise a successful Runner exchange with a controlled native reply.
  const fresh=await env.fresh();
  const offer=()=>claimAssignment(...args,randomUUID(),[{runtime_instance_id:fresh.runtime,configuration_sha256:configurationSha256}]);
  assert.equal(await offer(),null);
  const batch=await holdBatchCapacity(owner,env.endpoint,epoch);
  const successful=await fresh.submit();
  await batch.admitted(successful.run_id);
  await retryFixture(owner,successful.run_id,epoch);
  const assignment=await offer();
  assert.ok(assignment);
  const lease=[assignment.id,assignment.binding] as const;
  const {assignment:bound}=await readAssignmentInput(...args,...lease);
  assert.equal(bound.runId,successful.run_id);
  const started={native_session_id:bound.nativeSessionId,native_run_id:'run_'+randomBytes(16).toString('hex')};
  await acknowledgeRunnerStart(...args,...lease,started);
  const resource=(await owner.query('SELECT resource_identity FROM harniqo.runner_assignments WHERE id=$1',[assignment.id])).rows[0];
  const output='  已完成 📦\r\n';
  await completeAssignment(...args,...lease,{...started,state:'succeeded',output_text:output,
    stop_proof:{resource_identity:resource.resource_identity,runtime_instance_id:fresh.runtime,
      attempt_id:bound.attemptId,writer_exited:true}});
  const stored=async()=> (await owner.query('SELECT receipt FROM harniqo.harbor_exchanges WHERE run_id=$1',[bound.runId])).rows[0].receipt;
  for(let i=0;i<100 && !await stored();i++) await new Promise(resolve=>setTimeout(resolve,100));
  const receipt=await stored();
  assert.equal(receipt?.state,'succeeded');
  assert.equal(receipt.attempt_id,bound.attemptId);
  assert.equal(receipt.output_sha256,createHash('sha256').update(output).digest('hex'));
  assert.equal((await env.history(bound.runId)).output?.text,output);
  assert.doesNotMatch(JSON.stringify(receipt),/已完成/);
  await verifyGrading(owner,bound.runId,bound.attemptId,{runner,fp,epoch,build,policy},env.grading);
  await batch.release();
  console.log(JSON.stringify({scope:'Harbor Runner result',outputVerified:true,receipt:receipt.schema_version}));
}
