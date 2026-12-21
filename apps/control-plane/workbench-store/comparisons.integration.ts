import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { ComparisonDirectory,ComparisonRun,Comparison,ComparisonPlan,ComparisonProgress } from '@harniqo/client/runtime';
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
    await db.query('UPDATE harniqo.workbench_project_budgets SET run_limit=run_limit+3 WHERE project_id=$1',[project]);
    await db.query('UPDATE harniqo.workbench_organization_budgets SET run_limit=run_limit+3 WHERE organization_id=$1',[organizationId]);
    await db.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=ANY($1::uuid[])',[draft.session_ids]);
    const workers=new Map<string,string>();
    const provision=new Map<string,()=>Promise<string>>();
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
      provision.set(t.sid,async()=>{
        const id=randomUUID();
        await register({sessionId:id,workspaceId:randomUUID(),runtimeInstanceId:randomUUID(),inputSnapshotId:randomUUID(),
          ...(t===second?{opencodeSessionId:'ses_'+id.replaceAll('-','').slice(0,26)}:{octopThreadId:id})});
        await db.query("UPDATE harniqo.hermes_execution_bindings b SET ready_until=now()+interval '1 minute' FROM harniqo.run_targets t WHERE t.session_id=$1 AND b.workspace_id=t.workspace_id",[id]);
        await db.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=$1',[id]);
        return id;
      });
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
    let execution=path+'/'+saved.id+'/execution';
    const status=async()=>await (await http(execution,bearer)).json() as ComparisonProgress;
    const wait=async(n:number)=>{
      for(let i=0;i<85;i++) {
        const item=(await status()).items[n]!;
        if(item.run_id || item.issue) return item;
        await new Promise(resolve=>setTimeout(resolve,60));
      }
      throw Error('comparison stalled '+JSON.stringify(await status()));
    };
    const start={action:'start',snapshot_sha256:saved.plan.snapshot_sha256};
    const commandKey=randomUUID();
    assert.deepEqual((await status()).items,[]);
    assert.equal((await http(execution,other,start,commandKey)).status,403);
    assert.equal((await http(execution,bearer,{...start,snapshot_sha256:'0'.repeat(64)},randomUUID())).status,409);
    const starts=await Promise.all([commandKey,commandKey,randomUUID()].map(k=>http(execution,bearer,start,k)));
    for(const r of starts) assert.equal(r.status,200,await r.clone().text());
    const first=await wait(0);
    assert.ok(first.run_id,JSON.stringify(first));
    assert.equal(first.session_id,workers.get(source.target.sid));
    assert.equal((await status()).items[1]?.state,'pending');
    const cancel={...start,action:'cancel',root_id:first.root_id};
    assert.equal((await http(execution,bearer,cancel,commandKey)).status,409);
    const stopKey=randomUUID();
    for(let i=0;i<2;i++) assert.equal((await http(execution,bearer,cancel,stopKey)).status,200);
    assert.deepEqual((await status()).items.map(i=>i.state),['stopping','pending']);
    // Controlled terminal evidence. No dedicated service or model runs here.
    await db.query("UPDATE harniqo.runs SET state='cancelled',ended_at=now(),revision=revision+1 WHERE id=$1",[first.run_id]);
    await db.query('UPDATE harniqo.workbench_budget_reservations SET finalized_at=now() WHERE run_id=$1',[first.run_id]);
    const next=await wait(1);
    assert.ok(next.run_id,JSON.stringify(next));
    assert.equal(next.session_id,workers.get(second.sid));
    const runs=(await db.query('SELECT * FROM harniqo.runs WHERE session_id=ANY($1::uuid[])',[[...workers.values()]])).rows;
    assert.equal(runs.length,2);
    assert.equal(new Set(runs.map(r=>r.workspace_id)).size,2);
    assert.ok(runs.every(r=>r.input_snapshot_id===source.snapshotId && r.prompt===draft.prompt));
    assert.equal((await status()).items[0]?.state,'cancelled');
    assert.equal((await http(execution,other)).status,403);
    const finish=async(run:string)=>{
      await db.query("UPDATE harniqo.runs SET state='failed',ended_at=now(),revision=revision+1 WHERE id=$1",[run]);
      await db.query('UPDATE harniqo.workbench_budget_reservations SET finalized_at=now() WHERE run_id=$1',[run]);
    };
    await finish(next.run_id);
    const resultPath=path+'/'+saved.id+'/runs/'+next.run_id;
    const directory=async(token:string)=>{
      const res=await http('/v1/workbench/comparisons',token);
      assert.equal(res.status,200,await res.clone().text());
      return (await res.json() as ComparisonDirectory).items.some(i=>i.id===saved.id && i.project_id===project);
    };
    assert.equal(await directory(bearer),true);
    assert.equal(await directory(other),false);
    assert.equal((await http(resultPath,other)).status,403);
    assert.equal((await http(resultPath+'?before=0',bearer)).status,400);
    assert.equal((await http(path+'/'+another.id+'/runs/'+next.run_id,bearer)).status,404);
    const detail=async(token:string,before='')=>{
      const res=await http(resultPath+before,token);
      assert.equal(res.status,200,await res.clone().text());
      return await res.json() as ComparisonRun;
    };
    const owned=await detail(bearer);
    assert.equal(owned.is_owner,true);
    assert.equal(owned.input_matches,true);
    assert.equal(owned.input_snapshot_id,source.snapshotId);
    assert.equal(owned.root_id,second.sid);
    const attempt=randomUUID();
    await db.query(`INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,purpose,
      run_id,attempt_id,filename,size_bytes,sha256)
      SELECT organization_id,project_id,principal_id,concat_ws('/','harniqo',organization_id,project_id,principal_id,gen_random_uuid()),
        'artifact',id,$2,'report.txt',6,$3 FROM harniqo.runs WHERE id=$1`,[next.run_id,attempt,'a'.repeat(64)]);
    await db.query(`INSERT INTO harniqo.workbench_artifacts(organization_id,project_id,principal_id,id,run_id,attempt_id,
      filename,media_type,size_bytes,sha256,object_key)
      SELECT organization_id,project_id,principal_id,gen_random_uuid(),run_id,attempt_id,filename,'text/plain',size_bytes,sha256,object_key
      FROM harniqo.workbench_objects WHERE run_id=$1`,[next.run_id]);
    await db.query(`INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,source)
      SELECT organization_id,project_id,principal_id,gen_random_uuid(),id,last_seq+n,now(),
        jsonb_build_object('type','tool.started','attempt_id',$2::uuid,'payload',
        jsonb_build_object('tool_name','read','tool_call_id',n::text,'arguments','private-args'))
      FROM harniqo.runs CROSS JOIN generate_series(1,25) n WHERE id=$1`,[next.run_id,attempt]);
    await db.query(`INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
      SELECT organization_id,project_id,principal_id,gen_random_uuid(),id,last_seq+26,now(),
        '{"type":"run.status_changed","payload":{"state":"failed","reason":"model_unavailable"}}'
      FROM harniqo.runs WHERE id=$1`,[next.run_id]);
    await db.query(`UPDATE harniqo.runs SET output_text='partial reply',last_seq=last_seq+26 WHERE id=$1`,[next.run_id]);
    const viewer=await db.query(`INSERT INTO harniqo.project_memberships(organization_id,project_id,principal_id,can_read,can_submit)
      SELECT organization_id,$2,principal_id,true,false FROM harniqo.external_identities
      WHERE organization_id=$1 AND subject='other-principal' RETURNING principal_id`,[organizationId,project]);
    try {
      assert.equal(await directory(other),true);
      const shared=await detail(other);
      assert.equal(shared.is_owner,false);
      assert.equal(shared.output_text,'partial reply');
      assert.equal(shared.artifacts[0]?.filename,'report.txt');
      assert.equal(shared.events.length,24);
      assert.equal(shared.error,'model_unavailable');
      assert.equal(shared.events[0]?.state,'failed');
      assert.equal(shared.events[1]?.name,'read');
      assert.doesNotMatch(JSON.stringify(shared),/object_key|harniqo\/|private-args/);
      assert.ok(shared.next_before);
      const older=await detail(other,'?before='+shared.next_before);
      assert.equal(older.events[0]?.seq,shared.next_before-1);
      assert.equal(older.next_before,null);
      assert.equal((await http(execution,other,start,randomUUID())).status,403);
      await db.query("UPDATE harniqo.runs SET prompt='different' WHERE id=$1",[next.run_id]);
      assert.equal((await detail(other)).input_matches,false);
    } finally {
      await db.query('DELETE FROM harniqo.project_memberships WHERE project_id=$1 AND principal_id=$2',
        [project,viewer.rows[0].principal_id]);
    }
    assert.equal((await http(resultPath,other)).status,403);
    await db.query('UPDATE harniqo.workbench_project_budgets SET concurrent_limit=2,run_limit=run_limit+8 WHERE project_id=$1',[project]);
    await db.query('UPDATE harniqo.workbench_organization_budgets SET concurrent_limit=greatest(concurrent_limit,2),run_limit=run_limit+8 WHERE organization_id=$1',[organizationId]);
    const launch=async(concurrency:number)=>{
      const plan=await send({...draft,mode:'configuration',concurrency,input_snapshot_id:null},200);
      const fresh=await (await create(plan)).json() as Comparison;
      execution=path+'/'+fresh.id+'/execution';
      const body={...start,snapshot_sha256:plan.snapshot_sha256};
      assert.equal((await http(execution,bearer,body,randomUUID())).status,200);
      return body;
    };
    for(const provisionOne of provision.values()) await provisionOne();
    await launch(2);
    const left=await wait(0),right=await wait(1);
    assert.ok(left.run_id && right.run_id,JSON.stringify([left,right]));
    const pair=await db.query('SELECT input_snapshot_id,state FROM harniqo.runs WHERE id=ANY($1::uuid[])',[[left.run_id,right.run_id]]);
    assert.equal(pair.rowCount,2);
    assert.equal(pair.rows[0].input_snapshot_id,pair.rows[1].input_snapshot_id);
    await finish(left.run_id);
    assert.equal((await status()).items[1]?.run_id,right.run_id);
    await finish(right.run_id);
    await provision.get(second.sid)!();
    await launch(2);
    assert.equal((await wait(0)).issue,'ISOLATED_WORKSPACE_UNAVAILABLE');
    const surviving=await wait(1);
    assert.ok(surviving.run_id);
    await finish(surviving.run_id);
    await provision.get(source.target.sid)!();
    const single=await launch(1);
    const active=await wait(0);
    assert.ok(active.run_id);
    const pending={...single,action:'cancel',root_id:second.sid};
    assert.equal((await http(execution,bearer,pending,randomUUID())).status,200);
    assert.equal((await status()).items[1]?.state,'cancelled');
    await finish(active.run_id);
    await provision.get(second.sid)!();
    await db.query('UPDATE harniqo.workbench_project_budgets SET run_limit=admitted_runs WHERE project_id=$1',[project]);
    await launch(2);
    assert.equal((await wait(1)).issue,'BUDGET_EXCEEDED');
    assert.ok((await status()).items.every(i=>!i.run_id));

  } finally { await db.end(); }
}
