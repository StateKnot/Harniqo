import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { configurePool } from './trial-capacity.integration.ts';
import { verifyExperiments } from './experiments.integration.ts';
import { verifyDatasets } from './datasets.integration.ts';
import { runFromManifest } from './execution-manifest.ts';
import type { ComparisonReport,ComparisonPreset,ComparisonAnalysis,ComparisonReview,ComparisonDirectory,ComparisonRun,Comparison,ComparisonPlan,ComparisonProgress } from '@harniqo/client/runtime';
import type { Kysely } from 'kysely';
import { setTimeout as delay } from 'node:timers/promises';
import { withOpenClawBranch } from '../workbench-worker/openclaw.integration.ts';
import { model } from '../../runner/hermes-connector/openclaw.fixture.ts';
import { targetFixture,publishTarget,type DedicatedEnvironment,type HandoffSource } from '../workbench-worker/dedicated-fixture.integration.ts';

export async function verifyComparison(owner:Kysely<unknown>,env:DedicatedEnvironment,source:HandoffSource,second:HandoffSource['target']) {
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
    const prepare=async(t:typeof second,harness:'octop'|'opencode'|'openclaw')=>{
      const approval=harness!=='openclaw';
      const release=(await db.query('SELECT release_id FROM harniqo.legacy_runtime_links WHERE session_id=$1',[t.sid])).rows[0];
      const profile={model:harness==='openclaw'?model:t===second?'model-b':'model-a',endpoint_ref:randomUUID(),
        limits:{vcpus:1,memory_mib:1024,disk_mib:8192,wall_time_seconds:60,max_output_bytes:2000},
        environment_sha256:'a'.repeat(64),network_sha256:'b'.repeat(64),parameters_sha256:'c'.repeat(64),
        tool_policy:{read_inputs:true,write_output:approval?'approval':'disabled',clarify:false},memory_policy:'disabled'};
      const pin=(value:object)=>manageRuntime(db,['pin-comparison',organizationId,project,t.sid,t.b.configurationRevisionId,
        release.release_id,'/fixture'],async()=>JSON.stringify(value));
      await pin(profile);
      await pin(profile);
      await assert.rejects(pin({...profile,model:'other'}),/PROFILE_CONFLICT/);
      const {instanceGeneration:_,...binding}=t.b;
      const sessionId=randomUUID();
      const seed={profile:{...binding,sessionId,workspaceId:randomUUID(),deploymentId:t.deployment,name:'Isolated',
        runtimeInstanceId:randomUUID(),inputSnapshotId:randomUUID(),harness,...(approval?{outputApproval:true}:{}),
        ...(harness==='opencode'?{opencodeSessionId:'ses_'+sessionId.replaceAll('-','').slice(0,26)} :
          harness==='octop'?{octopThreadId:sessionId}:{})},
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
          ...(harness==='opencode'?{opencodeSessionId:'ses_'+id.replaceAll('-','').slice(0,26)}:harness==='octop'?{octopThreadId:id}:{})});
        await db.query("UPDATE harniqo.hermes_execution_bindings b SET ready_until=now()+interval '1 minute' FROM harniqo.run_targets t WHERE t.session_id=$1 AND b.workspace_id=t.workspace_id",[id]);
        await db.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=$1',[id]);
        return id;
      });
      const {workspaceId,runtimeInstanceId,inputSnapshotId}=seed.profile;
      return {...t,sid:sessionId,b:{...t.b,workspaceId,runtimeInstanceId,inputSnapshotId}};
    };
    await prepare(source.target,'octop');
    await prepare(second,'opencode');
    const {publishRateCard}=await import(new URL('../../../deploy/workbench/rate-card.mjs',import.meta.url).href);
    const priceScope=[organizationId,project,second.deployment,second.b.deploymentRevisionId,second.sid];
    const priceCard={price_version:randomUUID(),previous_version:null,currency:'CNY',
      input_per_million:'1.25',output_per_million:'2',environment_per_second:null};
    const publishPrice=(card:object,scope=priceScope,action='publish-pinned')=>
      publishRateCard(db,[action,...scope,'/card'],async()=>JSON.stringify(card));
    for(const index of [0,1,2,3,4]) {
      const wrong=[...priceScope];
      wrong[index]=index===4?source.target.sid:randomUUID();
      await assert.rejects(publishPrice(priceCard,wrong),/DEPLOYMENT_REVISION_NOT_FOUND/);
    }
    await assert.rejects(publishPrice(priceCard,priceScope.slice(0,4),'publish'),/DEPLOYMENT_REVISION_NOT_FOUND/);
    const priceReceipt=await publishPrice(priceCard);
    assert.equal(priceReceipt.profileSessionId,second.sid);
    assert.deepEqual(await publishPrice(priceCard),priceReceipt);
    await assert.rejects(publishPrice({...priceCard,input_per_million:'3'}),/RATE_CARD_VERSION_CONFLICT/);
    await assert.rejects(publishPrice({...priceCard,price_version:randomUUID()}),/RATE_CARD_HEAD_CHANGED/);
    const fixed=await send(draft,200);
    assert.deepEqual(fixed.candidates.map(c=>c.rate_version),[null,priceCard.price_version]);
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
    const entry={platform_epoch:combination.platform_epoch,candidate:combination.candidates[0]!,
      input_snapshot_id:source.snapshotId,input_sha256:combination.input_sha256,prompt:draft.prompt,
      files:combination.files,initial_memory:combination.initial_memory,require_approval:true,
      budget_policy_id:combination.budget.budget_policy_id};
    const submit=runFromManifest(entry,entry.platform_epoch,entry.files);
    for(const cap of ['new_session','tool_approval','files']) assert.ok(submit.required_capabilities.includes(cap));
    assert.throws(()=>runFromManifest(entry,entry.platform_epoch,[]),{code:'REVISION_CONFLICT'});
    assert.throws(()=>runFromManifest({...entry,prompt:'modified'},entry.platform_epoch,entry.files),{code:'REVISION_CONFLICT'});
    assert.throws(()=>runFromManifest(entry,randomUUID(),entry.files),{code:'REVISION_CONFLICT'});
    assert.throws(()=>runFromManifest({...entry,candidate:{...entry.candidate,approval_enabled:false}},
      entry.platform_epoch,entry.files),{code:'CAPABILITY_UNSUPPORTED'});
    const stop={...entry.candidate,capabilities:[...entry.candidate.capabilities,'reliable_stop'],
      required_capabilities:['strong_stop'],disabled_by_policy:[],stop_guarantee:'workspace_vm' as const};
    assert.ok(runFromManifest({...entry,candidate:stop},entry.platform_epoch,entry.files).required_capabilities.includes('strong_stop'));
    assert.throws(()=>runFromManifest({...entry,candidate:{...stop,stop_guarantee:'logical_turn'}},
      entry.platform_epoch,entry.files),{code:'CAPABILITY_UNSUPPORTED'});
    const presets=path.replace('/comparisons','/comparison-presets');
    const origin={comparison_id:saved.id,snapshot_sha256:saved.plan.snapshot_sha256};
    const pin={...origin,name:'report extractor',root_id:second.sid,previous_id:null};
    assert.equal((await http(presets,other)).status,403);
    await db.query('UPDATE harniqo.project_memberships SET can_manage_deployments=false WHERE project_id=$1 AND principal_id=$2',[project,env.principalId]);
    assert.equal((await http(presets,bearer,pin,randomUUID())).status,403);
    await db.query('UPDATE harniqo.project_memberships SET can_manage_deployments=true WHERE project_id=$1 AND principal_id=$2',[project,env.principalId]);
    const pubKey=randomUUID();
    const publish=async(body:object,k=pubKey)=>{
      const res=await http(presets,bearer,body,k);
      assert.equal(res.status,200,await res.clone().text());
      return await res.json() as ComparisonPreset;
    };
    const v1=await publish(pin);
    assert.equal(v1.version,1);
    assert.deepEqual(await publish(pin),v1);
    assert.equal((await http(presets,bearer,{...pin,name:'changed'},pubKey)).status,409);
    const update={...pin,root_id:source.target.sid,previous_id:v1.id};
    const v2=await publish(update,randomUUID());
    assert.equal(v2.version,2);
    assert.equal((await http(presets,bearer,update,randomUUID())).status,409);
    assert.deepEqual(await (await http(presets+'?limit=1',bearer)).json(),{can_publish:true,can_submit:true,items:[v2],next_cursor:v2.id});
    const clonePlan=await send({...combination.draft,prompt:'copy with private edits'},200);
    const cloneBody={draft:clonePlan.draft,snapshot_sha256:clonePlan.snapshot_sha256,origin:{...origin,kind:'copy'}};
    const cloneKey=randomUUID();
    const clone=await (await http(path,bearer,cloneBody,cloneKey)).json() as Comparison;
    assert.notEqual(clone.id,saved.id);
    assert.deepEqual(clone.origin,cloneBody.origin);
    assert.deepEqual(clone.plan,clonePlan);
    assert.equal((await http(path,bearer,{...cloneBody,origin:{...origin,kind:'rerun'}},randomUUID())).status,409);
    const fromPreset={...cloneBody,origin:{...origin,kind:'preset',preset_id:v1.id}};
    assert.equal((await http(path,bearer,fromPreset,cloneKey)).status,409);
    assert.equal((await http(path,bearer,{...fromPreset,origin:{...fromPreset.origin,preset_id:randomUUID()}},randomUUID())).status,404);
    const applied=await (await http(path,bearer,fromPreset,randomUUID())).json() as Comparison;
    assert.deepEqual(applied.origin,fromPreset.origin);
    assert.deepEqual((await (await http(path+'/'+applied.id+'/execution',bearer)).json() as ComparisonProgress).items,[]);
    const reportPath=path+'/'+saved.id+'/report';
    assert.equal((await http(reportPath,other)).status,403);
    const claim=async(cid:string,root:string)=>(await db.query(
      'SELECT harniqo.claim_comparison_workspace($1,$2,$3,$4) AS result',[project,cid,root,env.epoch])).rows[0].result;
    await db.query("SELECT set_config('app.organization_id',$1,false),set_config('app.principal_id',$2,false)",[organizationId,randomUUID()]);
    assert.deepEqual(await claim(saved.id,second.sid),{error:'NOT_FOUND'});
    await db.query("SELECT set_config('app.principal_id',$1,false)",[env.principalId]);
    assert.deepEqual(await claim(saved.id,second.sid),{error:'ISOLATED_WORKSPACE_UNAVAILABLE'});
    const textPlan=await send({...combination.draft,input_snapshot_id:null},200);
    const another=await (await create(textPlan)).json() as Comparison;
    for(const [root,worker] of workers) {
      await db.query("UPDATE harniqo.hermes_execution_bindings b SET ready_until=now()+interval '1 minute' FROM harniqo.run_targets t WHERE t.session_id=$1 AND b.workspace_id=t.workspace_id",[worker]);
      await db.query('BEGIN');
      try {
        // A healthy text-only slot must not capture a comparison with attachments.
        const spare=await provision.get(root)!();
        const [lower,higher]=[worker,spare].sort();
        await db.query('UPDATE harniqo.run_targets SET accepts_files=false WHERE session_id=ANY($1::uuid[])',[[worker,spare]]);
        assert.deepEqual(await claim(saved.id,root),{error:'ISOLATED_WORKSPACE_UNAVAILABLE'});
        if(root===second.sid) {
          // The lower UUID is the only file-capable slot. Dispatching text first
          // must still leave the attachment runnable, including on replay.
          await db.query('SAVEPOINT text_first');
          await db.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=$1',[lower]);
          const text=await claim(another.id,root);
          const replay=await claim(another.id,root);
          const file=await claim(saved.id,root);
          assert.deepEqual([text,replay,file],[{session_id:higher},{session_id:higher},{session_id:lower}]);
          await db.query('ROLLBACK TO SAVEPOINT text_first');
        }
        await db.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=$1',[higher]);
        assert.deepEqual(await claim(saved.id,root),{session_id:higher});
        // Octop output approval requires files even without input attachments.
        const requiresFiles=root===source.target.sid;
        assert.equal(textPlan.candidates.find(c=>c.session_id===root)!.required_capabilities.includes('files'),requiresFiles);
        assert.deepEqual(await claim(another.id,root),requiresFiles
          ? {error:'ISOLATED_WORKSPACE_UNAVAILABLE'} : {session_id:lower});
      } finally { await db.query('ROLLBACK'); }
      await db.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=$1',[worker]);
      if(root===second.sid) {
        await db.query('BEGIN');
        try {
          // A plain prompt can still use a file-capable slot when it is the only option.
          assert.deepEqual(await claim(another.id,root),{session_id:worker});
        } finally { await db.query('ROLLBACK'); }
      }
      assert.deepEqual(await claim(saved.id,root),{session_id:worker});
      assert.deepEqual(await claim(saved.id,root),{session_id:worker});
      assert.deepEqual(await claim(another.id,root),{error:'ISOLATED_WORKSPACE_UNAVAILABLE'});
      const t=root===second.sid?second:source.target;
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
    // Only live balances change. The stored terms, history and successful
    // request-key replay survive, but a new submission cannot overcommit.
    const projectUsage=(await db.query('SELECT admitted_runs FROM harniqo.workbench_project_budgets WHERE project_id=$1',[project])).rows[0].admitted_runs;
    await db.query('UPDATE harniqo.workbench_project_budgets SET admitted_runs=run_limit-1 WHERE project_id=$1',[project]);
    const insufficient=await send(combination.draft,200);
    assert.deepEqual(insufficient.blockers,['project_quota']);
    assert.equal((await create(insufficient)).status,422);
    assert.equal((await create(combination)).status,409);
    assert.deepEqual(await (await create(combination,key)).json(),saved);
    const denied=await http(execution,bearer,start,commandKey);
    assert.equal(denied.status,409);
    assert.partialDeepStrictEqual(await denied.json(),{code:'BUDGET_EXCEEDED'});
    assert.deepEqual((await status()).items,[]);
    await db.query('UPDATE harniqo.workbench_project_budgets SET admitted_runs=$2 WHERE project_id=$1',[project,projectUsage]);
    assert.deepEqual(await send(combination.draft,200),saved.plan);
    const starts=await Promise.all([commandKey,commandKey,randomUUID()].map(k=>http(execution,bearer,start,k)));
    for(const r of starts) assert.equal(r.status,200,await r.clone().text());
    const first=await wait(0);
    assert.ok(first.run_id,JSON.stringify(first));
    assert.equal(first.session_id,workers.get(source.target.sid));
    assert.equal((await status()).items[1]?.state,'pending');
    const reviews=path+'/'+saved.id+'/reviews';
    const analysis=async(token=bearer,query='')=>{
      const res=await http(reviews+query,token);
      assert.equal(res.status,200,await res.clone().text());
      return await res.json() as ComparisonAnalysis;
    };
    const choice={kind:'choice',root_id:first.root_id,run_id:first.run_id,snapshot_sha256:start.snapshot_sha256,
      task_scope:'report extraction',reason:'few edits'};
    assert.equal((await http(reviews,other)).status,403);
    assert.equal((await http(reviews,bearer,choice,randomUUID())).status,409);
    assert.equal((await analysis()).metrics[1]!.active_phase,'waiting');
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
    const finish=async(run:string,state:'failed'|'cancelled'='failed')=>{
      await db.query("UPDATE harniqo.runs SET state=$2,ended_at=now(),revision=revision+1 WHERE id=$1",[run,state]);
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
    const receiptKey=randomUUID();
    const review={...choice,root_id:next.root_id,run_id:next.run_id};
    assert.equal((await http(reviews,bearer,{...review,run_id:first.run_id},randomUUID())).status,409);
    assert.equal((await http(reviews,bearer,{...review,task_scope:' '},randomUUID())).status,400);
    assert.equal((await http(reviews,bearer,{...review,snapshot_sha256:'c'.repeat(64)},randomUUID())).status,409);
    const receipts=await Promise.all([1,2].map(async()=>{
      const r=await http(reviews,bearer,review,receiptKey);
      assert.equal(r.status,200,await r.clone().text());
      return await r.json() as ComparisonReview;
    }));
    assert.deepEqual(receipts[0],receipts[1]);
    assert.equal(receipts[0]!.author_id,env.principalId);
    assert.equal((await http(reviews,bearer,{...review,reason:'revised'},receiptKey)).status,409);
    assert.equal((await http(reviews,bearer,{...choice,kind:'note'},randomUUID())).status,200);
    const recent=await analysis(bearer,'?limit=1');
    assert.ok(recent.next_cursor && recent.can_review);
    assert.deepEqual((await analysis(bearer,'?cursor='+recent.next_cursor)).items,[receipts[0]]);
    assert.equal(recent.metrics[1]!.tool_starts,25);
    assert.equal(recent.metrics[1]!.startup_ms,null);
    assert.deepEqual(recent.metrics[0]!.model_cost,{precision:'unknown'});
    // Controlled usage and pricing on a failed candidate before reconciliation.
    const candidate=saved.plan.candidates[1]!;
    await db.query(`INSERT INTO harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,
      execution_target_id,deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,
      native_session_id,native_run_id,start_authorized_at)
      SELECT organization_id,project_id,principal_id,id,$2,workspace_id,execution_target_id,deployment_revision_id,
        gen_random_uuid(),$3,$4,1,'controlled','run_'||repeat('c',32),now() FROM harniqo.runs WHERE id=$1`,
      [next.run_id,attempt,candidate.harness_release_id,saved.plan.platform_epoch]);
    await db.query(`UPDATE harniqo.hermes_attempts h SET released_at=e.allocated_at+interval '4 seconds'
      FROM harniqo.attempt_environment_usage e WHERE e.attempt_id=h.attempt_id AND h.attempt_id=$1`,[attempt]);
    await db.query(`UPDATE harniqo.runs r SET started_at=e.allocated_at+interval '1 second',ended_at=e.allocated_at+interval '3 seconds'
      FROM harniqo.attempt_environment_usage e WHERE e.run_id=r.id AND r.id=$1`,[next.run_id]);
    const unpriced=(await analysis()).metrics[1]!;
    assert.equal(unpriced.startup_ms,1000);
    assert.equal(unpriced.execution_ms,2000);
    assert.equal(unpriced.environment_ms,4000);
    assert.equal(unpriced.model_cost.precision,'unknown');
    assert.deepEqual(unpriced.environment_cost,{precision:'unknown'});
    const reportedUsage=async()=>{
      const response=await http('/v1/organizations/'+organizationId+'/projects/'+project+'/runs/'+next.run_id+'/usage',bearer);
      assert.equal(response.status,200);
      const {records}=await response.json() as {records:{attempt_id:string;model?:string;tokens?:unknown}[]};
      assert.equal(records.length,1);
      assert.equal(records[0]!.attempt_id,attempt);
      return records[0]!;
    };
    // A provider can report the model without token counters. Later counters
    // cannot erase that observation or silently resolve conflicting names.
    assert.equal((await detail(bearer)).served_model,null);
    await db.query(`INSERT INTO harniqo.attempt_model_usage(usage_id,organization_id,project_id,principal_id,run_id,
      attempt_id,native_run_id,precision,source,served_model)
      SELECT gen_random_uuid(),organization_id,project_id,principal_id,run_id,attempt_id,native_run_id,
        'unknown','unavailable','model-b' FROM harniqo.hermes_attempts WHERE attempt_id=$1`,[attempt]);
    assert.equal((await detail(bearer)).served_model,'model-b','model without token counts');
    const provisional=await reportedUsage();
    assert.equal(provisional.model,'model-b');
    assert.equal(provisional.tokens,undefined);
    const unmetered=(await analysis()).metrics[1]!;
    assert.equal(unmetered.total_tokens,null);
    assert.equal(unmetered.input_tokens,null);
    assert.equal(unmetered.output_tokens,null);
    assert.equal(unmetered.model_cost.precision,'unknown');
    await db.query(`INSERT INTO harniqo.attempt_model_usage(usage_id,organization_id,project_id,principal_id,run_id,
      attempt_id,native_run_id,precision,source,served_model,input_tokens,output_tokens,total_tokens)
      SELECT gen_random_uuid(),organization_id,project_id,principal_id,run_id,attempt_id,native_run_id,
        'actual','opencode_message_usage','model-b',NULL,NULL,125 FROM harniqo.hermes_attempts WHERE attempt_id=$1`,[attempt]);
    const totalOnly=(await analysis()).metrics[1]!;
    assert.equal(totalOnly.total_tokens,125);
    assert.equal(totalOnly.input_tokens,null);
    assert.equal(totalOnly.output_tokens,null);
    assert.equal(totalOnly.model_cost.precision,'unknown');
    const totalReport=await (await http(reportPath,bearer)).json() as ComparisonReport;
    assert.equal(totalReport.items[1]!.metrics?.total_tokens,125);
    assert.equal(totalReport.items[0]!.metrics?.total_tokens,null);
    await db.query(`UPDATE harniqo.attempt_model_usage SET input_tokens=100,output_tokens=25
      WHERE attempt_id=$1 AND precision='actual'`,[attempt]);
    assert.equal((await detail(bearer)).served_model,'model-b');
    await db.query(`UPDATE harniqo.attempt_model_usage SET served_model='different'
      WHERE attempt_id=$1 AND precision='unknown'`,[attempt]);
    // Check price identity and duration independently of the real, model-only pinned card.
    assert.equal((await analysis()).metrics[1]!.model_cost.precision,'unknown');
    const price=async(model:string)=>(await db.query(`SELECT trim_scale(x.model)::text AS model,
      trim_scale(x.environment)::text AS environment FROM harniqo.attempt_model_usage u
      JOIN harniqo.attempt_environment_usage e USING(attempt_id)
      CROSS JOIN LATERAL harniqo.comparison_estimates(jsonb_populate_record(NULL::harniqo.run_rate_snapshots,
        jsonb_build_object('model',$2::text,'input_per_million',1.25,'output_per_million',2,'environment_per_second',0.02)),
        u,e.duration_ms) x WHERE u.attempt_id=$1 AND u.precision='actual'`,[attempt,model])).rows[0];
    assert.equal((await detail(bearer)).served_model,null,'contradictory model receipts');
    assert.deepEqual(await price('model-b'),{model:null,environment:'0.08'});
    assert.equal((await reportedUsage()).model,undefined);
    await db.query(`UPDATE harniqo.attempt_model_usage SET served_model=NULL
      WHERE attempt_id=$1 AND precision='unknown'`,[attempt]);
    assert.equal((await detail(bearer)).served_model,'model-b');
    assert.equal((await reportedUsage()).model,'model-b');
    const observed=(await analysis()).metrics[1]!;
    assert.equal(observed.input_tokens,100);
    assert.equal(observed.output_tokens,25);
    assert.equal(observed.total_tokens,125);
    // Reopen the original comparison after allocation and metering. A terminal
    // Run no longer has an active lease, but its attempt still owns the bill.
    const reopened=await status();
    const failedDetail=await detail(bearer);
    const summary=await (await http(reportPath,bearer)).json() as ComparisonReport;
    assert.equal(reopened.items[0]!.attempt_id,null);
    assert.equal(reopened.items[1]!.state,'failed');
    assert.equal(failedDetail.error,'model_unavailable');
    assert.equal(failedDetail.artifacts[0]!.attempt_id,attempt);
    assert.equal(summary.items[1]!.artifact_count,failedDetail.artifacts.length);
    assert.deepEqual(summary.items[1]!.metrics,observed);
    for (const item of [failedDetail,observed,summary.items[1]!,reopened.items[1]!]) {
      assert.equal(item.run_id,next.run_id);
      assert.equal(item.attempt_id,attempt,'failed candidate must retain its billed attempt in every view');
    }
    console.info(JSON.stringify({scope:'D06 failed comparison',attemptMatched:true,artifactCount:failedDetail.artifacts.length,
      inputTokens:observed.input_tokens,outputTokens:observed.output_tokens}));
    const frozenEstimate={precision:'estimated',currency:'CNY',price_version:priceCard.price_version,amount:'0.000175'};
    assert.deepEqual(observed.model_cost,frozenEstimate);
    const checkDatasetMember=await verifyDatasets(env,project);
    const checkExperimentMember=await verifyExperiments(env,db,project,draft.session_ids,provision.get(source.target.sid)!);
    let chosenPreset:ComparisonPreset;
    const viewer=await db.query(`INSERT INTO harniqo.project_memberships(organization_id,project_id,principal_id,can_read,can_submit)
      SELECT organization_id,$2,principal_id,true,false FROM harniqo.external_identities
      WHERE organization_id=$1 AND subject='other-principal' RETURNING principal_id`,[organizationId,project]);
    try {
      await checkDatasetMember();
      await checkExperimentMember(viewer.rows[0].principal_id);
      assert.equal(await directory(other),true);
      const visible=await analysis(other);
      const exported=await http(reportPath,other);
      assert.equal(exported.status,200,await exported.clone().text());
      const report=await exported.json() as ComparisonReport;
      assert.equal(report.items[0]!.state,'cancelled');
      assert.equal(report.items[1]!.run_id,next.run_id);
      assert.equal(report.items[1]!.artifact_count,1);
      assert.equal(report.items[1]!.choices,1);
      assert.equal(report.items[1]!.metrics?.tool_starts,25);
      assert.match(report.items[1]!.output_sha256!,/^[a-f0-9]{64}$/);
      assert.doesNotMatch(JSON.stringify(report),/private-args|partial reply|report.txt|endpoint_ref|few edits|compare this task/);
      assert.equal((await db.query('SELECT actor FROM harniqo.comparison_exports WHERE report_id=$1',[report.report_id])).rows[0].actor,viewer.rows[0].principal_id);
      assert.equal((await http(presets,other,pin,randomUUID())).status,403);
      assert.equal(visible.can_review,false);
      assert.equal(visible.items.length,2);
      assert.equal((await http(reviews,other,review,randomUUID())).status,403);
      await db.query('UPDATE harniqo.project_memberships SET can_submit=true WHERE project_id=$1 AND principal_id=$2',
        [project,viewer.rows[0].principal_id]);
      await checkDatasetMember();
      const operator=await http(reviews,other,review,randomUUID());
      assert.equal(operator.status,200);
      assert.equal((await operator.json() as ComparisonReview).author_id,viewer.rows[0].principal_id);
      assert.equal((await analysis(other)).items.length,3);
      await env.desktopComparison?.(project,saved.id);
      // An operator's choice is not a project default. A maintainer must explicitly
      // publish the same frozen candidate, including after a lost response.
      const selections=(await analysis(bearer)).items.filter(r=>r.author_id===viewer.rows[0].principal_id &&
        r.review.kind==='choice' && r.review.run_id===next.run_id);
      assert.equal(selections.length,env.desktopComparison?2:1);
      const chosen=selections.find(r=>!env.desktopComparison||r.review.task_scope==='partial file extraction')!;
      assert.equal(chosen.review.root_id,second.sid);
      const selectedPin={name:pin.name,previous_id:v2.id,comparison_id:chosen.comparison_id,
        snapshot_sha256:chosen.review.snapshot_sha256,root_id:chosen.review.root_id};
      assert.equal((await http(presets,other,selectedPin,randomUUID())).status,403);
      const selectedKey=randomUUID();
      chosenPreset=await publish(selectedPin,selectedKey);
      assert.deepEqual(await publish(selectedPin,selectedKey),chosenPreset);
      assert.deepEqual(chosenPreset.source,selectedPin);
      assert.equal(chosenPreset.version,3);
      assert.equal(chosenPreset.deployment_id,saved.plan.candidates[1]!.deployment_id);
      assert.equal(chosenPreset.configuration_sha256,saved.plan.candidates[1]!.configuration_sha256);
      assert.equal(chosenPreset.author_id,env.principalId);
      assert.equal((await http(presets,bearer,{...selectedPin,root_id:source.target.sid},selectedKey)).status,409);
      assert.doesNotMatch(JSON.stringify(chosenPreset),/partial reply|report.txt|retain the partial artifact/);
      const shared=await detail(other);
      assert.equal(shared.served_model,'model-b');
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
    assert.equal((await http(reportPath,other)).status,403);
    const selectedOrigin={...origin,kind:'preset',preset_id:chosenPreset.id};
    const launch=async(concurrency:number,usePreset=false)=>{
      const plan=await send({...draft,mode:'configuration',concurrency,input_snapshot_id:null},200);
      const response=usePreset?await http(path,bearer,{origin:selectedOrigin,draft:plan.draft,snapshot_sha256:plan.snapshot_sha256},randomUUID()):await create(plan);
      assert.equal(response.status,200,await response.clone().text());
      const fresh=await response.json() as Comparison;
      if(usePreset) {
        assert.notEqual(fresh.id,saved.id);
        assert.deepEqual(fresh.origin,selectedOrigin);
        const reused=fresh.plan.candidates.find(c=>c.deployment_id===chosenPreset.deployment_id)!;
        assert.equal(reused.configuration_sha256,chosenPreset.configuration_sha256);
        assert.equal(reused.deployment_revision_id,chosenPreset.deployment_revision_id);
        assert.equal(reused.release_id,chosenPreset.release_id);
        assert.deepEqual((await (await http(path+'/'+fresh.id+'/execution',bearer)).json() as ComparisonProgress).items,[]);
        console.info(JSON.stringify({scope:'M5-06 choice reuse',candidate:2,operatorPublish:403,
          maintainerReplay:true,configurationMatched:true,automaticStarts:0}));
      }
      execution=path+'/'+fresh.id+'/execution';
      const body={...start,snapshot_sha256:plan.snapshot_sha256};
      assert.equal((await http(execution,bearer,body,randomUUID())).status,200);
      return body;
    };
    const orgPolicy=(await db.query('SELECT admitted_runs,concurrent_limit FROM harniqo.workbench_organization_budgets WHERE organization_id=$1',[organizationId])).rows[0];
    await db.query('UPDATE harniqo.workbench_organization_budgets SET concurrent_limit=1,admitted_runs=run_limit-1 WHERE organization_id=$1',[organizationId]);
    const constrained=await send({...combination.draft,concurrency:2,input_snapshot_id:null},200);
    assert.deepEqual(new Set(constrained.blockers),new Set(['organization_quota','organization_concurrency']));
    assert.equal((await create(constrained)).status,422);
    await db.query('UPDATE harniqo.workbench_organization_budgets SET concurrent_limit=$2,admitted_runs=$3 WHERE organization_id=$1',
      [organizationId,orgPolicy.concurrent_limit,orgPolicy.admitted_runs]);
    for(const provisionOne of provision.values()) await provisionOne();
    await launch(2,true);
    const left=await wait(0);
    // The two independent comparison roots share the upstream pool set by
    // verifyExperiments. A database-side refusal must also roll back the
    // second slot assignment, including when preflight was concurrent.
    const endpointRefs=combination.candidates.map(c=>c.endpoint_ref);
    const pool=(await db.query('SELECT pool_id FROM harniqo.provider_endpoints WHERE endpoint_ref=$1',[endpointRefs[0]])).rows[0].pool_id;
    const blocked=async()=> (await db.query(`SELECT 1 FROM harniqo.comparison_jobs j
      WHERE comparison_id=$1 AND ordinal=2 AND session_id IS NULL AND run_id IS NULL AND issue IS NULL AND ready_at>queued_at`,
      [execution.split('/').at(-2)])).rowCount===1;
    for(let i=0;i<50 && !await blocked();i++) await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(await blocked(),true);
    assert.deepEqual((await db.query('SELECT free::int FROM harniqo.provider_capacity WHERE id=$1',[pool])).rows,[{free:0}]);
    await configurePool(db,pool,endpointRefs,2,2,1);
    await db.query('UPDATE harniqo.comparison_jobs SET ready_at=now() WHERE comparison_id=$1 AND ordinal=2',[execution.split('/').at(-2)]);
    const right=await wait(1);
    assert.ok(left.run_id && right.run_id,JSON.stringify([left,right]));
    const pair=await db.query('SELECT input_snapshot_id,state FROM harniqo.runs WHERE id=ANY($1::uuid[])',[[left.run_id,right.run_id]]);
    assert.equal(pair.rowCount,2);
    assert.equal(pair.rows[0].input_snapshot_id,pair.rows[1].input_snapshot_id);
    await finish(left.run_id);
    assert.equal((await status()).items[1]?.run_id,right.run_id);
    await finish(right.run_id);
    await provision.get(second.sid)!();
    const prior=await (await http(execution.replace('/execution',''),bearer)).json() as Comparison;
    assert.deepEqual(prior.origin,selectedOrigin);
    const v4=await publish({...update,previous_id:chosenPreset.id},randomUUID());
    assert.equal(v4.version,4);
    assert.notEqual(v4.deployment_id,chosenPreset.deployment_id);
    assert.deepEqual(await (await http(path+'/'+prior.id,bearer)).json(),prior);
    assert.deepEqual(await (await http(path+'/'+applied.id,bearer)).json(),applied);
    const oldResults=await status();
    const rerun={draft:prior.plan.draft,snapshot_sha256:prior.plan.snapshot_sha256,
      origin:{kind:'rerun',comparison_id:prior.id,snapshot_sha256:prior.plan.snapshot_sha256}};
    let rerunKey:string=randomUUID();
    if(env.desktopComparisonRerun) {
      const children=()=>db.query<{id:string;request_key:string}>(`SELECT id,request_key FROM harniqo.comparisons
        WHERE project_id=$1 AND origin->>'kind'='rerun' AND origin->>'comparison_id'=$2`,[project,prior.id]);
      await env.desktopComparisonRerun(prior.id,null);
      const created=await children();
      assert.equal(created.rowCount,1);
      const child=created.rows[0]!;
      await env.desktopComparisonRerun(prior.id,child.id);
      assert.deepEqual((await children()).rows,created.rows);
      rerunKey=child.request_key;
    }
    const repeat=await http(path,bearer,rerun,rerunKey);
    assert.equal(repeat.status,200,await repeat.clone().text());
    const fresh=await repeat.json() as Comparison;
    assert.deepEqual(fresh.origin,rerun.origin);
    assert.notEqual(fresh.id,prior.id);
    const receiptPath=path+'/'+prior.id+'/rerun-receipt';
    const receipt=await http(receiptPath,bearer,undefined,rerunKey);
    assert.equal(receipt.status,200,await receipt.clone().text());
    assert.equal(receipt.headers.get('cache-control'),'no-store');
    assert.deepEqual(await receipt.json(),fresh);
    assert.deepEqual(fresh.plan,prior.plan);
    assert.equal((await http(receiptPath,other,undefined,rerunKey)).status,403);
    assert.equal((await http(receiptPath,bearer)).status,400);
    assert.equal((await http(receiptPath,bearer,undefined,randomUUID())).status,404);
    assert.equal((await http(path+'/'+saved.id+'/rerun-receipt',bearer,undefined,rerunKey)).status,404);
    assert.equal((await http(receiptPath,bearer,undefined,cloneKey)).status,404);
    assert.deepEqual(await (await http(path+'/'+prior.id,bearer)).json(),prior);
    assert.deepEqual(await status(),oldResults);
    assert.deepEqual(await (await http(path,bearer,rerun,rerunKey)).json(),fresh);
    assert.deepEqual(await (await http(path+'/'+fresh.id,bearer)).json(),fresh);
    assert.equal((await status()).items[1]!.run_id,right.run_id);
    execution=path+'/'+fresh.id+'/execution';
    assert.equal((await wait(0)).issue,'ISOLATED_WORKSPACE_UNAVAILABLE');
    const surviving=await wait(1);
    assert.ok(surviving.run_id && surviving.run_id!==right.run_id && surviving.session_id!==right.session_id);
    await finish(surviving.run_id);
    assert.deepEqual(await (await http(path+'/'+prior.id+'/execution',bearer)).json(),oldResults);
    console.info(JSON.stringify({scope:'M5-05 rerun receipt',pinned:chosenPreset.version,current:v4.version,newRun:true,newWorkspace:true,
      originalUnchanged:true,readOnlyLookup:true,sameKeyReplay:true,wrongSource:404,unauthorized:403}));
    await provision.get(source.target.sid)!();
    const single=await launch(1);
    const active=await wait(0);
    assert.ok(active.run_id);
    const pending={...single,action:'cancel',root_id:second.sid};
    assert.equal((await http(execution,bearer,pending,randomUUID())).status,200);
    assert.equal((await status()).items[1]?.state,'cancelled');
    await finish(active.run_id);
    // Three concurrent admissions. Only the OpenClaw branch runs a Worker
    // here. Its controlled Gateway stays active while the other two Runs
    // receive failure and cancellation evidence, respectively.
    const third=targetFixture(env);
    third.projectId=third.b.projectId=project;
    third.b.budgetPolicyId=second.b.budgetPolicyId;
    await publishTarget(owner,env,third,{harness:'openclaw',approval:false,sharedProject:true});
    const branch=await prepare(third,'openclaw');
    await provision.get(source.target.sid)!();
    await provision.get(second.sid)!();
    await db.query('UPDATE harniqo.workbench_project_budgets SET concurrent_limit=3 WHERE project_id=$1',[project]);
    const trio=await send({...draft,session_ids:[...draft.session_ids,third.sid],concurrency:3,mode:'configuration',
      input_snapshot_id:null,require_approval:false},200);
    assert.deepEqual(trio.blockers,[]);
    assert.deepEqual(trio.candidates.map(c=>c.harness),['octop','opencode','openclaw']);
    const comparison=await (await create(trio)).json() as Comparison;
    execution=path+'/'+comparison.id+'/execution';
    const begin={action:'start',snapshot_sha256:trio.snapshot_sha256};
    const beginKey=randomUUID();
    const output='第三个候选的独立结果';
    await withOpenClawBranch(env,branch,async gateway=>{
      assert.equal((await http(execution,bearer,begin,beginKey)).status,200);
      const [fail,stop,live]=await Promise.all([wait(0),wait(1),wait(2)]);
      assert.ok(fail.run_id && stop.run_id && live.run_id,JSON.stringify([fail,stop,live]));
      assert.equal(live.session_id,branch.sid);
      const pending=await db.query(`SELECT session_id,workspace_id,input_snapshot_id,prompt FROM harniqo.runs
        WHERE id=ANY($1::uuid[]) AND ended_at IS NULL`,[[fail.run_id,stop.run_id,live.run_id]]);
      assert.equal(new Set(pending.rows.map(r=>r.workspace_id)).size,3);
      assert.equal(new Set(pending.rows.map(r=>r.input_snapshot_id)).size,1);
      assert.ok(pending.rows.every(r=>r.prompt===draft.prompt && !trio.draft.session_ids.includes(r.session_id)
        && ![source.target,second,third].some(t=>t.b.workspaceId===r.workspace_id)));
      const deadline=Date.now()+9000;
      while(!gateway.active && Date.now()<deadline) await delay(50);
      assert.ok(gateway.active,JSON.stringify(await status()));
      await finish(fail.run_id);
      const cancelOne={...begin,action:'cancel',root_id:stop.root_id};
      const cancelKey=randomUUID();
      assert.equal((await http(execution,bearer,cancelOne,cancelKey)).status,200);
      assert.deepEqual((await status()).items.map(i=>i.state),['failed','stopping','running']);
      await finish(stop.run_id,'cancelled');
      assert.ok(gateway.active);
      gateway.finish(output);
      gateway.chat('final',2);
      while((await status()).items[2]?.state!=='succeeded' && Date.now()<deadline) await delay(50);
      const complete=await status();
      assert.deepEqual(complete.items.map(i=>i.state),['failed','cancelled','succeeded']);
      for(const [body,key] of [[begin,beginKey],[cancelOne,cancelKey]] as const)
        assert.deepEqual(await (await http(execution,bearer,body,key)).json(),complete);
    });
    const retained=(await status()).items[2]!;
    const result=path+'/'+comparison.id+'/runs/'+retained.run_id;
    assert.equal((await http(result,other)).status,403);
    assert.ok(retained.attempt_id);
    assert.partialDeepStrictEqual(await (await http(result,bearer)).json(),
      {output_text:output,input_matches:true,attempt_id:retained.attempt_id});
    console.info(JSON.stringify({scope:'M5-02 concurrent comparison',workspaces:3,sharedInput:true,
      controlledTerminals:['octop','opencode'],worker:'openclaw',sends:1,outputRetained:true,replay:true}));
    await provision.get(second.sid)!();
    // Another admission takes the last slots after preflight. Dispatch
    // still has to check the locked counters before either Run is admitted.
    await db.query('BEGIN');
    await db.query('UPDATE harniqo.workbench_project_budgets SET admitted_runs=run_limit WHERE project_id=$1',[project]);
    await launch(2);
    await db.query('COMMIT');
    assert.equal((await wait(1)).issue,'BUDGET_EXCEEDED');
    assert.ok((await status()).items.every(i=>!i.run_id));
    assert.equal((await http(reviews,other)).status,403);
    assert.deepEqual(await price('model-b'),{model:'0.000175',environment:'0.08'});
    assert.deepEqual(await price('different'),{model:null,environment:'0.08'});
    const withdrawal={price_version:randomUUID(),previous_version:priceCard.price_version,currency:null,
      input_per_million:null,output_per_million:null,environment_per_second:null};
    assert.equal((await publishPrice(withdrawal,priceScope,'withdraw-pinned')).enabled,false);
    assert.deepEqual((await db.query('SELECT price_version,currency FROM harniqo.rate_head($1,$2,$3,$4,$5)',priceScope)).rows,
      [{price_version:withdrawal.price_version,currency:null}]);
    const snapshot=(await db.query('SELECT price_version FROM harniqo.run_rate_snapshots WHERE run_id=$1',[next.run_id])).rows;
    assert.deepEqual(snapshot,[{price_version:priceCard.price_version}]);
    // Delayed charges belong to the original candidates even after cancellation or failure.
    const terms=randomUUID();
    await db.query(`INSERT INTO harniqo.project_spend_revisions(organization_id,project_id,budget_policy_id,revision_id,
      currency,amount_limit,per_run_hold) VALUES($1,$2,$3,$4,'CNY',100,1)`,[organizationId,project,saved.plan.budget.budget_policy_id,terms]);
    await db.query(`INSERT INTO harniqo.project_spend_accounts(organization_id,project_id,currency,revision_id,held,settled)
      VALUES($1,$2,'CNY',$3,1.01,2.02)`,[organizationId,project,terms]);
    const projectUrl=path.replace('/comparisons','');
    const dataset=(await (await http(projectUrl+'/datasets',bearer)).json() as import('@harniqo/client/runtime').DatasetPage)
      .items.find(v=>v.name==='Harniqo Starter 20' && v.confidential)!;
    const estimate=async(max_spend:string)=>{
      const response=await http(projectUrl+'/experiments/preview',bearer,{experiment_id:randomUUID(),dataset_id:dataset.id,
        session_ids:[second.sid],purpose:'exploratory',repetitions:1,concurrency:1,require_approval:false,
        max_runs:20,max_spend,estimate:null},randomUUID());
      assert.equal(response.status,200,await response.clone().text());
      return await response.json() as import('@harniqo/client/runtime').ExperimentManifest;
    };
    await db.query('UPDATE harniqo.workbench_project_budgets SET run_limit=admitted_runs+2 WHERE project_id=$1',[project]);
    await db.query('UPDATE harniqo.workbench_organization_budgets SET run_limit=greatest(run_limit,admitted_runs+2) WHERE organization_id=$1',[organizationId]);
    const costDraft={...combination.draft,input_snapshot_id:null};
    const funded=await send(costDraft,200);
    assert.deepEqual(funded.blockers,[]);
    const hold=(amount:string)=>db.query('UPDATE harniqo.project_spend_accounts SET held=$2 WHERE project_id=$1',[project,amount]);
    await hold('95.98');
    assert.deepEqual(await send(costDraft,200),funded);
    await hold('95.980000000001');
    const over=await send(costDraft,200);
    assert.deepEqual(over.blockers,['spend']);
    assert.equal((await create(over)).status,422);
    assert.equal((await create(funded)).status,409);
    await hold('1.01');
    assert.deepEqual(await (await http(path+'/'+saved.id,bearer)).json(),saved);
    console.info(JSON.stringify({scope:'M5-01 comparison budget',candidates:2,project:true,organization:true,
      organizationConcurrency:true,exactSpend:true,shortfall:'0.000000000001',unchangedSnapshot:true,dispatchRaceDenied:true}));
    const exact=await estimate('20');
    assert.equal(exact.budget.spend?.remaining,'96.97');
    assert.equal(exact.budget.spend?.planned_hold,'20');
    assert.ok(!exact.blockers.includes('spend'));
    assert.ok((await estimate('19.999999999999')).blockers.includes('spend'));
    for(const run of [first.run_id,next.run_id]) {
      const settlement=randomUUID();
      await db.query("INSERT INTO harniqo.run_spend_holds(run_id,revision_id,state) VALUES($1,$2,'awaiting_bill')",[run,terms]);
      await db.query(`INSERT INTO harniqo.run_spend_statements(run_id,settlement_id,evidence_sha256,charges,amount)
        VALUES($1,$2,repeat('a',64),'[{"model":"0.000000000123","environment":"0.5"}]',0.500000000123)`,[run,settlement]);
      await db.query("UPDATE harniqo.run_spend_holds SET state='settled',settlement_id=$2 WHERE run_id=$1",[run,settlement]);
      const metric=(await analysis()).metrics.find(i=>i.run_id===run)!;
      assert.deepEqual(metric.model_cost,{precision:'actual',currency:'CNY',amount:'0.000000000123',settlement_id:settlement});
      assert.deepEqual(metric.environment_cost,{precision:'actual',currency:'CNY',amount:'0.5',settlement_id:settlement});
    }

  } finally { await db.end(); }
}
