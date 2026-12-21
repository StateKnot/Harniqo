import { createHash } from 'node:crypto';
import { sql,type Transaction } from 'kysely';
import type { ComparisonCandidate,ComparisonPlan } from '@harniqo/client/runtime';
import { acceptRun,RunStoreError,type ProjectPrincipal,type ReserveAndEnqueue,type SubmitRun } from './index.ts';

// Comparison and Trial owners allocate isolated sessions and retain their own
// identities. This is the common frozen input to one logical Agent Run.
export type ExecutionManifest={
  platform_epoch:string;
  input_snapshot_id:string;
  input_sha256:string;
  prompt:string;
  files:ComparisonPlan['files'];
  require_approval:boolean;
  initial_memory:'empty';
  budget_policy_id:string;
  candidate:ComparisonCandidate;
};

export const manifestHash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_,v:unknown)=>
  v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)) : v)).digest('hex');

export async function snapshotFiles(tx:Transaction<unknown>,scope:ProjectPrincipal,snapshot:string) {
  const {organizationId:org,projectId:pid,principalId:actor}=scope;
  const {rows}=await sql<ComparisonPlan['files'][number] & {ready:boolean}>`
    SELECT u.id,u.filename,u.size_bytes::integer,u.sha256,u.state='ready' AS ready
    FROM harniqo.input_snapshot_files f JOIN harniqo.workbench_uploads u
      ON (u.organization_id,u.project_id,u.principal_id,u.id)=(f.organization_id,f.project_id,f.principal_id,f.file_id)
    WHERE (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(${org},${pid},${actor},${snapshot})
    ORDER BY f.ordinal`.execute(tx);
  if(rows.some(f=>!f.ready)) throw new RunStoreError('NOT_FOUND');
  return rows.map(({ready:_,...file})=>file);
}

export function executionRequirements(c:ComparisonCandidate,hasFiles:boolean,requireApproval:boolean) {
  const requirements=new Set(c.required_capabilities);
  requirements.add('new_session');
  if(hasFiles) requirements.add('files');
  if(requireApproval) requirements.add('tool_approval');
  if(c.stage==='incompatible' || (hasFiles && c.tool_policy?.read_inputs===false)
    || (requirements.has('tool_approval')&&!c.approval_enabled)
    || [...requirements].some(cap=>c.disabled_by_policy.includes(cap) || (cap==='strong_stop'
      ? !c.capabilities.includes('reliable_stop') || !['process_tree','workspace_vm'].includes(c.stop_guarantee)
      : !c.capabilities.includes(cap))))
    return null;
  return requirements;
}

export function runFromManifest(entry:ExecutionManifest,epoch:string,observed:ComparisonPlan['files']):SubmitRun {
  const {candidate:c,prompt,files,input_sha256}=entry;
  if(entry.platform_epoch!==epoch || entry.initial_memory!=='empty' ||
    manifestHash([prompt,files])!==input_sha256 || manifestHash([prompt,observed])!==input_sha256)
    throw new RunStoreError('REVISION_CONFLICT');
  const requirements=executionRequirements(c,!!files.length,entry.require_approval);
  if(!requirements) throw new RunStoreError('CAPABILITY_UNSUPPORTED');
  return {prompt,input_snapshot_id:entry.input_snapshot_id,budget_policy_id:entry.budget_policy_id,
    deployment_revision_id:c.deployment_revision_id,configuration_revision_id:c.configuration_revision_id,
    required_capabilities:[...requirements]};
}

export async function admitExecution(tx:Transaction<unknown>,scope:ProjectPrincipal,session:string,key:string,
  entry:ExecutionManifest,enqueue:ReserveAndEnqueue,epoch:string) {
  if(session===entry.candidate.session_id) throw new RunStoreError('REVISION_CONFLICT');
  const files=await snapshotFiles(tx,scope,entry.input_snapshot_id);
  return acceptRun(tx,scope,session,key,runFromManifest(entry,epoch,files),enqueue,epoch);
}
