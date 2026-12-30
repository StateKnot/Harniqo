import { executionRequirements,manifestHash as hash,snapshotFiles } from './execution-manifest.ts';
import { isDeepStrictEqual } from 'node:util';
import { sql, type Kysely, type Transaction } from 'kysely';
import { checkOrigin } from './comparison-reuse.ts';
import { comparisonBudget, comparisonExecution } from './comparison-dispatch.ts';
import type { ComparisonOrigin,Comparison, ComparisonCandidate, ComparisonDraft, ComparisonPlan } from '@harniqo/client/runtime';
import type { WorkspaceAvailability, WorkspaceAvailabilityRequest } from '@harniqo/client/runtime';
import { contractValidator } from '@harniqo/contracts/validation';
import { checkMembership, inScope, RunStoreError, type Principal, type ProjectPrincipal } from './index.ts';

type Source={candidate:ComparisonCandidate;budget:string;files:boolean;missing:string[]};
const validPlan=contractValidator<ComparisonPlan>('ComparisonPlan');
const conditions: (keyof ComparisonCandidate)[]=['model','endpoint_ref','parameters_sha256','profile','environment_sha256',
  'network_sha256','limits','memory_policy','tool_policy','skills','mcp','approval_enabled','required_capabilities',
  'disabled_by_policy','integration_mode','capabilities','stop_guarantee'];

async function planFor(tx:Transaction<unknown>,scope:ProjectPrincipal,input:ComparisonDraft,epoch:string):Promise<ComparisonPlan> {
  if (!input.prompt.trim() || input.prompt.includes('\0') || input.concurrency>input.session_ids.length)
    throw new RunStoreError('VALIDATION_FAILED');
  const {organizationId:org,projectId:pid}=scope;
  // Fix key order independently of the client's JSON serializer.
  const draft:ComparisonDraft={mode:input.mode,prompt:input.prompt,session_ids:input.session_ids,
    input_snapshot_id:input.input_snapshot_id,concurrency:input.concurrency,require_approval:input.require_approval};
  const files=draft.input_snapshot_id ? await snapshotFiles(tx,scope,draft.input_snapshot_id) : [];
  if(draft.input_snapshot_id&&!files.length) throw new RunStoreError('NOT_FOUND');
  const count=draft.session_ids.length;
  const {budget,blockers}=await comparisonBudget(tx,pid,count,draft.concurrency);
  const sources=await sql<{source:Source|{error:RunStoreError['code']}|null}>`
    SELECT harniqo.comparison_source(${pid},s.id,${epoch}) AS source
    FROM unnest(${draft.session_ids}::uuid[]) WITH ORDINALITY s(id,n) ORDER BY s.n`.execute(tx);
  const candidates:ComparisonCandidate[]=[];
  for (const {source} of sources.rows) {
    if (!source) throw new RunStoreError('NOT_FOUND');
    if ('error' in source) throw new RunStoreError(source.error);
    const c=source.candidate;
    if (source.budget!==budget.budget_policy_id) blockers.add('budget');
    if (source.missing.length || c.stage==='incompatible') blockers.add('capability');
    if (c.memory_policy==='workspace' && !c.capabilities.includes('workspace_memory')) blockers.add('capability');
    const check=executionRequirements(c,!!files.length,draft.require_approval);
    if (check.requirements.has('files') && !source.files) blockers.add('files');
    for(const issue of check.issues) blockers.add(issue);
    candidates.push(c);
  }
  if (candidates.length!==count || new Set(candidates.map(c=>c.deployment_id)).size!==count)
    throw new RunStoreError('VALIDATION_FAILED');
  const first=candidates[0]!;
  const differences=conditions.filter(key=>candidates.some(c=>!isDeepStrictEqual(first[key],c[key])));
  if (draft.mode==='harness') {
    if (differences.length) blockers.add('conditions');
    if (candidates.some(c=>c.integration_mode==='delegated_composition')) blockers.add('delegation');
  }
  const value={draft,organization_id:org,project_id:pid,platform_epoch:epoch,initial_memory:'empty' as const,
    input_sha256:hash([draft.prompt,files]),files,candidates,differences,blockers:[...blockers],budget};
  const plan={...value,snapshot_sha256:hash(value)};
  if (!validPlan(plan)) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
  return plan;
}

const projection=sql`id,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`;
export function previewComparison(db:Kysely<unknown>,scope:ProjectPrincipal,draft:ComparisonDraft,epoch:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,true);
    return planFor(tx,scope,draft,epoch);
  });
}

export function previewWorkspaces(db:Kysely<unknown>,scope:ProjectPrincipal,request:WorkspaceAvailabilityRequest,epoch:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,true);
    if(request.platform_epoch!==epoch) throw new RunStoreError('REVISION_CONFLICT');
    if(new Set(request.candidates.map(c=>c.session_id)).size!==request.candidates.length)
      throw new RunStoreError('VALIDATION_FAILED');
    const {rows}=await sql<{item:WorkspaceAvailability['items'][number]|null}>`
      SELECT harniqo.workspace_availability(${scope.projectId},${epoch},pin) AS item
      FROM jsonb_array_elements(${JSON.stringify(request.candidates)}::jsonb) WITH ORDINALITY s(pin,n)
      ORDER BY s.n`.execute(tx);
    const items=rows.map(({item})=>{
      if(!item) throw new RunStoreError('NOT_FOUND');
      return item;
    });
    const result:WorkspaceAvailability={organization_id:scope.organizationId,project_id:scope.projectId,platform_epoch:epoch,items};
    if(request.dataset_id) {
      const {rows}=await sql<{grading:WorkspaceAvailability['grading']|null}>`
        SELECT harniqo.grading_availability(${scope.projectId},${epoch},${request.dataset_id}) AS grading`.execute(tx);
      if(!rows[0]?.grading) throw new RunStoreError('NOT_FOUND');
      result.grading=rows[0].grading;
    }
    return result;
  });
}

