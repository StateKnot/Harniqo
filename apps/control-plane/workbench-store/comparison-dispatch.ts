import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sql,type Kysely,type Transaction } from 'kysely';
import type { ComparisonCommand,ComparisonPlan,ComparisonProgress } from '@harniqo/client/runtime';
import { admitExecution } from './execution-manifest.ts';
import { checkMembership,inScope,requestRunStop,stopProjectExecution,RunStoreError,
  type ProjectPrincipal,type ReserveAndEnqueue } from './index.ts';

type Db=Kysely<unknown>;
type Tx=Transaction<unknown>;
type Job={organization_id:string;project_id:string;principal_id:string;comparison_id:string;root_id:string};
const terminal=new Set(['succeeded','failed','cancelled']);

// Read both views in one statement. The budget policy is frozen, but the
// available balance changes on every admission and settlement. Never put
// those counters in the snapshot or subtract active holds a second time.
export async function comparisonBudget(tx:Tx,project:string,count:number,concurrency:number) {
  const result=await sql<{policy:ComparisonPlan['budget']|null;project_remaining:number;organization_remaining:number;
    concurrent_limit:number;over_spend:boolean|null}>`WITH balances AS MATERIALIZED (
      SELECT harniqo.experiment_budget(${project},${count}) AS live
    ) SELECT harniqo.comparison_budget(${project},${count}) AS policy,
      (live->>'project_remaining')::int AS project_remaining,
      (live->>'organization_remaining')::int AS organization_remaining,
      (live->>'concurrent_limit')::int AS concurrent_limit,
      (live#>>'{spend,planned_hold}')::numeric > (live#>>'{spend,remaining}')::numeric AS over_spend
    FROM balances WHERE live IS NOT NULL`.execute(tx);
  const row=result.rows[0];
  if (!row?.policy) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
  const blockers=new Set<string>();
  if (count>row.project_remaining) blockers.add('project_quota');
  if (count>row.organization_remaining) blockers.add('organization_quota');
  if (concurrency>row.policy.concurrent_limit) blockers.add('project_concurrency');
  else if (concurrency>row.concurrent_limit) blockers.add('organization_concurrency');
  if (row.over_spend) blockers.add('spend');
  return {budget:row.policy,blockers};
}

