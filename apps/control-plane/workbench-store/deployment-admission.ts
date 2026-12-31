import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { inScope, RunStoreError } from './index.ts';
import type { ProjectPrincipal } from './index.ts';

export type DeploymentAdmission = {
  deployment_id: string;
  mode: 'accepting' | 'draining';
  revision: number;
  can_manage: boolean;
  connection_pending?: true;
};

export function readDeploymentAdmission(db: Kysely<unknown>, scope: ProjectPrincipal, deploymentId: string) {
  return inScope(db, scope, async tx => {
    const { rows } = await sql<{ admission: DeploymentAdmission | null }>`
      SELECT CASE WHEN a.deployment_id IS NOT NULL THEN jsonb_build_object(
        'deployment_id',a.deployment_id,'mode',a.mode,'revision',a.revision,'can_manage',m.can_manage_deployments
      ) || CASE WHEN a.connection_pending THEN '{"connection_pending":true}'::jsonb ELSE '{}'::jsonb END END AS admission
      FROM harniqo.project_memberships m LEFT JOIN harniqo.deployment_admissions a
        ON (a.organization_id,a.project_id,a.deployment_id)=(m.organization_id,m.project_id,${deploymentId}::uuid)
      WHERE (m.organization_id,m.project_id,m.principal_id)=(${scope.organizationId},${scope.projectId},${scope.principalId})
        AND m.can_read`.execute(tx);
    if (!rows.length) throw new RunStoreError('FORBIDDEN');
    if (!rows[0]!.admission) throw new RunStoreError('NOT_FOUND');
    return rows[0]!.admission;
  });
}

export function setDeploymentAdmission(db: Kysely<unknown>, scope: ProjectPrincipal, deploymentId: string, key: string,
  input: { mode: DeploymentAdmission['mode']; expected_revision: number; connect_release_id?:string }, epoch?:string) {
  return inScope(db, scope, async tx => {
    const { rows } = await sql<{ result: DeploymentAdmission | { error: RunStoreError['code'] } }>`
      SELECT harniqo.set_deployment_admission(${scope.projectId}::uuid,${deploymentId}::uuid,
        ${key},${input.mode},${input.expected_revision}::bigint,${input.connect_release_id??null}::uuid,${epoch??null}::uuid) AS result`.execute(tx);
    const result = rows[0]!.result;
    if ('error' in result) throw new RunStoreError(result.error);
    return result;
  });
}