function comparisonRow(row:Comparison):Comparison {
  return row.origin ? row : {id:row.id,created_at:row.created_at,plan:row.plan};
}

export function createComparison(db:Kysely<unknown>,scope:ProjectPrincipal,key:string,
  request:{draft:ComparisonDraft;snapshot_sha256:string;origin?:ComparisonOrigin},epoch:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,true);
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    const old=async()=>{
      const {rows}=await sql<Comparison>`SELECT ${projection},plan,origin FROM harniqo.comparisons
        WHERE (organization_id,project_id,principal_id,request_key)=(${org},${pid},${actor},${key})`.execute(tx);
      const prior=rows[0];
      if (prior && (!isDeepStrictEqual(prior.origin??undefined,request.origin) || prior.plan.snapshot_sha256!==request.snapshot_sha256 || !isDeepStrictEqual(prior.plan.draft,request.draft)))
        throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      return prior && comparisonRow(prior);
    };
    const prior=await old();
    if(prior) return prior;
    const plan=await planFor(tx,scope,request.draft,epoch);
    if (plan.snapshot_sha256!==request.snapshot_sha256) throw new RunStoreError('REVISION_CONFLICT');
    if (plan.blockers.length) throw new RunStoreError('CAPABILITY_UNSUPPORTED');
    if(request.origin) await checkOrigin(tx,scope,request.origin,plan);
    const {rows}=await sql<Comparison>`INSERT INTO harniqo.comparisons(organization_id,project_id,principal_id,request_key,plan,origin)
      VALUES(${org},${pid},${actor},${key},${JSON.stringify(plan)}::jsonb,${request.origin?JSON.stringify(request.origin):null}::jsonb)
      ON CONFLICT DO NOTHING RETURNING ${projection},plan,origin`.execute(tx);
    const result=rows[0]??await old();
    if(!result) throw new RunStoreError('REVISION_CONFLICT');
    if(rows[0] && request.origin?.kind==='rerun') {
      await comparisonExecution(tx,scope,result.id,epoch,{
        body:{action:'start',snapshot_sha256:plan.snapshot_sha256},key:'rerun:'+result.id,
      });
    }
    return comparisonRow(result);
  });
}

export function lookupComparisonRerun(db:Kysely<unknown>,scope:ProjectPrincipal,source:string,key:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    const {rows}=await sql<Comparison>`SELECT ${projection},plan,origin FROM harniqo.comparisons
      WHERE (organization_id,project_id,principal_id,request_key)=(${org},${pid},${actor},${key})
        AND origin->>'kind'='rerun' AND origin->>'comparison_id'=${source}::uuid::text`.execute(tx);
    if(!rows[0]) throw new RunStoreError('NOT_FOUND');
    return comparisonRow(rows[0]);
  });
}

export function readComparison(db:Kysely<unknown>,scope:ProjectPrincipal,id:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<Comparison>`SELECT ${projection},plan,origin FROM harniqo.comparisons
      WHERE (organization_id,project_id,id)=(${scope.organizationId},${scope.projectId},${id})`.execute(tx);
    if(!rows[0]) throw new RunStoreError('NOT_FOUND');
    return comparisonRow(rows[0]);
  });
}

export function listComparisons(db:Kysely<unknown>,scope:ProjectPrincipal,after:string|null,limit:number) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<{id:string}>`SELECT ${projection},left(plan#>>'{draft,prompt}',160) AS prompt_preview,
      jsonb_array_length(plan->'candidates') AS candidates FROM harniqo.comparisons
      WHERE (organization_id,project_id)=(${scope.organizationId},${scope.projectId})
      AND (${after}::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM harniqo.comparisons
        WHERE (organization_id,project_id,id)=(${scope.organizationId},${scope.projectId},${after})))
      ORDER BY created_at DESC,id DESC LIMIT ${limit+1}`.execute(tx);
    return {items:rows.slice(0,limit),next_cursor:rows.length>limit?rows[limit-1]!.id:null};
  });
}
export function comparisonDirectory(db:Kysely<unknown>,scope:Principal,after:string|null,limit:number,projectId:string|null=null) {
  return inScope(db,scope,async tx=>{
    // comparisons.project_read restricts both cursor and page to readable projects.
    const {rows}=await sql<{id:string}>`SELECT ${projection},organization_id,project_id,
      left(plan#>>'{draft,prompt}',160) AS prompt_preview,jsonb_array_length(plan->'candidates') AS candidates
      FROM harniqo.comparisons WHERE organization_id=${scope.organizationId}
      AND (${projectId}::uuid IS NULL OR project_id=${projectId}::uuid)
      AND (${after}::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM harniqo.comparisons WHERE id=${after}
        AND organization_id=${scope.organizationId} AND (${projectId}::uuid IS NULL OR project_id=${projectId}::uuid)))
      ORDER BY created_at DESC,id DESC LIMIT ${limit+1}`.execute(tx);
    return {items:rows.slice(0,limit),next_cursor:rows.length>limit?rows[limit-1]!.id:null};
  });
}

export function comparisonRun(db:Kysely<unknown>,scope:ProjectPrincipal,id:string,run:string,before:number|null) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<{value:unknown}>`SELECT harniqo.comparison_run(
      ${scope.projectId},${id},${run},${before}) AS value`.execute(tx);
    if(!rows[0]?.value) throw new RunStoreError('NOT_FOUND');
    return rows[0].value;
  });
}
