import { isDeepStrictEqual } from 'node:util';
import { sql,type Kysely,type Transaction } from 'kysely';
import type { ComparisonCandidate,CreateExperiment,DatasetVersion,Experiment,ExperimentBudget,ExperimentCandidate,
  ExperimentDraft,ExperimentManifest,ExperimentPage,ExperimentTask,PlannedTrial,TrialIssue } from '@harniqo/client/runtime';
import { validFaultTargets } from '@harniqo/client/runtime';
import { contractValidator } from '@harniqo/contracts/validation';
import { datasetFields } from './datasets.ts';
import { executionRequirements,manifestHash } from './execution-manifest.ts';
import { checkMembership,inScope,RunStoreError,type ProjectPrincipal } from './index.ts';

type Db=Kysely<unknown>;
type Tx=Transaction<unknown>;
type Source={candidate:ComparisonCandidate;files:boolean;budget:string;missing:string[]}|{error:string};
const valid=contractValidator<ExperimentManifest>('ExperimentManifest');
const decimal=(s:string)=>{
  const [whole,fraction='']=s.split('.');
  return BigInt(whole+fraction.padEnd(12,'0'));
};
const projection=sql`author_id,manifest,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`;

function issuesFor(task:ExperimentTask,c:ExperimentCandidate,approval:boolean) {
  const issues=new Set(c.issues);
  const pin=c.pin;
  // Inline algorithms receive a platform release pin at plan time. External
  // grading packages remain ineligible until a project release is authorized.
  const known=task.verifier==='judge' ? !!task.judge && task.version_id===task.judge.version_id &&
      task.version_sha256===task.judge.version_sha256 && task.verifier_sha256===task.judge.verifier_sha256
    : task.verifier==='code' ? task.version_id==='53432448-8d75-4b38-a9e3-06ac5f749857'
    : task.verifier==='browser' ? task.version_id==='ec10ecd0-4c15-41ad-b769-bb08144de5a0' && task.files===1
    : ['exact_text','artifact_sha256','file'].includes(task.verifier);
  if(!task.version_id||!task.version_sha256||!known||
    (task.judge && task.judge.version_id!=='0e977841-e69f-4674-a490-8c76298e4fda'))
    issues.add('verifier');
  if(pin) {
    if((task.verifier==='file'||task.verifier==='code') && (!pin.capabilities.includes('files') || pin.disabled_by_policy.includes('files')
      || pin.tool_policy?.write_output==='disabled')) issues.add('files');
    if(task.files && (!c.accepts_files || pin.tool_policy?.read_inputs===false || !pin.capabilities.includes('files')))
      issues.add('files');
    if((task.require_approval||approval||pin.required_capabilities.includes('tool_approval')) &&
      (!pin.approval_enabled || !pin.capabilities.includes('tool_approval'))) issues.add('approval');
    if(!executionRequirements(pin,!!task.files,task.require_approval||approval) && !issues.has('approval') && !issues.has('files'))
      issues.add('capability');
  }
  return [...issues];
}

export function planTrials(draft:ExperimentDraft,tasks:ExperimentTask[],candidates:ExperimentCandidate[]) {
  if(tasks.length*candidates.length*draft.repetitions>4096) throw new RunStoreError('VALIDATION_FAILED');
  const trials:PlannedTrial[]=[];
  const counts=candidates.map(()=>0);
  for(const task of tasks) {
    for(const [i,candidate] of candidates.entries()) {
      const issues=issuesFor(task,candidate,draft.require_approval);
      if(!issues.length) counts[i]=counts[i]!+draft.repetitions;
      for(let repetition=1;repetition<=draft.repetitions;repetition++)
        trials.push({ordinal:trials.length+1,task:task.position,candidate:i+1,repetition,issues});
    }
  }
  return {trials,counts,eligible:counts.reduce((a,b)=>a+b,0)};
}

// The caller may choose only the new identity. Even a chained rerun references
// its immediate immutable parent, never caller-supplied replacement pins.
async function rerunSource(tx:Tx,scope:ProjectPrincipal,draft:ExperimentDraft) {
  const ref=draft.rerun_of;
  if(!ref) return;
  if(ref.experiment_id===draft.experiment_id) throw new RunStoreError('VALIDATION_FAILED');
  const {organizationId:org,projectId:pid,principalId:actor}=scope;
  const prior=(await sql<{manifest:ExperimentManifest}>`SELECT manifest FROM harniqo.experiment_manifests
    WHERE (organization_id,project_id,author_id,id)=(${org},${pid},${actor},${ref.experiment_id})`.execute(tx)).rows[0];
  if(!prior) throw new RunStoreError('NOT_FOUND');
  const {sha256,...body}=prior.manifest;
  if(!valid(prior.manifest)||ref.sha256!==sha256||manifestHash(body)!==sha256||
    !isDeepStrictEqual(draft,{...body.draft,experiment_id:draft.experiment_id,rerun_of:ref}))
    throw new RunStoreError('REVISION_CONFLICT');
  return prior.manifest;
}

