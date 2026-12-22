import { sql, type Kysely } from 'kysely';
import { checkMembership, inScope, RunStoreError, type ProjectPrincipal } from './index.ts';
import { describeInputSnapshot } from '../workbench-assets/store.ts';

type Scope = ProjectPrincipal & {platformEpoch:string};
type Db = Kysely<unknown>;
export type BranchRequest = {source_run_id:string; include_prompt:boolean; summary:string; file_ids:string[]; reserve_fresh?:true};

export function createBranch(db:Db, scope:Scope, root:string, key:string, request:BranchRequest) {
  return inScope(db,scope, async tx=>{
    const {rows}=await sql<{result:{session_id:string;reserved_fresh?:true}|{error:RunStoreError['code']}}>`
      SELECT harniqo.create_session_branch(${scope.projectId},${root},${scope.platformEpoch},${key},
        ${JSON.stringify(request)}::jsonb) AS result`.execute(tx);
    const result=rows[0]!.result;
    if ('error' in result) throw new RunStoreError(result.error);
    return result;
  });
}

export function branchInputs(db:Db, scope:Scope, runId:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<{input_snapshot_id:string}>`SELECT input_snapshot_id FROM harniqo.runs r WHERE to_jsonb(r)->>'history_removed_at' IS NULL AND
      (organization_id,project_id,principal_id,id)=(${scope.organizationId},${scope.projectId},${scope.principalId},${runId})`.execute(tx);
    if (!rows[0]) throw new RunStoreError('NOT_FOUND');
    return describeInputSnapshot(tx,scope,rows[0].input_snapshot_id);
  });
}

const reference=(scope:Scope)=>sql`jsonb_build_object('session_id',b.session_id,'source_run_id',b.source_run_id,
  'source_session_id',r.session_id,'source_deployment_id',src.deployment_id,
  'source_harness',src.harness,'target_harness',t.harness,'reserved_fresh',b.session_id=b.target_session_id,
  'created_at',to_char(b.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'preparation',harniqo.branch_preparation(b.session_id,${scope.platformEpoch}))`;
const sources=sql`FROM harniqo.session_branches b
  JOIN harniqo.run_targets t ON t.session_id=b.session_id
  JOIN harniqo.runs r ON r.id=b.source_run_id
  JOIN harniqo.run_targets src ON src.session_id=r.session_id`;
const owned=(scope:Scope)=>sql`(b.organization_id,b.project_id,b.principal_id)=
  (${scope.organizationId},${scope.projectId},${scope.principalId})`;

export function listBranches(db:Db,scope:Scope,deploymentId:string,cursor:string|null,limit:number) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<{branch:{session_id:string}}>`SELECT ${reference(scope)} AS branch ${sources}
      WHERE ${owned(scope)} AND t.deployment_id=${deploymentId} AND (t.is_branch OR b.session_id=b.target_session_id)
        ${cursor ? sql`AND b.session_id>${cursor}` : sql``} ORDER BY b.session_id LIMIT ${limit+1}`.execute(tx);
    const branches=rows.slice(0,limit).map(row=>row.branch);
    return {branches,next_cursor:rows.length>limit?branches.at(-1)!.session_id:null};
  });
}

export function readBranch(db:Db,scope:Scope,sessionId:string,assets:boolean) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<{branch:object;workspace_id:string;summary:string;source_prompt:string|null;
      transfer_snapshot_id:string|null;has_runs:boolean;target:object}>`
      SELECT ${reference(scope)} AS branch,t.workspace_id,b.summary,CASE WHEN b.include_prompt THEN r.prompt END AS source_prompt,
        b.transfer_snapshot_id, EXISTS(SELECT FROM harniqo.runs h WHERE h.session_id=t.session_id) AS has_runs,
        jsonb_build_object('id',t.deployment_id,'name',t.deployment_name,'harness',t.harness,
          'session_id',t.session_id,'organization_id',t.organization_id,'project_id',t.project_id,
          'configuration_revision_id',t.configuration_revision_id,'deployment_revision_id',t.deployment_revision_id,
          'input_snapshot_id',t.input_snapshot_id,'budget_policy_id',t.budget_policy_id,
          'can_submit',eligible.ready,'can_stop',m.can_submit,'can_upload',eligible.ready AND t.accepts_files AND ${assets}::boolean) AS target
      ${sources}
      JOIN harniqo.project_memberships m ON (m.organization_id,m.project_id,m.principal_id)=(t.organization_id,t.project_id,t.principal_id)
      JOIN harniqo.deployment_admissions a ON (a.organization_id,a.project_id,a.deployment_id)=(t.organization_id,t.project_id,t.deployment_id)
      CROSS JOIN LATERAL (SELECT t.enabled AND m.can_submit AND a.mode='accepting' AND harniqo.hermes_execution_ready(
        t.organization_id,t.project_id,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id,
        ${scope.platformEpoch}) AS ready) eligible
      WHERE ${owned(scope)} AND b.session_id=${sessionId} AND (t.is_branch OR b.session_id=b.target_session_id)`.execute(tx);
    if (!rows[0]) throw new RunStoreError('NOT_FOUND');
    const {transfer_snapshot_id,...detail}=rows[0];
    return {...detail,transfer:transfer_snapshot_id ? await describeInputSnapshot(tx,scope,transfer_snapshot_id) : null};
  });
}