export function comparisonExecution(db:Db,scope:ProjectPrincipal,id:string,epoch:string,
  command?:{body:ComparisonCommand;key:string}) {
  return inScope(db,scope,async tx=>{
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    await checkMembership(tx,scope,!!command);
    if(command?.body.action==='cancel' && command.body.administrator_reason!==undefined) {
      await stopProjectExecution(tx,pid,id,command.key,command.body.administrator_reason,
        {kind:'comparison',root:command.body.root_id,snapshot:command.body.snapshot_sha256});
    } else if(command) {
      const {body,key}=command;
      const row=(await sql<{principal_id:string;plan:ComparisonPlan}>`SELECT principal_id,plan FROM harniqo.comparisons
        WHERE organization_id=${org} AND project_id=${pid} AND id=${id}`.execute(tx)).rows[0];
      if(!row) throw new RunStoreError('NOT_FOUND');
      if(row.principal_id!==actor) throw new RunStoreError('FORBIDDEN');
      const plan=row.plan;
      if(body.snapshot_sha256!==plan.snapshot_sha256) throw new RunStoreError('REVISION_CONFLICT');
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}::uuid::text,80))`.execute(tx);
      const inserted=await sql`INSERT INTO harniqo.comparison_commands VALUES
        (${org},${pid},${actor},${key},${id},${JSON.stringify(body)}::jsonb)
        ON CONFLICT DO NOTHING RETURNING comparison_id`.execute(tx);
      if(!inserted.rows.length) {
        const prior=await sql`SELECT FROM harniqo.comparison_commands WHERE project_id=${pid} AND request_key=${key}
          AND comparison_id=${id} AND body=${JSON.stringify(body)}::jsonb`.execute(tx);
        if(!prior.rows.length) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      } else if(body.action==='start') {
        const started=await sql`SELECT FROM harniqo.comparison_jobs WHERE comparison_id=${id} LIMIT 1`.execute(tx);
        if(!started.rows.length) {
          if(plan.platform_epoch!==epoch) throw new RunStoreError('REVISION_CONFLICT');
          const current=await comparisonBudget(tx,pid,plan.candidates.length,plan.draft.concurrency);
          if(!isDeepStrictEqual(current.budget,plan.budget)) throw new RunStoreError('REVISION_CONFLICT');
          if(current.blockers.size) throw new RunStoreError('BUDGET_EXCEEDED');
          const snapshot=plan.draft.input_snapshot_id??randomUUID();
          if(!plan.draft.input_snapshot_id) await sql`INSERT INTO harniqo.input_snapshots(organization_id,project_id,principal_id,id)
            VALUES(${org},${pid},${actor},${snapshot})`.execute(tx);
          await sql`INSERT INTO harniqo.comparison_jobs(comparison_id,root_id,ordinal,organization_id,project_id,principal_id,snapshot_id)
            SELECT ${id},s.root,s.n,${org},${pid},${actor},${snapshot}
            FROM unnest(${plan.draft.session_ids}::uuid[]) WITH ORDINALITY s(root,n)`.execute(tx);
        }
      } else {
        const job=(await sql<{issue:string|null;run_id:string|null}>`SELECT issue,run_id FROM harniqo.comparison_jobs
          WHERE comparison_id=${id} AND root_id=${body.root_id} FOR UPDATE`.execute(tx)).rows[0];
        if(!job) throw new RunStoreError('NOT_FOUND');
        if(job.run_id) {
          const run=(await sql<{state:string;revision:string}>`SELECT state,revision FROM harniqo.runs
            WHERE id=${job.run_id} FOR UPDATE`.execute(tx)).rows[0];
          if(!run) throw new RunStoreError('NOT_FOUND');
          if(!terminal.has(run.state) && run.state!=='stopping') {
            await requestRunStop(tx,scope,job.run_id,'comparison-stop:'+randomUUID(),
              {reason:'user_requested',expected_run_revision:Number(run.revision)});
          }
        } else if(!job.issue) {
          await sql`UPDATE harniqo.comparison_jobs SET issue='CANCELLED'
            WHERE comparison_id=${id} AND root_id=${body.root_id}`.execute(tx);
        }
      }
    }
    const row=(await sql<{progress:ComparisonProgress|null;maintainer:boolean}>`SELECT
      harniqo.comparison_execution(${pid},${id}) AS progress,harniqo.project_stop_grant(${pid}) AS maintainer`.execute(tx)).rows[0];
    if(!row?.progress) throw new RunStoreError('NOT_FOUND');
    if(!row.progress.can_control && row.maintainer) row.progress.can_delegate_stop=true;
    return row.progress;
  });
}

async function admit(tx:Tx,scope:ProjectPrincipal,job:Job,epoch:string,enqueue:ReserveAndEnqueue) {
  const {comparison_id:id,root_id:root,project_id:pid}=job;
  const where=sql`j.comparison_id=${id} AND j.root_id=${root}`;
  await checkMembership(tx,scope,true);
  const row=(await sql<{plan:ComparisonPlan;session_id:string|null;snapshot_id:string;expired:boolean;full:boolean;
    budget:ComparisonPlan['budget']}>`SELECT c.plan,j.session_id,j.snapshot_id,
    j.preparing_since < now()-interval '30 minutes' AS expired,
    (SELECT count(*) FROM harniqo.comparison_jobs o LEFT JOIN harniqo.runs r ON r.id=o.run_id
      WHERE o.comparison_id=c.id AND o.session_id IS NOT NULL AND o.issue IS NULL AND r.ended_at IS NULL
    ) >= (c.plan#>>'{draft,concurrency}')::int AS full,
    harniqo.comparison_budget(c.project_id,jsonb_array_length(c.plan->'candidates')) AS budget
    FROM harniqo.comparison_jobs j JOIN harniqo.comparisons c ON c.id=j.comparison_id
    WHERE ${where} AND j.issue IS NULL AND j.run_id IS NULL`.execute(tx)).rows[0];
  if(!row || (!row.session_id && row.full)) return;
  const {plan}=row;
  const candidate=plan.candidates.find(c=>c.session_id===root);
  if(!candidate || plan.platform_epoch!==epoch || !isDeepStrictEqual(plan.budget,row.budget))
    throw new RunStoreError('REVISION_CONFLICT');
  if(row.session_id) {
    const observed=(await sql<{source:unknown}>`SELECT harniqo.comparison_source(${pid},${root},${epoch})->'candidate' AS source`.execute(tx)).rows[0];
    if(!isDeepStrictEqual(candidate,observed?.source)) throw new RunStoreError('REVISION_CONFLICT');
  }
  const claimed=(await sql<{value:{session_id:string}|{error:string}}>`SELECT harniqo.claim_comparison_workspace(
    ${pid},${id},${root},${epoch}) AS value`.execute(tx)).rows[0]!.value;
  if('error' in claimed) {
    await sql`UPDATE harniqo.comparison_jobs j SET issue=${claimed.error} WHERE ${where}`.execute(tx);
    return;
  }
  const sid=claimed.session_id;
  const prep=(await sql<{state:string|null}>`SELECT harniqo.branch_preparation(${sid},${epoch})->>'state' AS state`.execute(tx)).rows[0]!.state;
  if(prep && prep!=='ready') {
    if(row.expired || !['queued','preparing','awaiting_binding'].includes(prep))
      throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
    await sql`UPDATE harniqo.comparison_jobs j SET session_id=${sid},preparing_since=coalesce(preparing_since,now()),
      ready_at=now()+interval '2 seconds' WHERE ${where}`.execute(tx);
    return;
  }
  await sql`SELECT set_config('app.comparison_id',${id},true)`.execute(tx);
  if(plan.draft.input_snapshot_id && plan.draft.input_snapshot_id!==row.snapshot_id)
    throw new RunStoreError('REVISION_CONFLICT');
  const result=await admitExecution(tx,scope,sid,'compare:'+id+':'+root,{
    candidate,platform_epoch:plan.platform_epoch,initial_memory:plan.initial_memory,
    input_snapshot_id:row.snapshot_id,prompt:plan.draft.prompt,input_sha256:plan.input_sha256,files:plan.files,
    budget_policy_id:plan.budget.budget_policy_id,require_approval:plan.draft.require_approval,
  },enqueue,epoch);
  const receipt=await sql`SELECT 1 WHERE harniqo.comparison_receipt(${id},${root},${result.run_id})`.execute(tx);
  if(!receipt.rows.length) throw new RunStoreError('REVISION_CONFLICT');
  await sql`UPDATE harniqo.comparison_jobs j SET session_id=${sid},run_id=${result.run_id} WHERE ${where}`.execute(tx);
}

export async function dispatchComparison(db:Db,epoch:string,enqueue:ReserveAndEnqueue) {
  return db.transaction().execute(async tx=>{
    const job=(await sql<Job>`SELECT * FROM harniqo.next_comparison_candidate()`.execute(tx)).rows[0];
    if(!job) return false;
    const scope={organizationId:job.organization_id,principalId:job.principal_id,projectId:job.project_id};
    await sql`SELECT set_config('app.organization_id',${scope.organizationId},true),
      set_config('app.principal_id',${scope.principalId},true)`.execute(tx);
    await sql`SAVEPOINT candidate_admission`.execute(tx);
    try {
      await admit(tx,scope,job,epoch,enqueue);
    } catch(error) {
      await sql`ROLLBACK TO SAVEPOINT candidate_admission`.execute(tx);
      const code=error instanceof Error && 'code' in error ? String(error.code) : '';
      if(['40P01','40001'].includes(code)) throw error;
      const retry=code==='QUOTA_EXCEEDED' || code==='UPSTREAM_UNAVAILABLE';
      const issue=error instanceof RunStoreError || code==='BUDGET_EXCEEDED' || code==='FORBIDDEN'
        ? code : 'ADMISSION_FAILED';
      if(issue==='ADMISSION_FAILED' && !retry) console.error('Comparison admission failed',job.comparison_id,job.root_id,/^[A-Z0-9]{5}$/.test(code)?code:'unknown');
      await sql`UPDATE harniqo.comparison_jobs SET ready_at=now()+interval '3 seconds',
        issue=CASE WHEN ${retry} AND (${code}='QUOTA_EXCEEDED' OR queued_at>now()-interval '30 minutes') THEN NULL ELSE ${issue} END
        WHERE comparison_id=${job.comparison_id} AND root_id=${job.root_id}`.execute(tx);
    }
    return true;
  });
}