function rerunBlockers(source:ExperimentManifest,next:Omit<ExperimentManifest,'sha256'>) {
  const {blockers}=next;
  if(source.platform_epoch!==next.platform_epoch) blockers.push('source_platform');
  if(!isDeepStrictEqual(source.dataset,next.dataset)||!isDeepStrictEqual(source.tasks,next.tasks)) blockers.push('source_tasks');
  if(!isDeepStrictEqual(source.candidates,next.candidates)||source.initial_memory!==next.initial_memory) blockers.push('source_candidates');
  if(!isDeepStrictEqual(source.trials,next.trials)||source.eligible!==next.eligible) blockers.push('source_matrix');
  // Consumed balances change after a run. Recompute all holds against current
  // balances, but do not silently switch budget policies or pricing revisions.
  const policy=({budget:b}:Omit<ExperimentManifest,'sha256'>)=>[b.budget_policy_id,b.spend?.revision_id,
    b.spend?.currency,b.spend?.per_run_hold,b.spend?.per_verification_hold];
  if(!isDeepStrictEqual(policy(source),policy(next))) blockers.push('source_budget');
}

async function plan(tx:Tx,scope:ProjectPrincipal,draft:ExperimentDraft,epoch:string):Promise<ExperimentManifest> {
  const {projectId:pid,organizationId:org,principalId:actor}=scope;
  const parent=await rerunSource(tx,scope,draft);
  const row=(await sql<DatasetVersion & {tasks:ExperimentTask[]}>`SELECT ${datasetFields},
    harniqo.experiment_tasks(project_id,id) AS tasks FROM harniqo.dataset_versions
    WHERE (organization_id,project_id,id)=(${org},${pid},${draft.dataset_id})`.execute(tx)).rows[0];
  if(!row) throw new RunStoreError('NOT_FOUND');
  const {tasks,...dataset}=row;
  if(!tasks || tasks.length!==dataset.task_count) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
  if(draft.max_spend!==null && !decimal(draft.max_spend)) throw new RunStoreError('VALIDATION_FAILED');
  const sources=await sql<{source:Source|null;session_id:string;deployment_id:string;policy:string}>`
    SELECT t.session_id,t.deployment_id,t.budget_policy_id AS policy,
      harniqo.comparison_source(${pid},t.session_id,${epoch}) AS source
    FROM unnest(${draft.session_ids}::uuid[]) WITH ORDINALITY s(id,n)
    JOIN harniqo.run_targets t ON t.session_id=s.id
    WHERE (t.organization_id,t.project_id,t.principal_id)=(${org},${pid},${actor}) ORDER BY s.n`.execute(tx);
  if(sources.rows.length!==draft.session_ids.length) throw new RunStoreError('NOT_FOUND');
  if(new Set(sources.rows.map(s=>s.deployment_id)).size!==sources.rows.length) throw new RunStoreError('VALIDATION_FAILED');
  const candidates:ExperimentCandidate[]=sources.rows.map(({source,session_id,deployment_id})=>{
    if(!source) throw new RunStoreError('NOT_FOUND');
    const issues:TrialIssue[]=[];
    if('error' in source) {
      issues.push(source.error==='DEPLOYMENT_DRAINING'?'draining':source.error==='CAPABILITY_UNSUPPORTED'?'capability':'configuration');
      return {session_id,deployment_id,issues,pin:null,accepts_files:false,estimate:null};
    }
    const pin=source.candidate;
    if(pin.stage==='incompatible'||(draft.purpose==='baseline' && pin.stage!=='stable')) issues.push('release');
    if(source.missing.length || (pin.memory_policy==='workspace'&&!pin.capabilities.includes('workspace_memory')))
      issues.push('capability');
    return {session_id,deployment_id,issues,pin,accepts_files:source.files,estimate:null};
  });
  const policy=(await sql<{id:string}>`SELECT harniqo.experiment_budget(${pid},0)->>'budget_policy_id' AS id`.execute(tx)).rows[0]?.id;
  if(!policy) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
  for(const [i,c] of candidates.entries()) if(sources.rows[i]!.policy!==policy) c.issues.push('budget_policy');
  const {trials,counts,eligible}=planTrials(draft,tasks,candidates);
  if(!validFaultTargets(draft,trials)) {
    if(parent) throw new RunStoreError('REVISION_CONFLICT');
    throw new RunStoreError('VALIDATION_FAILED');
  }
  const grades=eligible+trials.filter(t=>{
    const task=tasks[t.task-1]!;
    return !t.issues.length && task.verifier!=='judge' && task.judge;
  }).length;
  const budget=(await sql<{b:ExperimentBudget}>`SELECT harniqo.grading_budget(${pid},${eligible},${grades}) AS b`.execute(tx)).rows[0]?.b;
  if(!budget || budget.budget_policy_id!==policy) throw new RunStoreError('REVISION_CONFLICT');
  const blockers:ExperimentManifest['blockers']=[];
  if(!eligible) blockers.push('no_eligible');
  if(draft.concurrency>budget.concurrent_limit) blockers.push('concurrency');
  if(eligible>Math.min(budget.project_remaining,budget.organization_remaining)) blockers.push('quota');
  if(eligible>draft.max_runs) blockers.push('max_runs');
  if((draft.max_spend!==null && !budget.spend) || (eligible && budget.spend && !budget.spend.per_verification_hold))
    blockers.push('unpriced_budget');
  const spend=budget.spend;
  if(spend && (decimal(spend.planned_hold)>decimal(spend.remaining) ||
    (draft.max_spend!==null && decimal(spend.planned_hold)>decimal(draft.max_spend)))) blockers.push('spend');
  const e=draft.estimate;
  if(e) for(const [i,c] of candidates.entries()) {
    if(!c.pin?.rate_version||!counts[i]) continue;
    c.estimate=(await sql<{quote:ExperimentCandidate['estimate']}>`SELECT harniqo.experiment_estimate(${pid},${c.pin.rate_version},
      ${e.input_tokens},${e.output_tokens},${e.seconds},${counts[i]}) AS quote`.execute(tx)).rows[0]!.quote;
  }
  const body={format:'harniqo.experiment.v1',draft,platform_epoch:epoch,initial_memory:'empty',dataset,tasks,candidates,
    trials,eligible,budget,blockers} as const;
  if(parent) rerunBlockers(parent,body);
  const manifest={...body,sha256:manifestHash(body)};
  if(!valid(manifest)) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
  return manifest;
}

