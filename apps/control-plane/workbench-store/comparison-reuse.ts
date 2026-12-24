import { isDeepStrictEqual } from 'node:util';
import { sql,type Kysely,type Transaction } from 'kysely';
import type { ComparisonPlan,ComparisonOrigin,ComparisonPreset,PublishComparisonPreset } from '@harniqo/client/runtime';
import { checkMembership,inScope,RunStoreError,type ProjectPrincipal } from './index.ts';

const fields=sql`id,version,author_id,source,deployment_id,deployment_revision_id,configuration_sha256,release_id,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`;
async function sourcePlan(tx:Transaction<unknown>,scope:ProjectPrincipal,source:{comparison_id:string;snapshot_sha256:string}) {
  const {rows}=await sql<{plan:ComparisonPlan}>`SELECT plan FROM harniqo.comparisons
    WHERE (organization_id,project_id,id)=(${scope.organizationId},${scope.projectId},${source.comparison_id})`.execute(tx);
  if(!rows[0]) throw new RunStoreError('NOT_FOUND');
  if(rows[0].plan.snapshot_sha256!==source.snapshot_sha256) throw new RunStoreError('REVISION_CONFLICT');
  return rows[0].plan;
}

export async function checkOrigin(tx:Transaction<unknown>,scope:ProjectPrincipal,origin:ComparisonOrigin,plan:ComparisonPlan) {
  const original=await sourcePlan(tx,scope,origin);
  if(origin.kind==='preset') {
    const {rows}=await sql<ComparisonPreset>`SELECT ${fields} FROM harniqo.comparison_presets
      WHERE (organization_id,project_id,id,comparison_id)=
        (${scope.organizationId},${scope.projectId},${origin.preset_id},${origin.comparison_id})`.execute(tx);
    const preset=rows[0];
    if(!preset) throw new RunStoreError('NOT_FOUND');
    const pin=original.candidates.find(c=>c.session_id===preset.source.root_id);
    const chosen=plan.candidates.find(c=>c.deployment_id===preset.deployment_id);
    // Session handles belong to the submitting member. Keep published config and runtime pins.
    if(!pin || !chosen || pin.deployment_revision_id!==chosen.deployment_revision_id
      || pin.configuration_revision_id!==chosen.configuration_revision_id || pin.configuration_sha256!==chosen.configuration_sha256
      || pin.release_id!==chosen.release_id || pin.model!==chosen.model || pin.parameters_sha256!==chosen.parameters_sha256
      || pin.environment_sha256!==chosen.environment_sha256 || pin.network_sha256!==chosen.network_sha256)
      throw new RunStoreError('REVISION_CONFLICT');
  } else if(origin.kind==='rerun') {
    if(plan.snapshot_sha256!==original.snapshot_sha256) throw new RunStoreError('REVISION_CONFLICT');
  } else if(!isDeepStrictEqual(original.candidates.map(c=>c.deployment_id),plan.candidates.map(c=>c.deployment_id))) {
    throw new RunStoreError('REVISION_CONFLICT');
  }
}

export function comparisonPresets(db:Kysely<unknown>,scope:ProjectPrincipal,after:string|null,limit:number) {
  return inScope(db,scope,async tx=>{
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    const grants=(await sql<{can_submit:boolean;can_publish:boolean}>`SELECT can_submit,can_manage_deployments AS can_publish
      FROM harniqo.project_memberships WHERE (organization_id,project_id,principal_id)=(${org},${pid},${actor})
        AND can_read`.execute(tx)).rows[0];
    if(!grants) throw new RunStoreError('FORBIDDEN');
    const {rows}=await sql<ComparisonPreset>`SELECT ${fields} FROM harniqo.comparison_presets
      WHERE organization_id=${org} AND project_id=${pid}
        AND (${after}::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM harniqo.comparison_presets
          WHERE project_id=${pid} AND id=${after}))
      ORDER BY created_at DESC,id DESC LIMIT ${limit+1}`.execute(tx);
    return {...grants,items:rows.slice(0,limit),next_cursor:rows.length>limit?rows[limit-1]!.id:null};
  });
}

export function publishComparisonPreset(db:Kysely<unknown>,scope:ProjectPrincipal,key:string,source:PublishComparisonPreset) {
  return inScope(db,scope,async tx=>{
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    const auth=await sql`SELECT FROM harniqo.project_memberships WHERE
      (organization_id,project_id,principal_id)=(${org},${pid},${actor}) AND can_read AND can_manage_deployments`.execute(tx);
    if(!auth.rows.length) throw new RunStoreError('FORBIDDEN');
    if(!source.name.trim() || source.name!==source.name.trim() || /[\x00-\x1f]/u.test(source.name))
      throw new RunStoreError('VALIDATION_FAILED');
    const replay=async()=>{
      const {rows}=await sql<ComparisonPreset>`SELECT ${fields} FROM harniqo.comparison_presets
        WHERE (organization_id,project_id,author_id,request_key)=(${org},${pid},${actor},${key})`.execute(tx);
      if(rows[0] && !isDeepStrictEqual(rows[0].source,source)) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      return rows[0];
    };
    const previous=await replay();
    if(previous) return previous;
    const plan=await sourcePlan(tx,scope,source);
    const c=plan.candidates.find(candidate=>candidate.session_id===source.root_id);
    if(!c) throw new RunStoreError('NOT_FOUND');
    const {rows}=await sql<ComparisonPreset>`INSERT INTO harniqo.comparison_presets(
      organization_id,project_id,author_id,request_key,source,version,deployment_id,deployment_revision_id,configuration_sha256,release_id)
      SELECT ${org},${pid},${actor},${key},${JSON.stringify(source)}::jsonb,coalesce(p.version,0)+1,
        ${c.deployment_id},${c.deployment_revision_id},${c.configuration_sha256},${c.release_id}
      FROM (SELECT 1) one LEFT JOIN harniqo.comparison_presets p ON p.id=${source.previous_id}
        AND p.organization_id=${org} AND p.project_id=${pid} AND p.name=${source.name}
      WHERE ${source.previous_id}::uuid IS NULL OR p.id IS NOT NULL
      ON CONFLICT DO NOTHING RETURNING ${fields}`.execute(tx);
    const receipt=rows[0]??await replay();
    if(!receipt) throw new RunStoreError('REVISION_CONFLICT');
    return receipt;
  });
}

export function comparisonReport(db:Kysely<unknown>,scope:ProjectPrincipal,id:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<{report:unknown}>`SELECT harniqo.issue_comparison_report(${scope.projectId},${id}) AS report`.execute(tx);
    if(!rows[0]?.report) throw new RunStoreError('NOT_FOUND');
    return rows[0].report;
  });
}
