import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import type { Client } from 'pg';
import type { Experiment,ExperimentDraft,ExperimentManifest,ExperimentPage,DatasetPage } from '@harniqo/client/runtime';
import type { DedicatedEnvironment } from '../workbench-worker/dedicated-fixture.integration.ts';
import { manifestHash } from './execution-manifest.ts';
import { planTrials } from './experiments.ts';

export async function verifyExperiments(env:DedicatedEnvironment,db:Client,project:string,roots:string[]) {
  const {http,organizationId:org,bearer,other}=env;
  const projectPath='/v1/organizations/'+org+'/projects/'+project;
  const path=projectPath+'/experiments';
  const read=async<T>(response:Promise<Response>)=>{
    const res=await response;
    assert.equal(res.status,200,await res.clone().text());
    return await res.json() as T;
  };
  const datasets=await read<DatasetPage>(http(projectPath+'/datasets',bearer));
  const dataset=datasets.items.find(v=>v.confidential)!;
  const third=randomUUID();
  // A published target without an active runtime must still have planned trials.
  await db.query(`INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,
    deployment_id,deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id)
    SELECT organization_id,project_id,principal_id,$2,gen_random_uuid(),gen_random_uuid(),'Unbound',gen_random_uuid(),
      gen_random_uuid(),gen_random_uuid(),budget_policy_id,execution_target_id FROM harniqo.run_targets WHERE session_id=$1`,[roots[0],third]);
  const draft:ExperimentDraft={experiment_id:randomUUID(),session_ids:[...roots,third],dataset_id:dataset.id,
    repetitions:3,concurrency:1,purpose:'exploratory',max_runs:180,max_spend:null,require_approval:false,
    estimate:{input_tokens:1000,output_tokens:200,seconds:20}};
  const preview=(params:Partial<ExperimentDraft>={},token=bearer)=>http(path+'/preview',token,{...draft,...params},randomUUID());
  const save=(manifest:ExperimentManifest,key:string=randomUUID(),token=bearer)=>http(path,token,
    {draft:manifest.draft,sha256:manifest.sha256},key);
  const adjust=async(amount:number)=>{
    await db.query('UPDATE harniqo.workbench_project_budgets SET run_limit=run_limit+$2 WHERE project_id=$1',[project,amount]);
    await db.query('UPDATE harniqo.workbench_organization_budgets SET run_limit=run_limit+$2 WHERE organization_id=$1',[org,amount]);
  };
  assert.equal((await preview({},other)).status,403);
  assert.equal((await preview({session_ids:[roots[0]!,roots[0]!]})).status,400);
  assert.equal((await preview({session_ids:[randomUUID()]})).status,404);
  assert.equal((await preview({repetitions:100})).status,400);
  const limited=await read<ExperimentManifest>(preview({max_runs:1}));
  assert.ok(limited.blockers.includes('quota') && limited.blockers.includes('max_runs'));
  assert.equal((await save(limited)).status,409);
  await adjust(200);
  try {
    const m=await read<ExperimentManifest>(preview());
    const {sha256,...body}=m;
    assert.equal(manifestHash(body),sha256);
    assert.deepEqual(m.blockers,[]);
    assert.equal(m.trials.length,180);
    assert.equal(m.eligible,120);
    assert.ok(m.tasks.every(t=>t.id===null));
    assert.doesNotMatch(JSON.stringify(m),/orders\.txt|East=|base64|secret_ref/);
    assert.equal(m.trials.filter(t=>t.candidate===3 && t.issues.includes('configuration')).length,60);
    // Count the fully compatible matrix separately from the intentionally unbound target.
    const compatible={...m.candidates[0]!,session_id:third,deployment_id:m.candidates[2]!.deployment_id,
      pin:{...m.candidates[0]!.pin!,session_id:third,deployment_id:m.candidates[2]!.deployment_id}};
    const full=planTrials(draft,m.tasks,[m.candidates[0]!,m.candidates[1]!,compatible]);
    assert.equal(full.eligible,180);
    assert.ok(m.candidates.every(c=>c.estimate===null));
    assert.ok((await read<ExperimentManifest>(preview({max_spend:'1'}))).blockers.includes('unpriced_budget'));
    const rate=(await db.query(`SELECT harniqo.experiment_quote(jsonb_populate_record(NULL::harniqo.deployment_rate_cards,
      jsonb_build_object('currency','CNY','input_per_million',1.25,'output_per_million',2,'environment_per_second',0.02)),
      1000,200,20,60) AS estimate`)).rows[0].estimate;
    assert.deepEqual(rate,{currency:'CNY',model:'0.099',environment:'24'});
    const unknown=planTrials(draft,[{...m.tasks[0]!,verifier:'code',version_id:randomUUID()}],m.candidates);
    assert.equal(unknown.eligible,0);
    assert.ok(unknown.trials.every(t=>t.issues.includes('verifier')));
    assert.deepEqual(m.trials.map(t=>t.ordinal),Array.from({length:180},(_,i)=>i+1));
    const noFiles=planTrials(draft,m.tasks,[{...m.candidates[0]!,accepts_files:false}]);
    assert.equal(noFiles.trials.filter(t=>t.issues.includes('files')).length,15);
    const changed=await read<ExperimentManifest>(preview({purpose:'reliability'}));
    assert.notEqual(changed.sha256,m.sha256);
    assert.equal((await save({...m,sha256:changed.sha256})).status,409);
    await adjust(-1);
    assert.equal((await save(m)).status,409);
    await adjust(1);
    const key=randomUUID();
    const [a,b]=await Promise.all([read<Experiment>(save(m,key)),read<Experiment>(save(m,key))]);
    assert.deepEqual(a.manifest,m);
    assert.deepEqual(b,a);
    assert.equal((await save(changed,key)).status,409);
    assert.equal((await save(changed)).status,409);
    assert.equal((await save(m,randomUUID(),other)).status,403);
    const persisted=await db.query('SELECT ordinal,task,candidate,repetition,issues FROM harniqo.trials WHERE experiment_id=$1 ORDER BY ordinal',[draft.experiment_id]);
    assert.deepEqual(persisted.rows,m.trials);
    console.log(JSON.stringify({scope:'controlled experiment planning',planned:persisted.rowCount,eligible:m.eligible,
      incompatible:m.trials.length-m.eligible,modelCalls:0}));
    const second=await read<ExperimentManifest>(preview({experiment_id:randomUUID(),purpose:'reliability',repetitions:1}));
    await read<Experiment>(save(second));
    const page=await read<ExperimentPage>(http(path+'?limit=1',bearer));
    assert.equal(page.next_cursor,second.draft.experiment_id);
    assert.equal((await read<ExperimentPage>(http(path+'?cursor='+page.next_cursor,bearer))).items[0]?.id,draft.experiment_id);
    const url=path+'/'+draft.experiment_id;
    assert.equal((await http(url,other)).status,403);
    assert.equal((await http(url.replace(project,randomUUID()),bearer)).status,403);
    assert.equal((await http(url.replace(org,randomUUID()),bearer)).status,403);
    assert.deepEqual(await read<Experiment>(http(url,bearer)),a);
    return async()=>{
      assert.deepEqual(await read<Experiment>(http(url,other)),a);
      assert.equal((await preview({},other)).status,403);
      assert.equal((await save(m,key,other)).status,403);
    };
  } finally {
    await adjust(-200);
    await db.query('UPDATE harniqo.run_targets SET enabled=false WHERE session_id=$1',[third]);
  }
}
