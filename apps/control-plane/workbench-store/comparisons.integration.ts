import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { Comparison,ComparisonPlan } from '@harniqo/client/runtime';
import type { DedicatedEnvironment,HandoffSource } from '../workbench-worker/dedicated-fixture.integration.ts';

export async function verifyComparison(env:DedicatedEnvironment,source:HandoffSource,second:HandoffSource['target']) {
  const {organizationId,http,bearer,other,ownerUrl}=env;
  const project=second.projectId;
  const path='/v1/organizations/'+organizationId+'/projects/'+project+'/comparisons';
  const draft={mode:'harness',prompt:'compare this task',session_ids:[source.target.sid,second.sid],
    input_snapshot_id:source.snapshotId,concurrency:1,require_approval:true};
  const send=async(payload:object,expected:number,token=bearer)=>{
    const result=await http(path+'/preview',token,payload,randomUUID());
    assert.equal(result.status,expected,await result.clone().text());
    return await result.json() as ComparisonPlan;
  };
  await send(draft,403,other);
  await send({...draft,session_ids:[second.sid,second.sid]},400);
  await send({...draft,input_snapshot_id:randomUUID()},404);
  const {manageRuntime}=await import(new URL('../../../deploy/workbench/runtime-catalog.mjs',import.meta.url).href);
  const db=new Client({connectionString:ownerUrl.href});
  await db.connect();
  try {
    const workers=new Map<string,string>();
    for (const t of [source.target,second]) {
      const release=(await db.query('SELECT release_id FROM harniqo.legacy_runtime_links WHERE session_id=$1',[t.sid])).rows[0];
      const profile={model:t===second?'model-b':'model-a',endpoint_ref:randomUUID(),
        limits:{vcpus:1,memory_mib:1024,disk_mib:8192,wall_time_seconds:60,max_output_bytes:2000},
        environment_sha256:'a'.repeat(64),network_sha256:'b'.repeat(64),parameters_sha256:'c'.repeat(64),
        tool_policy:{read_inputs:true,write_output:'approval',clarify:false},memory_policy:'disabled'};
      const pin=(value:object)=>manageRuntime(db,['pin-comparison',organizationId,project,t.sid,t.b.configurationRevisionId,
        release.release_id,'/fixture'],async()=>JSON.stringify(value));
      await pin(profile);
      await pin(profile);
      await assert.rejects(pin({...profile,model:'other'}),/PROFILE_CONFLICT/);
      const {instanceGeneration:_,...binding}=t.b;
      const sessionId=randomUUID();
      const seed={profile:{...binding,sessionId,workspaceId:randomUUID(),deploymentId:t.deployment,name:'Isolated',
        runtimeInstanceId:randomUUID(),inputSnapshotId:randomUUID(),outputApproval:true,
        ...(t===second ? {harness:'opencode',opencodeSessionId:'ses_'+sessionId.replaceAll('-','').slice(0,26)} :
          {harness:'octop',octopThreadId:sessionId})},
        identities:[{issuer:'https://fixture.invalid',subject:'operator',principalId:env.principalId,canRead:true,canSubmit:true}],
        budget:{organizationRunLimit:2,projectRunLimit:2,concurrentLimit:1}};
      const register=(overrides:object)=>manageRuntime(db,['add-comparison-worker',t.sid,release.release_id,'/policy','/worker'],
        async(path:string)=>JSON.stringify(path==='/policy'?profile:{...seed,profile:{...seed.profile,...overrides}}));
      await assert.rejects(register({workspaceId:binding.workspaceId}),/SLOT_CONFLICT/);
      await assert.rejects(register({configurationRevisionId:randomUUID()}),/SOURCE_MISMATCH/);
      assert.equal((await register({})).session_id,sessionId);
      assert.equal((await register({})).session_id,sessionId);
      workers.set(t.sid,sessionId);
    }
    const fixed=await send(draft,200);
    assert.ok(fixed.differences.includes('model') && fixed.blockers.includes('conditions'));
    const create=(plan:ComparisonPlan,key=randomUUID())=>http(path,bearer,{draft:plan.draft,snapshot_sha256:plan.snapshot_sha256},key);
    assert.equal((await create(fixed)).status,422);
    const combination=await send({...draft,mode:'configuration'},200);
    assert.deepEqual(combination.blockers,[]);
    assert.deepEqual(combination.candidates.map(c=>c.harness),['octop','opencode']);
    assert.deepEqual(combination.files.map(f=>f.id),[source.inputId]);
    assert.equal((await create({...combination,snapshot_sha256:'0'.repeat(64)})).status,409);
    const key=randomUUID();
    const [a,b]=await Promise.all([create(combination,key),create(combination,key)]);
    assert.equal(a.status,200);
    const saved=await a.json() as Comparison;
    assert.deepEqual(await b.json(),saved);
    assert.deepEqual(saved.plan,combination);
    const claim=async(cid:string,root:string)=>(await db.query(
      'SELECT harniqo.claim_comparison_workspace($1,$2,$3,$4) AS result',[project,cid,root,env.epoch])).rows[0].result;
    await db.query("SELECT set_config('app.organization_id',$1,false),set_config('app.principal_id',$2,false)",[organizationId,randomUUID()]);
    assert.deepEqual(await claim(saved.id,second.sid),{error:'NOT_FOUND'});
    await db.query("SELECT set_config('app.principal_id',$1,false)",[env.principalId]);
    assert.deepEqual(await claim(saved.id,second.sid),{error:'ISOLATED_WORKSPACE_UNAVAILABLE'});
    const another=await (await create(combination)).json() as Comparison;
    for(const [root,worker] of workers) {
      await db.query("UPDATE harniqo.hermes_execution_bindings b SET ready_until=now()+interval '1 minute' FROM harniqo.run_targets t WHERE t.session_id=$1 AND b.workspace_id=t.workspace_id",[worker]);
      assert.deepEqual(await claim(saved.id,root),{session_id:worker});
      assert.deepEqual(await claim(saved.id,root),{session_id:worker});
      assert.deepEqual(await claim(another.id,root),{error:'ISOLATED_WORKSPACE_UNAVAILABLE'});
      const t=root===second.sid?second:source.target;
      await db.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=$1',[worker]);
      const direct=await http(path.replace('/comparisons','/sessions/'+worker+'/runs'),bearer,{
        deployment_revision_id:t.b.deploymentRevisionId,configuration_revision_id:t.b.configurationRevisionId,
        input_snapshot_id:source.snapshotId,budget_policy_id:t.b.budgetPolicyId,prompt:'bypass',required_capabilities:['new_session']},randomUUID());
      assert.equal(direct.status,422);
    }
    assert.equal((await create(fixed,key)).status,409);
    assert.equal((await http(path+'/'+saved.id,other)).status,403);
    assert.equal((await http(path+'?limit=1',bearer)).status,200);
    await db.query('UPDATE harniqo.run_targets SET deployment_name=$1 WHERE session_id=$2',['changed',second.sid]);
    assert.equal((await create(combination)).status,409);
    assert.deepEqual(await (await http(path+'/'+saved.id,bearer)).json(),saved);
    assert.deepEqual(await (await create(combination,key)).json(),saved);
    await db.query('UPDATE harniqo.run_targets SET deployment_name=$1 WHERE session_id=$2',[combination.candidates[1]!.name,second.sid]);
  } finally { await db.end(); }
}
