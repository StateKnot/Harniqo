import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { inScope, RunStoreError } from './index.ts';
import type { Principal, ProjectPrincipal } from './index.ts';
import type { DeploymentAdmission } from './deployment-admission.ts';

type Project = { organization_id: string; project_id: string; can_manage: true };
type Deployment = Pick<DeploymentAdmission, 'deployment_id' | 'mode' | 'revision' | 'connection_pending'> & { name: string };

function checkLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RunStoreError('VALIDATION_FAILED');
}

export function listDeploymentProjects(db: Kysely<unknown>, principal: Principal, after: string | null, limit: number, projectId: string | null = null) {
  checkLimit(limit);
  return inScope(db, principal, async tx => {
    const { rows } = await sql<Project>`
      SELECT organization_id, project_id, can_manage_deployments AS can_manage
      FROM harniqo.project_memberships
      WHERE organization_id=${principal.organizationId} AND principal_id=${principal.principalId}
        AND (${projectId}::uuid IS NULL OR project_id=${projectId}::uuid)
        AND can_read AND can_manage_deployments ${after ? sql`AND project_id>${after}::uuid` : sql``}
      ORDER BY project_id LIMIT ${limit + 1}`.execute(tx);
    const projects = rows.slice(0, limit);
    return { projects, next_cursor: rows.length > limit ? projects.at(-1)!.project_id : null };
  });
}

export function listProjectDeployments(db: Kysely<unknown>, scope: ProjectPrincipal, after: string | null, limit: number) {
  checkLimit(limit);
  return inScope(db, scope, async tx => {
    // The same statement distinguishes an empty project from a lost grant.
    const { rows } = await sql<{ deployments: Deployment[] }>`
      SELECT COALESCE((
        SELECT jsonb_agg(jsonb_strip_nulls(to_jsonb(item)) ORDER BY item.deployment_id) FROM (
          SELECT n.deployment_id, n.display_name AS name, a.mode, a.revision,
            nullif(a.connection_pending,false) AS connection_pending
          FROM harniqo.deployment_directory_names n
          JOIN harniqo.deployment_admissions a USING (organization_id,project_id,deployment_id)
          WHERE (n.organization_id,n.project_id)=(m.organization_id,m.project_id)
            ${after ? sql`AND n.deployment_id>${after}::uuid` : sql``}
          ORDER BY n.deployment_id LIMIT ${limit + 1}
        ) item
      ), '[]'::jsonb) AS deployments
      FROM harniqo.project_memberships m
      WHERE (m.organization_id,m.project_id,m.principal_id)=(${scope.organizationId},${scope.projectId},${scope.principalId})
        AND m.can_read AND m.can_manage_deployments`.execute(tx);
    if (!rows[0]) throw new RunStoreError('FORBIDDEN');
    const page = rows[0].deployments;
    const deployments = page.slice(0, limit);
    return { deployments, next_cursor: page.length > limit ? deployments.at(-1)!.deployment_id : null };
  });
}

export function createProjectDeployment(db: Kysely<unknown>, scope: ProjectPrincipal, key: string, name: string) {
  if (!name || name.trim()!==name || [...name].length>128 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(name))
    throw new RunStoreError('VALIDATION_FAILED');
  return inScope(db,scope,async tx => {
    type Receipt = {deployment_id: string; name: string} | {error: RunStoreError['code']};
    const {rows} = await sql<{result: Receipt}>`SELECT harniqo.create_project_deployment(
      ${scope.projectId}::uuid,${name}::text,${key}::text) AS result`.execute(tx);
    const result=rows[0]!.result;
    if ('error' in result) throw new RunStoreError(result.error);
    return result;
  });
}

export function listMcpInstallations(db: Kysely<unknown>, scope: ProjectPrincipal, after: string | null, limit: number) {
  checkLimit(limit);
  return inScope(db, scope, async tx => {
    const { rows } = await sql<{ result: { error: RunStoreError['code'] } | { installations: object[]; next_cursor: string | null } }>`
      SELECT harniqo.list_mcp_installations(${scope.projectId}::uuid,${after}::uuid,${limit}::integer) AS result`.execute(tx);
    const page = rows[0]!.result;
    if ('error' in page) throw new RunStoreError(page.error);
    return page;
  });
}

export function readDeploymentLifecycle(db:Kysely<unknown>,scope:ProjectPrincipal,deploymentId:string,epoch:string,includeConnection=false) {
  return inScope(db,scope,async tx=>{
    const {rows}=await sql<{result:object|{error:RunStoreError['code']}}>`SELECT harniqo.deployment_lifecycle(
      ${scope.projectId},${deploymentId},${epoch}) ${includeConnection ? sql`
        || jsonb_strip_nulls(jsonb_build_object('connection',harniqo.external_connection(
             ${scope.projectId},${deploymentId},${epoch})))` : sql``} AS result`.execute(tx);
    const result=rows[0]!.result;
    if ('error' in result) throw new RunStoreError(result.error);
    return result;
  });
}

export function requireManagedDeployment(db:Kysely<unknown>,scope:ProjectPrincipal,deploymentId:string) {
  return inScope(db,scope,async tx=>{
    const {rows}=await sql<{external:boolean}>`SELECT harniqo.is_external_deployment(
      ${scope.projectId},${deploymentId}) AS external`.execute(tx);
    if(rows[0]!.external) throw new RunStoreError('CAPABILITY_UNSUPPORTED');
  });
}

export function deploymentRollout(db: Kysely<unknown>, scope: ProjectPrincipal, deploymentId: string, epoch: string,
  command?: { key: string; body: object }) {
  return inScope(db, scope, async tx => {
    const call = command
      ? sql`harniqo.change_rollout(${scope.projectId}, ${deploymentId}, ${command.key}, ${JSON.stringify(command.body)}::jsonb, ${epoch})`
      : sql`harniqo.rollout_status(${scope.projectId}, ${deploymentId}, ${epoch})`;
    const { rows } = await sql<{ result: object | { error: RunStoreError['code'] } }>`SELECT ${call} AS result`.execute(tx);
    const result = rows[0]!.result;
    if ('error' in result) throw new RunStoreError(result.error);
    return result;
  });
}

export function manageMcpSecret(db: Kysely<unknown>, scope: ProjectPrincipal, installation: string,
  change?: { key:string; revision:string }) {
  return inScope(db, scope, async tx => {
    const {rows}=await sql<{result:{error:RunStoreError['code']} | {secret_ref:string;secret_version:number;
      revoked:boolean;revision:string;installations:number;grants:number;deployments:number;templates:number;options:number}}>`
      SELECT harniqo.manage_mcp_secret(${scope.projectId}::uuid,${installation}::uuid,
        ${change?.key ?? null},${change?.revision ?? null}) AS result`.execute(tx);
    const result=rows[0]!.result;
    if ('error' in result) throw new RunStoreError(result.error);
    return result;
  });
}
