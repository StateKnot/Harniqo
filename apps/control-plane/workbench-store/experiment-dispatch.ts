import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sql,type Kysely,type Transaction } from 'kysely';
import type { DatasetImport,ExperimentCommand,ExperimentManifest,ExperimentProgress,ExperimentUsage } from '@harniqo/client/runtime';
import { prepareUpload,transferUpload,completeUpload,createInputSnapshot } from '../workbench-assets/store.ts';
import type { ObjectStore } from '../workbench-assets/object-store.ts';
import { admitExecution,executionRequirements,manifestHash,snapshotFiles } from './execution-manifest.ts';
import { checkMembership,inScope,requestRunStop,stopProjectExecution,RunStoreError,type ProjectPrincipal,type ReserveAndEnqueue } from './index.ts';

type Db=Kysely<unknown>;
type Tx=Transaction<unknown>;
type Job={organization_id:string;project_id:string;principal_id:string;experiment_id:string;ordinal:number;
  session_id:string|null;snapshot_id:string|null;claim:string};
type Input=Pick<DatasetImport['tasks'][number],'prompt'|'files'>;

const lock=(tx:Tx,id:string)=>sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}::uuid::text,86))`.execute(tx);
async function progress(tx:Tx,pid:string,id:string) {
  const row=(await sql<{value:ExperimentProgress|null;maintainer:boolean;summary:{can_review:boolean;counts:Record<string,number>}}>`
    SELECT harniqo.experiment_execution(${pid},${id}) AS value,harniqo.project_stop_grant(${pid}) AS maintainer,harniqo.trial_review_summary(${pid},${id}) AS summary`.execute(tx)).rows[0];
  if(!row?.value || !row.summary) throw new RunStoreError('NOT_FOUND');
  if(!row.value.can_control && row.maintainer) row.value.can_delegate_stop=true;
  row.value.can_review=row.summary.can_review;
  for(const item of row.value.items) {
    const count=row.summary.counts[item.ordinal];
    if(count) item.review_count=count;
  }
  return row.value;
}

export function experimentUsage(db:Db,scope:ProjectPrincipal,id:string,after:number) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const result=(await sql<{value:ExperimentUsage|null}>`SELECT harniqo.experiment_usage(
      ${scope.projectId},${id},${after}) AS value`.execute(tx)).rows[0]?.value;
    if(!result) throw new RunStoreError('NOT_FOUND');
    return result;
  });
}

export function experimentExecution(db:Db,scope:ProjectPrincipal,id:string,epoch:string,
  command?:{key:string;body:ExperimentCommand}) {
  return inScope(db,scope,async tx=>{
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    await checkMembership(tx,scope,!!command);
    if(!command) return progress(tx,pid,id);
    const {key,body}=command;
    if(body.administrator_reason!==undefined) {
      if(body.action!=='cancel') throw new RunStoreError('VALIDATION_FAILED');
      await stopProjectExecution(tx,pid,id,key,body.administrator_reason,
        {kind:'experiment',revision:body.revision,snapshot:body.sha256});
      return progress(tx,pid,id);
    }
    await lock(tx,id);
    const current=await progress(tx,pid,id);
    if(!current.can_control) throw new RunStoreError('FORBIDDEN');
    const prior=(await sql<{experiment_id:string;body:ExperimentCommand}>`SELECT experiment_id,body FROM harniqo.experiment_commands
      WHERE project_id=${pid} AND request_key=${key}`.execute(tx)).rows[0];
    if(prior) {
      if(prior.experiment_id!==id || !isDeepStrictEqual(prior.body,body)) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      return current;
    }
    const allowed={start:['planned'],pause:['running'],resume:['paused'],cancel:['running','paused']};
    if(body.sha256!==current.sha256 || body.revision!==current.revision || !allowed[body.action].includes(current.state))
      throw new RunStoreError('REVISION_CONFLICT');
    const inserted=await sql`INSERT INTO harniqo.experiment_commands VALUES
      (${org},${pid},${actor},${id},${key},${JSON.stringify(body)}::jsonb,${body.revision+1})
      ON CONFLICT DO NOTHING RETURNING revision`.execute(tx);
    if(!inserted.rows.length) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
    if(body.action==='start') {
      const jobs=await sql`INSERT INTO harniqo.trial_jobs(organization_id,project_id,principal_id,experiment_id,ordinal)
        SELECT t.organization_id,t.project_id,${actor},t.experiment_id,t.ordinal FROM harniqo.trials t
        JOIN harniqo.experiment_manifests e ON e.id=t.experiment_id
        WHERE t.experiment_id=${id} AND cardinality(t.issues)=0 AND e.manifest->>'platform_epoch'=${epoch}
        AND jsonb_array_length(e.manifest->'blockers')=0 RETURNING ordinal`.execute(tx);
      if(!jobs.rows.length) throw new RunStoreError('REVISION_CONFLICT');
    } else if(body.action==='cancel') {
      await sql`UPDATE harniqo.trial_jobs SET issue='CANCELLED',waiting=NULL,claim=NULL
        WHERE experiment_id=${id} AND run_id IS NULL AND issue IS NULL`.execute(tx);
      const runs=await sql<{id:string;revision:string}>`SELECT r.id,r.revision FROM harniqo.trial_jobs j
        JOIN harniqo.runs r ON r.id=j.run_id WHERE j.experiment_id=${id} AND r.ended_at IS NULL AND r.state<>'stopping'
        ORDER BY r.id FOR UPDATE OF r`.execute(tx);
      for(const r of runs.rows) await requestRunStop(tx,scope,r.id,'experiment-stop:'+randomUUID(),
        {reason:'user_requested',expected_run_revision:Number(r.revision)});
    }
    return progress(tx,pid,id);
  });
}

// No database transaction spans an object-store request. An expired claim
// may only repeat preparation of the same immutable task, never start a Run.
async function stage(db:Db,assets:ObjectStore|undefined,scope:ProjectPrincipal,job:Job,input:Input,task:number) {
  if(job.snapshot_id) return job.snapshot_id;
  const key='trial:'+job.experiment_id+':task:'+task;
  const ids:string[]=[];
  const signal=AbortSignal.timeout(60000);
  for(const [index,{base64,...file}] of input.files.entries()) {
    if(!assets) throw new RunStoreError('CAPABILITY_UNSUPPORTED');
    const {upload_id:id}=await prepareUpload(db,scope,key+':'+index,{...file,media_type:'application/octet-stream'});
    async function* bytes() { yield Buffer.from(base64,'base64'); }
    await transferUpload(db,assets,scope,id,bytes(),file.size_bytes,signal);
    await completeUpload(db,assets,scope,id,file,signal);
    ids.push(id);
  }
  return (await createInputSnapshot(db,scope,key,ids)).id;
}

const exact=(j:Job)=>sql`experiment_id=${j.experiment_id} AND ordinal=${j.ordinal} AND claim=${j.claim}
  AND issue IS NULL AND run_id IS NULL`;

async function admit(tx:Tx,scope:ProjectPrincipal,j:Job,epoch:string,enqueue:ReserveAndEnqueue,
  snapshot:string,input:Input,plan:ExperimentManifest) {
  const {experiment_id:id,ordinal:n,project_id:pid}=j;
  await lock(tx,id);
  const job=(await sql<{action:string;expired:boolean}>`SELECT
    (SELECT body->>'action' FROM harniqo.experiment_commands WHERE experiment_id=${id} ORDER BY revision DESC LIMIT 1) AS action,
    preparing_since < now()-interval '30 minutes' AS expired FROM harniqo.trial_jobs WHERE ${exact(j)} FOR UPDATE`.execute(tx)).rows[0];
  if(!job) return;
  await checkMembership(tx,scope,true);
  await sql`UPDATE harniqo.trial_jobs SET snapshot_id=${snapshot} WHERE ${exact(j)}`.execute(tx);
  if(!['start','resume'].includes(job.action)) {
    await sql`UPDATE harniqo.trial_jobs SET claim=NULL,ready_at=now() WHERE ${exact(j)}`.execute(tx);
    return;
  }
  const trial=plan.trials[n-1]!;
  const task=plan.tasks[trial.task-1]!;
  const candidate=plan.candidates[trial.candidate-1]?.pin;
  if(!candidate || trial.ordinal!==n || trial.issues.length || plan.platform_epoch!==epoch) throw new RunStoreError('REVISION_CONFLICT');
  const source=(await sql<{pin:unknown}>`SELECT harniqo.comparison_source(${pid},${candidate.session_id},${epoch})->'candidate' AS pin`.execute(tx)).rows[0];
  if(!isDeepStrictEqual(candidate,source?.pin)) throw new RunStoreError('REVISION_CONFLICT');
  const files=await snapshotFiles(tx,scope,snapshot);
  if(manifestHash([input.prompt,files.map(({id:_,...f})=>f)])!==task.input_sha256) throw new RunStoreError('REVISION_CONFLICT');
  const claimed=(await sql<{value:{session_id:string}|{error:string}}>`SELECT harniqo.claim_trial_workspace(
    ${id},${n},${j.claim},${epoch}) AS value`.execute(tx)).rows[0]!.value;
  if('error' in claimed) {
    const wait=claimed.error==='ISOLATED_WORKSPACE_UNAVAILABLE' && !job.expired;
    await sql`UPDATE harniqo.trial_jobs SET issue=${wait?null:claimed.error},waiting=${wait?claimed.error:null},
      claim=NULL,ready_at=now()+interval '5 seconds' WHERE ${exact(j)}`.execute(tx);
    return;
  }
  const sid=claimed.session_id;
  await sql`UPDATE harniqo.trial_jobs SET session_id=${sid},waiting=NULL WHERE ${exact(j)}`.execute(tx);
  const prep=(await sql<{state:string|null}>`SELECT harniqo.branch_preparation(${sid},${epoch})->>'state' AS state`.execute(tx)).rows[0]!.state;
  if(prep && prep!=='ready') {
    if(job.expired || !['queued','preparing','awaiting_binding'].includes(prep)) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
    await sql`UPDATE harniqo.trial_jobs SET claim=NULL,ready_at=now()+interval '2 seconds' WHERE ${exact(j)}`.execute(tx);
    return;
  }
  await sql`SELECT set_config('app.trial_claim',${j.claim},true)`.execute(tx);
  const run=await admitExecution(tx,scope,sid,'trial:'+id+':'+n,{
    candidate,verifier:task.verifier,platform_epoch:plan.platform_epoch,initial_memory:plan.initial_memory,input_snapshot_id:snapshot,
    prompt:input.prompt,input_sha256:manifestHash([input.prompt,files]),files,
    budget_policy_id:plan.budget.budget_policy_id,require_approval:task.require_approval||plan.draft.require_approval,
  },enqueue,epoch);
  const receipt=await sql`UPDATE harniqo.trial_jobs SET run_id=${run.run_id},claim=NULL WHERE ${exact(j)} RETURNING ordinal`.execute(tx);
  if(!receipt.rows.length || !(await sql`SELECT 1 WHERE harniqo.trial_receipt(${id},${n},${run.run_id})`.execute(tx)).rows.length)
    throw new RunStoreError('REVISION_CONFLICT');
}

export async function dispatchTrial(db:Db,epoch:string,enqueue:ReserveAndEnqueue,assets?:ObjectStore) {
  const j=(await sql<Job>`SELECT * FROM harniqo.next_trial() WHERE claim IS NOT NULL`.execute(db)).rows[0];
  if(!j) return false;
  const scope={organizationId:j.organization_id,projectId:j.project_id,principalId:j.principal_id};
  try {
    const row=await inScope(db,scope,async tx=>{
      await checkMembership(tx,scope,true);
      return (await sql<{manifest:ExperimentManifest;input:Input|null}>`SELECT manifest,
        harniqo.trial_input(id,${j.ordinal},${j.claim}) AS input FROM harniqo.experiment_manifests
        WHERE id=${j.experiment_id} AND project_id=${j.project_id} AND author_id=${j.principal_id}`.execute(tx)).rows[0];
    });
    if(!row?.input) throw new RunStoreError('NOT_FOUND');
    const {input,manifest}=row;
    // Older plans may predate output capability checks. Reject them before
    // staging files or reserving a managed workspace.
    const trial=manifest.trials[j.ordinal-1]!;
    const task=manifest.tasks[trial.task-1]!;
    const target=manifest.candidates[trial.candidate-1]!;
    if(!target.pin) throw new RunStoreError('REVISION_CONFLICT');
    const check=executionRequirements(target.pin,!!input.files.length,task.require_approval||manifest.draft.require_approval,task.verifier);
    if(check.issues.size || (check.requirements.has('files') && !target.accepts_files))
      throw new RunStoreError('CAPABILITY_UNSUPPORTED');
    const snapshot=await stage(db,assets,scope,j,input,trial.task);
    await inScope(db,scope,tx=>admit(tx,scope,j,epoch,enqueue,snapshot,input,manifest));
  } catch(error) {
    const code=error instanceof Error && 'code' in error?String(error.code):'';
    const reason=code==='HQ402'?'BUDGET_EXCEEDED':code==='HQ409'?'REVISION_CONFLICT':error instanceof RunStoreError || ['BUDGET_EXCEEDED','QUOTA_EXCEEDED','FORBIDDEN'].includes(code)?code:'ADMISSION_FAILED';
    const retry=['40P01','40001','QUOTA_EXCEEDED','UPSTREAM_UNAVAILABLE','ARTIFACT_NOT_READY'].includes(code);
    if(!retry && reason==='ADMISSION_FAILED') console.error('Trial admission failed',j.experiment_id,j.ordinal,/^[A-Z0-9]{5}$/.test(code)?code:'unknown');
    await inScope(db,scope,async tx=>{
      await lock(tx,j.experiment_id);
      await sql`UPDATE harniqo.trial_jobs SET ready_at=now()+interval '3 seconds',claim=NULL,
        issue=CASE WHEN ${retry} AND (${code}='QUOTA_EXCEEDED' OR preparing_since>now()-interval '30 minutes') THEN NULL ELSE ${reason} END,
        waiting=${retry?reason:null} WHERE ${exact(j)}`.execute(tx);
    });
  }
  return true;
}
