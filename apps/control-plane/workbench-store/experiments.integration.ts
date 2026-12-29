import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import {type Client,Pool} from 'pg';
import {Kysely,PostgresDialect} from 'kysely';
import {databaseConnectionString} from '../workbench-runtime.ts';
import {assignHermesJob,cancelUnstartedAssignment} from '../workbench-execution/store.ts';
import type { ExperimentReport,ExperimentUsage,Experiment,ExperimentDraft,ExperimentManifest,ExperimentPage,ExperimentProgress,DatasetPage } from '@harniqo/client/runtime';
import type { DedicatedEnvironment } from '../workbench-worker/dedicated-fixture.integration.ts';
import { manifestHash } from './execution-manifest.ts';
import { checkPool,configurePool } from './trial-capacity.integration.ts';
import { planTrials } from './experiments.ts';

export async function verifyExperiments(env:DedicatedEnvironment,db:Client,project:string,roots:string[],provision:()=>Promise<string>) {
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
    const judged=datasets.items.find(v=>v.name===JSON.parse(readFileSync(
      new URL('../../desktop/src/renderer/dataset-judge.json',import.meta.url),'utf8')).name)!;
    const judgePlan=await read<ExperimentManifest>(preview({dataset_id:judged.id}));
    assert.deepEqual(judgePlan.tasks.map(t=>t.verifier),['exact_text','judge']);
    assert.ok(judgePlan.tasks.every(t=>t.judge?.criteria===2 && t.judge.model==='qwen3.8-flash'));
    assert.notEqual(judgePlan.tasks[0]!.version_id,judgePlan.tasks[0]!.judge!.version_id);
    assert.equal(judgePlan.tasks[1]!.version_id,judgePlan.tasks[1]!.judge!.version_id);
    assert.ok(judgePlan.eligible>0 && judgePlan.trials.every(t=>!t.issues.includes('verifier')));
    const capped=await read<ExperimentManifest>(preview({dataset_id:judged.id,max_spend:'100'}));
    assert.ok(capped.blockers.includes('unpriced_budget'));
    assert.equal((await save(capped)).status,409);
    assert.doesNotMatch(JSON.stringify(judgePlan),/rubric|expected/);
    const browser=datasets.items.find(v=>v.name==='Harniqo 浏览器预约')!;
    const replayPlan=await read<ExperimentManifest>(preview({dataset_id:browser.id}));
    assert.equal(replayPlan.tasks[0]?.version_id,'ec10ecd0-4c15-41ad-b769-bb08144de5a0');
    assert.equal(replayPlan.tasks[0]?.verifier,'browser');
    assert.ok(replayPlan.eligible>0);
    assert.ok(replayPlan.trials.every(t=>!t.issues.includes('verifier')));
    assert.doesNotMatch(JSON.stringify(replayPlan),/"checks"|"expected"|"page_base64"|page\.html/);
    const python=datasets.items.find(v=>v.name==='Harniqo Python 代码测试')!;
    const codePlan=await read<ExperimentManifest>(preview({dataset_id:python.id}));
    assert.equal(codePlan.tasks[0]?.version_id,'53432448-8d75-4b38-a9e3-06ac5f749857');
    assert.equal(codePlan.tasks[0]?.verifier,'code');
    assert.ok(codePlan.trials.every(t=>!t.issues.includes('verifier')));
    assert.doesNotMatch(JSON.stringify(codePlan),/"cases"|"expected"|"stdin"/);
    const docVersion=datasets.items.find(v=>v.name==='Harniqo 文件与办公文档')!;
    const docPlan=await read<ExperimentManifest>(preview({dataset_id:docVersion.id}));
    assert.equal(docPlan.tasks.length,4);
    assert.ok(docPlan.tasks.every(t=>t.verifier==='file' && t.version_id==='4c5e2549-97bb-47d2-8af9-ecf75bd225fc' && t.version_sha256));
    assert.ok(docPlan.trials.every(t=>!t.issues.includes('verifier')));
    assert.doesNotMatch(JSON.stringify(docPlan),/"checks"|"expected"|SUM\(B2:B3\)/);
    const m=await read<ExperimentManifest>(preview());
    const {sha256,...body}=m;
    assert.equal(manifestHash(body),sha256);
    assert.deepEqual(m.blockers,[]);
    assert.equal(m.trials.length,180);
    assert.equal(m.eligible,120);
    assert.ok(m.tasks.every(t=>t.id===null && !!t.version_id && !!t.version_sha256));
    const unpinned=planTrials(draft,[{...m.tasks[0]!,version_sha256:null}],m.candidates);
    assert.ok(unpinned.trials.every(t=>t.issues.includes('verifier')));
    assert.doesNotMatch(JSON.stringify(m),/orders\.txt|East=|base64|secret_ref/);
    assert.equal(m.trials.filter(t=>t.candidate===3 && t.issues.includes('configuration')).length,60);
    // Count the fully compatible matrix separately from the intentionally unbound target.
    const compatible={...m.candidates[0]!,session_id:third,deployment_id:m.candidates[2]!.deployment_id,
      pin:{...m.candidates[0]!.pin!,session_id:third,deployment_id:m.candidates[2]!.deployment_id}};
    const full=planTrials(draft,m.tasks,[m.candidates[0]!,m.candidates[1]!,compatible]);
    assert.equal(full.eligible,180);
    // Only the second pinned root has a model price. Its 60 eligible runs
    // must not price its neighbour or invent a rate for the environment.
    assert.deepEqual(m.candidates.map(c=>c.estimate),[null,{currency:'CNY',model:'0.099',environment:null},null]);
    assert.ok((await read<ExperimentManifest>(preview({max_spend:'1'}))).blockers.includes('unpriced_budget'));
    const rate=(await db.query(`SELECT harniqo.experiment_quote(jsonb_populate_record(NULL::harniqo.deployment_rate_cards,
      jsonb_build_object('currency','CNY','input_per_million',1.25,'output_per_million',2,'environment_per_second',0.02)),
      1000,200,20,60) AS estimate`)).rows[0].estimate;
    assert.deepEqual(rate,{currency:'CNY',model:'0.099',environment:'24'});
    const unknown=planTrials(draft,[{...m.tasks[0]!,verifier:'code',version_id:randomUUID()}],m.candidates);
    assert.equal(unknown.eligible,0);
    assert.ok(unknown.trials.every(t=>t.issues.includes('verifier')));
    assert.deepEqual(m.trials.map(t=>t.ordinal),Array.from({length:180},(_,i)=>i+1));
    // Octop output approval always needs files. OpenCode needs them for the five file tasks.
    const noFiles=planTrials(draft,m.tasks,m.candidates.slice(0,2).map(c=>({...c,accepts_files:false})));
    const blockedByFiles=(candidate:number)=>noFiles.trials.filter(t=>t.candidate===candidate && t.issues.includes('files'));
    assert.equal(blockedByFiles(1).length,60);
    assert.equal(blockedByFiles(2).length,15);
    assert.equal((await preview({purpose:'reliability'})).status,400);
    assert.equal((await preview({purpose:'baseline',injections:{run_cancel:[1]}})).status,400);
    for(const injections of [{agent_execution:[4096]},{run_cancel:[7]},{runner_pre_dispatch:[1]},
      {run_cancel:[2],agent_execution:[2]}])
      assert.equal((await preview({purpose:'reliability',injections})).status,400);
    const changed=await read<ExperimentManifest>(preview({purpose:'reliability',injections:{run_cancel:[1]}}));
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
    const second=await read<ExperimentManifest>(preview({experiment_id:randomUUID(),purpose:'reliability',repetitions:1,
      retry_undispatched:true,injections:{agent_execution:[1],runner_after_start:[2],runner_pre_dispatch:[4],verifier_execution:[5],run_cancel:[7]}}));
    const revised=await read<ExperimentManifest>(preview({...second.draft,injections:{agent_execution:[2]}}));
    assert.notEqual(revised.sha256,second.sha256);
    assert.equal((await save({...revised,sha256:second.sha256})).status,409);
    await read<Experiment>(save(second));
    const faultReport=()=>read<ExperimentReport>(http(path+'/'+second.draft.experiment_id+'/report',bearer));
    const samples=(await faultReport()).reliability!;
    assert.deepEqual(samples.map(t=>t.ordinal),[1,2,4,5,7]);
    assert.ok(samples.every(t=>t.observation==='pending' && t.reconciliation_seq===null));
    const page=await read<ExperimentPage>(http(path+'?limit=1',bearer));
    assert.equal(page.next_cursor,second.draft.experiment_id);
    assert.equal((await read<ExperimentPage>(http(path+'?cursor='+page.next_cursor,bearer))).items[0]?.id,draft.experiment_id);
    const url=path+'/'+draft.experiment_id;
    assert.equal((await http(url,other)).status,403);
    assert.equal((await http(url.replace(project,randomUUID()),bearer)).status,403);
    assert.equal((await http(url.replace(org,randomUUID()),bearer)).status,403);
    assert.deepEqual(await read<Experiment>(http(url,bearer)),a);
    const parent={experiment_id:draft.experiment_id,sha256:m.sha256};
    const repeat={experiment_id:randomUUID(),rerun_of:parent};
    assert.equal((await preview({rerun_of:parent})).status,400);
    assert.equal((await preview({...repeat,repetitions:1})).status,409);
    assert.equal((await preview({...repeat,purpose:'reliability'})).status,409);
    assert.equal((await preview({...repeat,rerun_of:{...parent,sha256:'0'.repeat(64)}})).status,409);
    assert.equal((await preview({...repeat,rerun_of:{...parent,experiment_id:randomUUID()}})).status,404);
    assert.equal((await preview(repeat,other)).status,403);
    const original=await read<ExperimentManifest>(preview(repeat));
    assert.deepEqual(original.blockers,[]);
    const flipFiles=()=>db.query('UPDATE harniqo.run_targets SET accepts_files=NOT accepts_files WHERE session_id=$1',[roots[0]]);
    await flipFiles();
    try {
      const drift=await read<ExperimentManifest>(preview(repeat));
      assert.ok(drift.blockers.includes('source_candidates'));
      assert.equal((await save(original)).status,409);
      assert.equal((await save(drift)).status,409);
      await env.desktopRerunExperiment?.(project,draft.experiment_id,true);
    } finally {await flipFiles();}
    await adjust(-1);
    try {
      const copy=await read<ExperimentManifest>(preview(repeat));
      assert.deepEqual(copy.blockers,[]);
      assert.deepEqual(copy.tasks,m.tasks);
      assert.deepEqual(copy.candidates,m.candidates);
      assert.deepEqual(copy.trials,m.trials);
      assert.notEqual(copy.sha256,m.sha256);
      assert.equal((await save(original)).status,409);
      const retry=randomUUID();
      const child=await read<Experiment>(save(copy,retry));
      assert.deepEqual(child.manifest.draft.rerun_of,parent);
      assert.deepEqual(await read<Experiment>(save(copy,retry)),child);
      const rerun=await read<ExperimentReport>(http(path+'/'+repeat.experiment_id+'/report',bearer));
      const prior=await read<ExperimentReport>(http(url+'/report',bearer));
      assert.equal(rerun.progress.state,'planned');
      assert.equal(rerun.usage.admitted,0);
      assert.equal(new Set([...rerun.items,...prior.items].map(t=>t.trial_id)).size,360);
      assert.deepEqual(await read<Experiment>(http(url,bearer)),a);
      await env.desktopRerunExperiment?.(project,draft.experiment_id,false);
      console.log(JSON.stringify({scope:'fixed rerun',planned:rerun.items.length,distinctTrials:360,priorUnchanged:true,modelCalls:0}));
    } finally {await adjust(1);}
    const usage=(after=0)=>read<ExperimentUsage>(http(url+'/usage?after='+after,bearer));
    const report=()=>read<ExperimentReport>(http(url+'/report',bearer));
    const planned=await report();
    assert.equal(planned.summary.final.planned,180);
    assert.equal(planned.reliability,undefined);
    assert.equal(planned.summary.final.valid,0);
    assert.equal(planned.items.filter(r=>r.final==='pending').length,120);
    assert.equal(planned.items.filter(r=>r.final==='incompatible').length,60);
    assert.equal((await http(url+'/report',other)).status,403);
    assert.equal((await http(url.replace(project,randomUUID())+'/report',bearer)).status,403);
    const empty=await usage();
    assert.equal(empty.planned,180);
    assert.equal(empty.admitted,0);
    assert.equal(empty.billing.amount,null);
    assert.equal(empty.items.length,30);
    assert.ok(empty.items.every(x=>x.billing==='no_run' && !x.attempts.length));
    assert.equal((await http(url+'/usage?after=-1',bearer)).status,400);
    assert.equal((await http(url+'/usage?after=4096',bearer)).status,400);
    assert.equal((await http(url+'/usage',other)).status,403);
    assert.equal((await http(url.replace(project,randomUUID())+'/usage',bearer)).status,403);
    const execution=url+'/execution';
    const status=(token=bearer)=>read<ExperimentProgress>(http(execution,token));
    const command=(action:string,revision:number,k:string=randomUUID(),token=bearer)=>
      http(execution,token,{action,revision,sha256},k);
    assert.equal((await status()).state,'planned');
    assert.equal((await http(execution,other)).status,403);
    assert.equal((await http(execution.replace(project,randomUUID()),bearer)).status,403);
    assert.equal((await command('resume',0)).status,409);
    const pool=await checkPool(db,m,env.ownerUrl);
    const [textOnly,isolated]=[await provision(),await provision()].sort();
    await db.query('UPDATE harniqo.run_targets SET accepts_files=false WHERE session_id=$1',[textOnly]);
    const startKey=randomUUID();
    const start=()=>read<ExperimentProgress>(command('start',0,startKey));
    const replies=await Promise.all([start(),start()]);
    assert.ok(replies.every(p=>p.revision===1 && p.items.length===180));
    assert.equal((await command('pause',1,startKey)).status,409);
    // Pausing during input staging can requeue that Trial behind its siblings.
    // Pin the intended orders.txt Run before checking pause/resume and its ledger.
    let live=await status();
    for(let i=0;i<100 && !live.items[0]?.run_id && live.items[0]?.state!=='failed';i++) {
      await new Promise(resolve=>setTimeout(resolve,100));
      live=await status();
    }
    const first=live.items[0]!;
    assert.ok(first.run_id,JSON.stringify(first));
    assert.equal(first.session_id,isolated);
    await db.query(`UPDATE harniqo.hermes_execution_bindings b SET ready_until=NULL
      FROM harniqo.run_targets t WHERE t.session_id=$1 AND b.workspace_id=t.workspace_id`,[textOnly]);
    if(env.desktopPauseExperiment) {
      await env.desktopPauseExperiment(project,draft.experiment_id,first.run_id);
      const paused=await status();
      assert.equal(paused.state,'paused');
      assert.equal(paused.revision,2);
      assert.equal((await usage()).admitted,1);
    } else assert.equal((await read<ExperimentProgress>(command('pause',1))).state,'paused');
    assert.equal((await start()).state,'paused');
    assert.equal((await command('resume',1)).status,409);
    assert.equal((await read<ExperimentProgress>(command('resume',2))).state,'running');
    live=await status();
    assert.equal(live.items[0]?.run_id,first.run_id);
    const ledger=await usage();
    assert.equal(ledger.items[0]?.run_id,first.run_id);
    assert.equal(ledger.admitted,1);
    assert.equal(ledger.billing.unpriced,1);
    assert.equal(ledger.billing.amount,null);
    assert.equal(ledger.usage.environment_ms,null);
    assert.doesNotMatch(JSON.stringify(ledger),/orders\.txt|East=|secret_ref|base64/);
    const last=await usage(150);
    assert.equal(last.items[0]?.ordinal,151);
    assert.equal(last.items.at(-1)?.ordinal,180);
    assert.deepEqual(last.billing,ledger.billing);
    assert.equal(live.items.filter(i=>i.run_id).length,1);
    assert.equal(live.items[1]?.issue,'EXPERIMENT_CONCURRENCY');
    const capacity=async()=> (await db.query('SELECT free::int,trial_free::int FROM harniqo.provider_capacity WHERE id=$1',[pool])).rows[0];
    assert.deepEqual(await capacity(),{free:1,trial_free:0});
    const refs=m.candidates.flatMap(c=>c.pin?[c.pin.endpoint_ref]:[]);
    const secondURL=path+'/'+second.draft.experiment_id+'/execution';
    const submitSecond=(action:string,revision:number)=>read<ExperimentProgress>(http(secondURL,bearer,
      {action,revision,sha256:second.sha256},randomUUID()));
    const otherState=()=>read<ExperimentProgress>(http(secondURL,bearer));
    const limits=(await db.query(`SELECT o.concurrent_limit AS org,p.concurrent_limit AS project
      FROM harniqo.workbench_organization_budgets o JOIN harniqo.workbench_project_budgets p USING(organization_id)
      WHERE p.project_id=$1`,[project])).rows[0];
    const orgLimit=(limit:number)=>db.query('UPDATE harniqo.workbench_organization_budgets SET concurrent_limit=$2 WHERE organization_id=$1',[org,limit]);
    const projectLimit=(limit:number)=>db.query('UPDATE harniqo.workbench_project_budgets SET concurrent_limit=$2 WHERE project_id=$1',[project,limit]);
    try {
      await orgLimit(1);
      await projectLimit(1);
      assert.equal((await submitSecond('start',0)).items[0]?.issue,'ORGANIZATION_CONCURRENCY');
      await orgLimit(3);
      assert.equal((await otherState()).items[0]?.issue,'PROJECT_CONCURRENCY');
      await projectLimit(3);
      const waiting=await otherState();
      assert.equal(waiting.items.filter(i=>i.issue==='PROVIDER_INTERACTIVE_RESERVE').length,40);
      assert.equal((await db.query('SELECT * FROM harniqo.next_trial() WHERE claim IS NOT NULL')).rowCount,0);
      await configurePool(db,pool,refs,1,1,0);
      assert.equal((await otherState()).items.filter(i=>i.issue==='PROVIDER_CONCURRENCY').length,40);
      const cancelled=await submitSecond('cancel',1);
      assert.equal(cancelled.state,'cancelled');
      assert.ok(cancelled.items.every(i=>i.run_id===null));
      const unobserved=await faultReport();
      assert.equal(unobserved.summary.final.planned,60);
      assert.ok(unobserved.reliability?.every(s=>s.observation==='not_observed'));
      console.log(JSON.stringify({scope:'isolated reliability report',markers:samples.length,queuedCancellationsCountedAsRunStops:0}));
    } finally {
      await orgLimit(limits.org);
      await projectLimit(limits.project);
    }
    // A restart cannot claim a second writer while the first Run is unresolved.
    assert.equal((await db.query('SELECT * FROM harniqo.next_trial() WHERE claim IS NOT NULL')).rowCount,0);
    assert.equal((await start()).items[0]!.run_id,first.run_id);
    assert.equal(live.items.filter(i=>i.state==='incompatible').length,60);
    assert.doesNotMatch(JSON.stringify(live),/orders\.txt|East=|base64|secret_ref/);
    const admitted=await db.query(`SELECT r.prompt,u.filename FROM harniqo.runs r
      JOIN harniqo.input_snapshot_files f ON f.snapshot_id=r.input_snapshot_id
      JOIN harniqo.workbench_uploads u ON u.id=f.file_id
      JOIN harniqo.workbench_budget_reservations b ON b.run_id=r.id WHERE r.id=$1`,[first.run_id]);
    assert.equal(admitted.rowCount,1);
    assert.equal(admitted.rows[0].filename,'orders.txt');
    assert.doesNotMatch(admitted.rows[0].prompt,/East=55/);
    const exchange=async()=> (await db.query('SELECT * FROM harniqo.harbor_exchanges WHERE run_id=$1',[first.run_id])).rows[0];
    for(let i=0;i<100 && !(await exchange())?.issued_at;i++) await new Promise(resolve=>setTimeout(resolve,100));
    const issued=await exchange();
    assert.ok(issued?.issued_at);
    const job={organizationId:org,projectId:project,principalId:env.principalId,runId:first.run_id,
      commandId:(await db.query("SELECT id FROM harniqo.commands WHERE resource_id=$1 AND operation='submit_run'",[first.run_id])).rows[0].id};
    const native=async<T>(run:(worker:Kysely<unknown>)=>Promise<T>)=>{
      const pool=new Pool({connectionString:await databaseConnectionString(env.workerDatabase)});
      const worker=new Kysely<unknown>({dialect:new PostgresDialect({pool})});
      try { return await run(worker); } finally { await worker.destroy(); }
    };
    assert.equal(await native(worker=>assignHermesJob(worker,job)),'assigned');
    assert.equal((await status()).items[0]?.attempt_id,issued.attempt_id);
    // Lose the original observer. An issued Run cannot be reclaimed until terminal.
    await db.query("UPDATE harniqo.harbor_exchanges SET due=now()-interval '1 second' WHERE run_id=$1",[first.run_id]);
    assert.equal((await db.query('SELECT harniqo.next_harbor($1,$2) AS job',[org,env.epoch])).rows[0].job,null);
    const cancelKey=randomUUID();
    const stop=()=>read<ExperimentProgress>(command('cancel',3,cancelKey));
    const stopping=await stop();
    assert.equal(stopping.state,'cancelling');
    assert.deepEqual(await capacity(),{free:0,trial_free:0});
    assert.equal(stopping.items.filter(i=>i.state==='cancelled').length,119);
    assert.equal(stopping.items[0]?.state,'stopping');
    assert.equal(await native(worker=>cancelUnstartedAssignment(worker,job)),true);
    for(let i=0;i<100 && !(await exchange()).receipt;i++) await new Promise(resolve=>setTimeout(resolve,100));
    const stored=await exchange();
    assert.equal(stored.disposition,'confirmed');
    assert.equal(stored.receipt.state,'cancelled');
    assert.equal((await db.query('SELECT FROM harniqo.verification_attempts WHERE run_id=$1',[first.run_id])).rowCount,0);
    assert.equal(stored.receipt.attempt_id,issued.attempt_id);
    assert.equal(stored.receipt.schema_version,'ATIF-v1.8');
    assert.equal(stored.issued_at.getTime(),issued.issued_at.getTime());
    assert.equal((await db.query('SELECT * FROM harniqo.hermes_attempts WHERE run_id=$1',[first.run_id])).rowCount,1);
    console.log(JSON.stringify({scope:'Harbor terminal recovery',nativeAttempts:1,reissued:0,receipt:stored.disposition}));
    assert.deepEqual(await capacity(),{free:1,trial_free:1});
    console.log(JSON.stringify({scope:'controlled trial capacity',organizations:2,projects:3,plans:4,fairTurns:8,
      sharedEndpoints:refs.length,heldUntilFinalized:true}));
    const done=await stop();
    assert.equal(done.state,'cancelled');
    assert.equal(done.items.length,180);
    assert.equal(done.items.filter(i=>i.state==='cancelled').length,120);
    const cancelled=await report();
    assert.equal(cancelled.summary.final.delivered,0);
    assert.equal(cancelled.summary.final.planned,180);
    assert.deepEqual(cancelled.summary.final,cancelled.summary.first);
    assert.equal(cancelled.summary.candidates.length,3);
    assert.equal(cancelled.items.filter(r=>r.final==='cancelled').length,120);
    assert.equal(cancelled.items.filter(r=>r.final==='incompatible').length,60);
    assert.equal(new Set(cancelled.items.map(r=>r.trial_id)).size,180);
    assert.ok(cancelled.items.filter(r=>r.final==='cancelled').every(r=>r.wait_ms!==null));
    assert.equal(cancelled.items[0]?.first_attempt_id,issued.attempt_id);
    assert.equal(cancelled.usage.admitted,1);
    await env.desktopExperiment?.(project,draft.experiment_id,job.runId,issued.attempt_id,stored.receipt);
    assert.doesNotMatch(JSON.stringify(cancelled),/orders\.txt|East=|object_key|expected|secret_ref/);
    assert.equal((await command('start',4)).status,409);
    console.log(JSON.stringify({scope:'controlled experiment execution',reportDenominator:cancelled.summary.final.planned,planned:done.items.length,
      cancelled:120,incompatible:60,admitted:1,modelCalls:0}));
    return async(reader:string)=>{
      assert.deepEqual(await status(other),{...done,can_control:false,can_review:false});
      assert.equal((await http(url+'/usage',other)).status,404);
      assert.equal((await http(url+'/report',other)).status,404);
      // A legacy membership alone does not enable shared reports. Opt into
      // the same team view as project tasks, with no submission grant.
      await db.query(`INSERT INTO harniqo.teams(organization_id,name,issuer)
        SELECT organization_id,'reports',issuer FROM harniqo.external_identities
        WHERE organization_id=$1 AND principal_id=$2 AND subject='other-principal'`,[org,reader]);
      await db.query("INSERT INTO harniqo.team_projects VALUES($1,$2,'reports')",[org,project]);
      await db.query("INSERT INTO harniqo.team_members VALUES($1,$2,'member'),($1,$3,'member')",[org,reader,env.principalId]);
      try {
        const shared=await read<ExperimentReport>(http(url+'/report',other));
        assert.deepEqual(shared.summary,cancelled.summary);
        assert.deepEqual(shared.items,cancelled.items);
        assert.deepEqual(shared.progress,{...done,can_control:false,can_review:false});
        assert.deepEqual(shared.usage.items,cancelled.usage.items);
        assert.doesNotMatch(JSON.stringify(shared),/orders\.txt|East=|object_key|expected|secret_ref/);
        const tail=await read<ExperimentUsage>(http(url+'/usage?after=150',other));
        assert.deepEqual(tail.items,(await usage(150)).items);
        await env.desktopExperiment?.(project,draft.experiment_id,job.runId,issued.attempt_id,stored.receipt,true);
        assert.equal((await http(url.replace(project,randomUUID())+'/report',other)).status,403);
        assert.equal((await http(url.replace(project,randomUUID())+'/usage',other)).status,403);
        assert.equal((await command('cancel',3,cancelKey,other)).status,403);
        assert.equal((await preview(repeat,other)).status,403);
        console.log(JSON.stringify({scope:'shared experiment report',trials:shared.items.length,desktop:!!env.desktopExperiment}));
      } finally {
        await db.query('DELETE FROM harniqo.team_members WHERE organization_id=$1 AND principal_id IN ($2,$3)',[org,reader,env.principalId]);
        await db.query('DELETE FROM harniqo.team_projects WHERE organization_id=$1 AND project_id=$2',[org,project]);
        await db.query('DELETE FROM harniqo.teams WHERE organization_id=$1',[org]);
      }
      assert.equal((await http(url+'/report',other)).status,404);
      assert.equal((await http(url+'/usage?after=150',other)).status,404);
      assert.equal((await command('cancel',3,cancelKey,other)).status,403);
      assert.deepEqual(await read<Experiment>(http(url,other)),a);
      assert.equal((await preview({},other)).status,403);
      assert.equal((await save(m,key,other)).status,403);
    };
  } finally {
    await adjust(-200);
    await db.query('UPDATE harniqo.run_targets SET enabled=false WHERE session_id=$1',[third]);
  }
}
