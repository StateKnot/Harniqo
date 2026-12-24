import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

// Exercise the managed allocator with the published configuration. Roll back
// the fixture so the dedicated worker can continue its original session.
export async function verifyManagedWorkspaces(db: PoolClient, root: string, epoch: string, digest: string) {
  await db.query('BEGIN');
  try {
    const {organization_id,project_id,principal_id} = (await db.query(`
      INSERT INTO harniqo.deployment_preparations(organization_id,project_id,deployment_id,deployment_revision_id,
        principal_id,requested_by,execution_target_id,platform_epoch,source_session_id,session_id,
        workspace_id,input_snapshot_id,runtime_instance_id,state)
      SELECT organization_id,project_id,deployment_id,deployment_revision_id,principal_id,principal_id,
        execution_target_id,platform_epoch,session_id,session_id,workspace_id,input_snapshot_id,runtime_instance_id,'ready'
      FROM harniqo.run_targets JOIN harniqo.hermes_execution_bindings
        USING(organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id)
      WHERE session_id=$1 AND platform_epoch=$2 RETURNING organization_id,project_id,principal_id`,[root,epoch])).rows[0];
    const scope = [organization_id,project_id,principal_id];
    await db.query(`SELECT set_config('app.organization_id',$1,true),set_config('app.project_id',$2,true),
      set_config('app.principal_id',$3,true)`,scope);
    const {mode,source} = (await db.query(`SELECT harniqo.handoff_mode($2,$3) AS mode,
      harniqo.comparison_source($1,$2,$3) AS source`,[project_id,root,epoch])).rows[0];
    assert.equal(mode,'managed');
    assert.equal(source.candidate?.configuration_sha256,digest,source.error);
    const pin = source.candidate;
    const cid = randomUUID(), snapshot = randomUUID();
    await db.query(`INSERT INTO harniqo.input_snapshots(organization_id,project_id,principal_id,id)
      VALUES($1,$2,$3,$4)`,[...scope,snapshot]);
    await db.query(`INSERT INTO harniqo.comparisons(organization_id,project_id,principal_id,id,request_key,plan)
      VALUES($1,$2,$3,$4,$5,$6)`,[...scope,cid,randomUUID(),{organization_id,project_id,platform_epoch:epoch,
      blockers:[],snapshot_sha256:'a'.repeat(64),candidates:[pin],draft:{input_snapshot_id:snapshot}}]);
    const compare = async () => (await db.query('SELECT harniqo.claim_comparison_workspace($1,$2,$3,$4) AS result',
      [project_id,cid,root,epoch])).rows[0].result;
    await db.query("SELECT set_config('app.principal_id',$1,true)",[randomUUID()]);
    assert.deepEqual(await compare(),{error:'NOT_FOUND'});
    await db.query("SELECT set_config('app.principal_id',$1,true)",[principal_id]);
    const comparison = await compare();
    assert.ok(comparison.session_id,comparison.error);
    assert.deepEqual(await compare(),comparison);
    await db.query(`INSERT INTO harniqo.comparison_jobs(organization_id,project_id,principal_id,comparison_id,
      root_id,ordinal,snapshot_id,session_id,issue) VALUES($1,$2,$3,$4,$5,1,$6,$7,'CANCELLED')`,
      [...scope,cid,root,snapshot,comparison.session_id]);

    const eid = randomUUID(), dataset = randomUUID();
    await db.query(`INSERT INTO harniqo.dataset_versions(organization_id,project_id,author_id,id,name,license,
      confidential,version,sha256,task_count) VALUES($1,$2,$3,$4,'fixture','MIT',false,1,$5,1)`,
      [...scope,dataset,'b'.repeat(64)]);
    await db.query(`INSERT INTO harniqo.dataset_material(organization_id,project_id,id,samples,document)
      VALUES($1,$2,$3,'[]',$4)`,[organization_id,project_id,dataset,{tasks:[{prompt:'trial test'}]}]);
    const trials = [1,2].map(ordinal => ({ordinal,task:1,candidate:1,repetition:ordinal,issues:[]}));
    await db.query(`INSERT INTO harniqo.experiment_manifests(organization_id,project_id,author_id,id,dataset_id,request_key,manifest)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[...scope,eid,dataset,randomUUID(),{draft:{experiment_id:eid},
      dataset:{id:dataset},platform_epoch:epoch,candidates:[{pin}],trials}]);
    const sessions: string[] = [root,comparison.session_id];
    for (const {ordinal} of trials) {
      const token = randomUUID();
      await db.query(`INSERT INTO harniqo.trial_jobs(organization_id,project_id,principal_id,experiment_id,ordinal,claim)
        VALUES($1,$2,$3,$4,$5,$6)`,[...scope,eid,ordinal,token]);
      const claim = async (key:string) => (await db.query('SELECT harniqo.claim_trial_workspace($1,$2,$3,$4) AS result',
        [eid,ordinal,key,epoch])).rows[0].result;
      assert.deepEqual(await claim(randomUUID()),{error:'NOT_FOUND'});
      const trial = await claim(token);
      assert.ok(trial.session_id,trial.error);
      await db.query(`UPDATE harniqo.trial_jobs SET session_id=$3 WHERE experiment_id=$1 AND ordinal=$2`,
        [eid,ordinal,trial.session_id]);
      assert.deepEqual(await claim(token),trial);
      sessions.push(trial.session_id);
    }
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
    const bindings = async () => (await db.query(`SELECT session_id,workspace_id,runtime_instance_id,input_snapshot_id,
        p.state,b.enabled,b.expected_configuration_sha256 AS digest
      FROM harniqo.deployment_preparations p JOIN harniqo.hermes_execution_bindings b USING(workspace_id,runtime_instance_id)
      WHERE session_id=ANY($1::uuid[]) ORDER BY array_position($1::uuid[],session_id)`,[sessions])).rows;
    const rows = await bindings();
    assert.deepEqual(rows.map(r=>r.session_id),sessions);
    for (const key of ['session_id','workspace_id','runtime_instance_id','input_snapshot_id']) {
      assert.equal(new Set(rows.map(r=>r[key])).size,4,key);
    }
    assert.ok(rows.every(r=>r.enabled && r.digest===digest));
    await verifySlotHandoff(db,sessions,epoch,pin);
    await db.query("UPDATE harniqo.trial_jobs SET issue='CANCELLED' WHERE experiment_id=$1 AND ordinal=1",[eid]);
    const reclaim = async () => (await db.query('SELECT harniqo.release_execution_workspace() AS queued')).rows[0].queued;
    await db.query(`UPDATE harniqo.deployment_preparations SET state='preparing',lease_token=gen_random_uuid(),
      lease_epoch=platform_epoch,lease_grant_id=gen_random_uuid(),lease_until=now()+interval '1 minute'
      WHERE session_id=$1`,[sessions[2]]);
    assert.equal(await reclaim(),true);
    assert.equal(await reclaim(),false);
    assert.equal((await bindings())[2].state,'preparing');
    await db.query("UPDATE harniqo.deployment_preparations SET lease_until=now()-interval '1 second' WHERE session_id=$1",
      [sessions[2]]);
    assert.equal(await reclaim(),true);
    assert.equal(await reclaim(),false);
    assert.deepEqual((await bindings()).map(r=>[r.state,r.enabled]),[
      ['ready',true],['cleanup_queued',false],['cleanup_queued',false],['queued',true],
    ]);

    // A finished Run alone is insufficient: the writer must have released
    // the workspace before the provisioner can take the slot back.
    const sid = sessions[3]!, rid = randomUUID();
    await db.query("UPDATE harniqo.deployment_preparations SET state='ready' WHERE session_id=$1",[sid]);
    await db.query(`UPDATE harniqo.hermes_execution_bindings SET ready_until=now()+interval '1 minute',
      configuration_confirmed_until=now()+interval '1 minute' WHERE runtime_instance_id=$1`,[rows[3].runtime_instance_id]);
    await db.query(`UPDATE harniqo.trial_jobs SET snapshot_id=$2 WHERE experiment_id=$1 AND ordinal=2`,[eid,snapshot]);
    await db.query(`SELECT set_config('app.trial_claim',claim::text,true)
      FROM harniqo.trial_jobs WHERE experiment_id=$1 AND ordinal=2`,[eid]);
    await db.query(`INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,
        deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,
        required_capabilities,prompt,state,revision,last_seq,accepted_at)
      SELECT organization_id,project_id,principal_id,$2,session_id,workspace_id,deployment_revision_id,
        configuration_revision_id,$3,budget_policy_id,execution_target_id,'{}','trial test','accepted',1,1,now()
      FROM harniqo.run_targets WHERE session_id=$1`,[sid,rid,snapshot]);
    await db.query('UPDATE harniqo.trial_jobs SET run_id=$2 WHERE experiment_id=$1 AND ordinal=2',[eid,rid]);
    assert.equal(await reclaim(),false);
    assert.equal((await bindings())[3].state,'ready');
    // Model an already-issued Harbor job. Its trigger supplies the attempt ID.
    await db.query('UPDATE harniqo.harbor_exchanges SET issued_at=clock_timestamp() WHERE run_id=$1',[rid]);
    await db.query(`INSERT INTO harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id,
        workspace_id,execution_target_id,deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,
        instance_generation,native_session_id)
      SELECT organization_id,project_id,principal_id,$2,gen_random_uuid(),workspace_id,execution_target_id,
        deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,'trial'
      FROM harniqo.hermes_execution_bindings WHERE runtime_instance_id=$1`,[rows[3].runtime_instance_id,rid]);
    await db.query("UPDATE harniqo.runs SET state='failed',ended_at=clock_timestamp() WHERE id=$1",[rid]);
    const writers = await db.query(`SELECT a.released_at IS NULL AS active,a.workspace_id=d.workspace_id AS matches
      FROM harniqo.hermes_attempts a JOIN harniqo.deployment_preparations d ON d.session_id=$1 WHERE a.run_id=$2`,[sid,rid]);
    assert.deepEqual(writers.rows,[{active:true,matches:true}]);
    assert.equal(await reclaim(),false);
    assert.equal((await bindings())[3].state,'ready');
    await db.query('UPDATE harniqo.hermes_attempts SET released_at=clock_timestamp() WHERE run_id=$1',[rid]);
    assert.equal(await reclaim(),true);
    assert.equal(await reclaim(),false);
    const finished = await bindings();
    assert.equal(finished[3].state,'cleanup_queued');
    assert.equal(finished[3].enabled,false);
    assert.deepEqual(finished[0],rows[0]);
  } finally {
    await db.query('ROLLBACK');
  }
}

// Simulate a one-slot host between candidate completion and the next Trial.
// Roll back the placement before exercising the original dedicated transport.
async function verifySlotHandoff(db:PoolClient,sessions:string[],epoch:string,
  pin:{execution_target_id:string;image_digest:string}) {
  await db.query('SAVEPOINT placement');
  const rid = randomUUID(), policy = 'e'.repeat(64);
  const {organization_id,project_id} = (await db.query(`INSERT INTO harniqo.runner_registrations(runner_id,
      organization_id,project_id,execution_target_id,pool_id,platform_epoch,max_capacity,token_hash,fingerprint,
      certificate_pem,certificate_expires_at,last_request,last_csr_hash,build_id,policy_hash,capacity,heartbeat_until)
    SELECT $2,organization_id,project_id,execution_target_id,gen_random_uuid(),platform_epoch,3,$3,$4,
      'controlled',now()+interval '1 hour',gen_random_uuid(),$5,'fixture',$5,3,now()+interval '2 minutes'
    FROM harniqo.deployment_preparations WHERE session_id=$1 RETURNING organization_id,project_id`,
    [sessions[1],rid,'7'.repeat(64),'8'.repeat(64),policy])).rows[0];
  const scope = [organization_id,project_id,pin.execution_target_id,epoch];
  const spec={runner_id:rid,slots:1,
    model_limits:{max_requests:12,max_request_tokens:512,max_output_tokens:2048,max_input_tokens:8192,max_tool_steps:7},
    base_sha256:'a'.repeat(64),base_manifest_sha256:'b'.repeat(64),adapter_sha256:'c'.repeat(64),
    image_digest:pin.image_digest,issuer_id:'4'.repeat(64),recovery_generation:1};
  await db.query(`INSERT INTO harniqo.deployment_preparation_hosts(login_role,organization_id,project_id,execution_target_id,
    platform_epoch) VALUES(session_user,$1,$2,$3,$4)`,scope);
  const register=async (profile:object)=>db.query('SELECT harniqo.register_vm_preparer($1)',[profile]);
  const claim=async ()=>(await db.query('SELECT harniqo.claim_preparation($1,$2,$3,$4) AS job',scope)).rows[0].job;
  const reserved={...spec,slots:3,interactive_reserve:1,trial_reserve:1};
  await db.query('SAVEPOINT reservations');
  await register(reserved);
  await register(reserved);
  await db.query(`UPDATE harniqo.deployment_preparations SET vm_runner_id=$1,state='queued',
    changed_at=now()-interval '1 second'*array_position($2::uuid[],session_id)
    WHERE session_id=ANY($2::uuid[])`,[rid,sessions.slice(1)]);
  // Two Trials use their own slot and then flexible capacity, preserving slot 1.
  assert.equal((await claim()).vm.slot,2);
  assert.equal((await claim()).vm.slot,3);
  assert.equal((await claim()).vm.slot,1);
  await db.query('ROLLBACK TO reservations');
  for(const trial of [true,false]) {
    await register(reserved);
    const waiting=trial?sessions[2]:sessions[1];
    await db.query(`UPDATE harniqo.deployment_preparations SET vm_runner_id=$1,
      state=CASE WHEN session_id=$2 THEN 'queued' ELSE 'ready' END,
      vm_slot=CASE WHEN session_id=$2 THEN NULL WHEN session_id=$3 THEN 3 ELSE $4::integer END
      WHERE session_id=ANY($5::uuid[])`,[rid,waiting,sessions[3],trial?2:1,sessions.slice(1)]);
    assert.equal(await claim(),null,'must not consume the other class reserve');
    await db.query('ROLLBACK TO reservations');
  }
  for(const invalid of [{trial_reserve:3},{interactive_reserve:-1},{trial_reserve:'1'},{interactive_reserve:null}]) {
    await assert.rejects(register({...reserved,...invalid}),/invalid_vm_host_profile/);
    await db.query('ROLLBACK TO reservations');
  }
  // Existing installations can opt in without replacing the Runner, but a
  // live writer prevents reclassifying its slot. A fixed policy cannot drift.
  await register({...spec,slots:3});
  await db.query('SAVEPOINT held');
  await db.query(`UPDATE harniqo.deployment_preparations SET vm_runner_id=$1,vm_slot=1
    WHERE session_id=$2`,[rid,sessions[0]]);
  await assert.rejects(register(reserved),/vm_host_profile_conflict/);
  await db.query('ROLLBACK TO held');
  await register(reserved);
  await assert.rejects(register({...reserved,trial_reserve:0}),/vm_host_profile_conflict/);
  await db.query('ROLLBACK TO reservations');
  await register(spec);
  await db.query(`UPDATE harniqo.deployment_preparations SET vm_runner_id=$1,vm_slot=1,state='ready'
    WHERE session_id=$2`,[rid,sessions[1]]);
  await db.query('UPDATE harniqo.deployment_preparations SET vm_runner_id=$1 WHERE session_id=$2',[rid,sessions[2]]);
  await db.query("UPDATE harniqo.deployment_preparations SET state='ready' WHERE session_id=$1",[sessions[3]]);
  assert.equal(await claim(),null);
  const state = async () => (await db.query('SELECT state FROM harniqo.deployment_preparations WHERE session_id=$1',
    [sessions[2]])).rows[0].state;
  assert.equal(await state(),'queued');
  await db.query('SELECT harniqo.release_execution_workspace()');
  const cleanup = (await claim()) ?? await claim();
  assert.equal(cleanup.state,'cleaning');
  assert.equal(cleanup.binding.sessionId,sessions[1]);
  assert.equal(await claim(),null);
  assert.equal(await state(),'queued');
  const ack = await db.query("SELECT harniqo.advance_preparation($1,$2,'cleaned',NULL) AS ok",
    [cleanup.preparation_id,cleanup.lease_token]);
  assert.equal(ack.rows[0].ok,true);
  const next = await claim();
  assert.equal(next.binding.sessionId,sessions[2]);
  assert.equal(next.vm.slot,cleanup.vm.slot);
  assert.notEqual(next.vm.resource_id,cleanup.vm.resource_id);
  await db.query('ROLLBACK TO placement');
}