export function previewExperiment(db:Db,scope:ProjectPrincipal,draft:ExperimentDraft,epoch:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,true);
    return plan(tx,scope,draft,epoch);
  });
}

export function createExperiment(db:Db,scope:ProjectPrincipal,key:string,body:CreateExperiment,epoch:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,true);
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    const old=async()=>{
      const prior=(await sql<Experiment>`SELECT ${projection} FROM harniqo.experiment_manifests
        WHERE (organization_id,project_id,author_id,request_key)=(${org},${pid},${actor},${key})`.execute(tx)).rows[0];
      if(prior && (prior.manifest.sha256!==body.sha256 || !isDeepStrictEqual(prior.manifest.draft,body.draft)))
        throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      return prior;
    };
    const prior=await old();
    if(prior) return prior;
    const manifest=await plan(tx,scope,body.draft,epoch);
    if(body.sha256!==manifest.sha256||manifest.blockers.some(k=>k.startsWith('source_'))) throw new RunStoreError('REVISION_CONFLICT');
    if(manifest.blockers.includes('no_eligible')) throw new RunStoreError('CAPABILITY_UNSUPPORTED');
    if(manifest.blockers.length) throw new RunStoreError('BUDGET_EXCEEDED');
    const {rows}=await sql<Experiment>`INSERT INTO harniqo.experiment_manifests
      (organization_id,project_id,author_id,id,dataset_id,request_key,manifest)
      VALUES(${org},${pid},${actor},${body.draft.experiment_id},${body.draft.dataset_id},${key},${JSON.stringify(manifest)}::jsonb)
      ON CONFLICT DO NOTHING RETURNING ${projection}`.execute(tx);
    const result=rows[0]??await old();
    if(!result) throw new RunStoreError('REVISION_CONFLICT');
    return result;
  });
}

export function readExperiment(db:Db,scope:ProjectPrincipal,id:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<Experiment>`SELECT ${projection} FROM harniqo.experiment_manifests
      WHERE (organization_id,project_id,id)=(${scope.organizationId},${scope.projectId},${id})`.execute(tx);
    if(!rows[0]) throw new RunStoreError('NOT_FOUND');
    return rows[0];
  });
}

export function listExperiments(db:Db,scope:ProjectPrincipal,after:string|null,limit:number) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {organizationId:org,projectId:pid}=scope;
    const {rows}=await sql<ExperimentPage['items'][number]>`SELECT id,dataset_id,manifest->>'sha256' AS sha256,
      manifest#>>'{draft,purpose}' AS purpose,jsonb_array_length(manifest->'trials') AS planned,
      (manifest->>'eligible')::int AS eligible,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
      FROM harniqo.experiment_manifests WHERE organization_id=${org} AND project_id=${pid}
      AND (${after}::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM harniqo.experiment_manifests
        WHERE organization_id=${org} AND project_id=${pid} AND id=${after}))
      ORDER BY created_at DESC,id DESC LIMIT ${limit+1}`.execute(tx);
    return {items:rows.slice(0,limit),next_cursor:rows.length>limit?rows[limit-1]!.id:null};
  });
}
