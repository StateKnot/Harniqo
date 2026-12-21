import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sql, type Kysely, type Transaction } from 'kysely';
import { checkOrigin } from './comparison-reuse.ts';
import { comparisonExecution } from './comparison-dispatch.ts';
import type { ComparisonOrigin,Comparison, ComparisonCandidate, ComparisonDraft, ComparisonPlan } from '@harniqo/client/runtime';
import { contractValidator } from '@harniqo/contracts/validation';
import { checkMembership, inScope, RunStoreError, type Principal, type ProjectPrincipal } from './index.ts';

type Source={candidate:ComparisonCandidate;budget:string;files:boolean;missing:string[]};
const validPlan=contractValidator<ComparisonPlan>('ComparisonPlan');
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_,v:unknown)=>
  v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)) : v)).digest('hex');
const conditions: (keyof ComparisonCandidate)[]=['model','endpoint_ref','parameters_sha256','profile','environment_sha256',
  'network_sha256','limits','memory_policy','tool_policy','skills','mcp','approval_enabled','required_capabilities',
  'disabled_by_policy','integration_mode','capabilities','stop_guarantee'];

async function planFor(tx:Transaction<unknown>,scope:ProjectPrincipal,input:ComparisonDraft,epoch:string):Promise<ComparisonPlan> {
  if (!input.prompt.trim() || input.prompt.includes('\0') || input.concurrency>input.session_ids.length)
    throw new RunStoreError('VALIDATION_FAILED');
  const {organizationId:org,projectId:pid,principalId:actor}=scope;
  // Fix key order independently of the client's JSON serializer.
  const draft:ComparisonDraft={mode:input.mode,prompt:input.prompt,session_ids:input.session_ids,
    input_snapshot_id:input.input_snapshot_id,concurrency:input.concurrency,require_approval:input.require_approval};
  const files:ComparisonPlan['files']=[];
  if (draft.input_snapshot_id) {
    const {rows}=await sql<ComparisonPlan['files'][number] & {ready:boolean}>`
      SELECT u.id,u.filename,u.size_bytes::integer,u.sha256,u.state='ready' AS ready
      FROM harniqo.input_snapshot_files f JOIN harniqo.workbench_uploads u
        ON (u.organization_id,u.project_id,u.principal_id,u.id)=(f.organization_id,f.project_id,f.principal_id,f.file_id)
      WHERE (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(${org},${pid},${actor},${draft.input_snapshot_id})
      ORDER BY f.ordinal`.execute(tx);
    if (!rows.length || rows.some(f=>!f.ready)) throw new RunStoreError('NOT_FOUND');
    for (const {ready:_,...file} of rows) files.push(file);
  }
  const count=draft.session_ids.length;
  const budget=(await sql<{value:ComparisonPlan['budget']}>`
    SELECT harniqo.comparison_budget(${pid},${count}) AS value`.execute(tx)).rows[0]?.value;
  if (!budget) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
  const sources=await sql<{source:Source|{error:RunStoreError['code']}|null}>`
    SELECT harniqo.comparison_source(${pid},s.id,${epoch}) AS source
    FROM unnest(${draft.session_ids}::uuid[]) WITH ORDINALITY s(id,n) ORDER BY s.n`.execute(tx);
  const candidates:ComparisonCandidate[]=[];
  const blockers=new Set<string>();
  if (budget.run_limit<count || budget.concurrent_limit<draft.concurrency) blockers.add('budget');
  for (const {source} of sources.rows) {
    if (!source) throw new RunStoreError('NOT_FOUND');
    if ('error' in source) throw new RunStoreError(source.error);
    const c=source.candidate;
    if (source.budget!==budget.budget_policy_id) blockers.add('budget');
    if (source.missing.length || c.stage==='incompatible') blockers.add('capability');
    if (c.memory_policy==='workspace' && !c.capabilities.includes('workspace_memory')) blockers.add('capability');
    if ((draft.require_approval || c.required_capabilities.includes('tool_approval')) && (!c.approval_enabled || !c.capabilities.includes('tool_approval'))) blockers.add('approval');
    if (files.length && (!source.files || !c.capabilities.includes('files') || c.tool_policy?.read_inputs===false))
      blockers.add('files');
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
export function comparisonDirectory(db:Kysely<unknown>,scope:Principal,after:string|null,limit:number) {
  return inScope(db,scope,async tx=>{
    // comparisons.project_read restricts both cursor and page to readable projects.
    const {rows}=await sql<{id:string}>`SELECT ${projection},organization_id,project_id,
      left(plan#>>'{draft,prompt}',160) AS prompt_preview,jsonb_array_length(plan->'candidates') AS candidates
      FROM harniqo.comparisons WHERE organization_id=${scope.organizationId}
      AND (${after}::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM harniqo.comparisons WHERE id=${after}))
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
