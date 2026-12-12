import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { listDeploymentProjects, listProjectDeployments } from './deployment-directory.ts';
import type { ProjectPrincipal } from './index.ts';

export async function verifyDeploymentDirectory(admin: Kysely<unknown>, control: Kysely<unknown>) {
  const scope: ProjectPrincipal = { organizationId: randomUUID(), projectId: randomUUID(), principalId: randomUUID() };
  const empty = { ...scope, projectId: randomUUID() };
  const foreign = { ...scope, organizationId: randomUUID() };
  const first = { ...scope, principalId: randomUUID() };
  const second = { ...scope, principalId: randomUUID() };
  const stable = randomUUID();
  const conflicting = randomUUID();
  const fresh = randomUUID();
  const target = async (who: ProjectPrincipal, id: string, name: string) => {
    const sessionId = randomUUID();
    await sql`INSERT INTO harniqo.run_targets (organization_id,project_id,principal_id,session_id,workspace_id,
      deployment_id,deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id)
      VALUES (${who.organizationId},${who.projectId},${who.principalId},${sessionId},${randomUUID()},
        ${id},${name},${randomUUID()},${randomUUID()},${randomUUID()},${randomUUID()},${randomUUID()})`.execute(admin);
    return sessionId;
  };
  for (const [who, manager] of [[scope, true], [empty, true], [foreign, true], [first, false], [second, false]] as const) {
    await sql`INSERT INTO harniqo.project_memberships (organization_id,project_id,principal_id,can_read,can_submit,can_manage_deployments)
      VALUES (${who.organizationId},${who.projectId},${who.principalId},true,false,${manager})`.execute(admin);
  }
  const sources = [await target(first, stable, 'Agent Atlas'), await target(second, stable, 'Agent Atlas')];
  await target(first, conflicting, 'Atlas');
  await target(second, conflicting, 'atlas');
  await target(foreign, stable, 'Other organization');
  const migration = await readFile(new URL('./015-deployment-directory.sql', import.meta.url), 'utf8');
  await admin.transaction().execute(async tx => {
    await sql`SET LOCAL ROLE harniqo_migrator`.execute(tx);
    await sql.raw(migration).execute(tx);
  });
  const seedSession = await target(first, fresh, 'Project deployment');
  await target(second, fresh, 'Session label');
  await sql`UPDATE harniqo.run_targets SET deployment_name='Later alias' WHERE session_id=${seedSession}`.execute(admin);

  assert.deepEqual(await listDeploymentProjects(control, first, null, 20), {projects:[], next_cursor:null});
  await assert.rejects(listProjectDeployments(control, first, null, 20), {code:'FORBIDDEN'});
  const ids = [scope.projectId, empty.projectId].sort();
  const page = await listDeploymentProjects(control, scope, null, 1);
  assert.deepEqual(page, {projects:[{organization_id:scope.organizationId,project_id:ids[0],can_manage:true}],next_cursor:ids[0]});
  assert.deepEqual(await listDeploymentProjects(control, scope, page.next_cursor, 1),
    {projects:[{organization_id:scope.organizationId,project_id:ids[1],can_manage:true}],next_cursor:null});
  assert.deepEqual(await listProjectDeployments(control, empty, null, 10), {deployments:[],next_cursor:null});
  const expected = [
    {deployment_id:stable,name:'Agent Atlas'}, {deployment_id:conflicting,name:'Deployment ' + conflicting},
    {deployment_id:fresh,name:'Project deployment'},
  ].map(row => ({...row,mode:'accepting',revision:1})).sort((a,b) => a.deployment_id.localeCompare(b.deployment_id));
  const deployments = await listProjectDeployments(control, scope, null, 2);
  assert.deepEqual(deployments, {deployments:expected.slice(0, 2),next_cursor:expected[1]!.deployment_id});
  assert.deepEqual(await listProjectDeployments(control, scope, deployments.next_cursor, 2),
    {deployments:expected.slice(2),next_cursor:null});
  assert.deepEqual(await listProjectDeployments(control, foreign, null, 20),
    {deployments:[{deployment_id:stable,name:'Other organization',mode:'accepting',revision:1}],next_cursor:null});
  const origins = await sql<{ deployment_id:string; name_origin:string; source_session_id:string|null }>`
    SELECT deployment_id,name_origin,source_session_id FROM harniqo.deployment_directory_names
    WHERE (organization_id,project_id)=(${scope.organizationId},${scope.projectId})`.execute(admin);
  assert.deepEqual(origins.rows.find(row => row.deployment_id===stable),
    {deployment_id:stable,name_origin:'matching_targets',source_session_id:sources.sort()[0]});
  assert.deepEqual(origins.rows.find(row => row.deployment_id===conflicting),
    {deployment_id:conflicting,name_origin:'deployment_id',source_session_id:null});
  assert.deepEqual(origins.rows.find(row => row.deployment_id===fresh),
    {deployment_id:fresh,name_origin:'provisioned_target',source_session_id:seedSession});
  await assert.rejects(sql`SELECT source_session_id FROM harniqo.deployment_directory_names`.execute(control), {code:'42501'});
  await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=false
    WHERE (organization_id,project_id,principal_id)=(${scope.organizationId},${scope.projectId},${scope.principalId})`.execute(admin);
  await assert.rejects(listProjectDeployments(control, scope, deployments.next_cursor, 2), {code:'FORBIDDEN'});
  assert.deepEqual(await listDeploymentProjects(control, scope, null, 20),
    {projects:[{organization_id:scope.organizationId,project_id:empty.projectId,can_manage:true}],next_cursor:null});
}
