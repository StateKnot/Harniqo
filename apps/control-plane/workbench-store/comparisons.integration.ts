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
