import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { readDeploymentAdmission, setDeploymentAdmission } from './deployment-admission.ts';
import { listRunTargets } from './index.ts';
import type { ProjectPrincipal } from './index.ts';

export async function verifyDeploymentAdmission(admin: Kysely<unknown>, control: Kysely<unknown>, member: ProjectPrincipal,
  manager: ProjectPrincipal, id: string, freshSubmit: () => Promise<unknown>, replaySubmit: () => Promise<unknown>) {
  const initial = { deployment_id: id, mode: 'accepting', revision: 1, can_manage: false };
  const drain = { mode: 'draining' as const, expected_revision: 1 };
  const drainKey = randomUUID();
  const resume = { mode: 'accepting' as const, expected_revision: 2 };
  assert.deepEqual(await readDeploymentAdmission(control, member, id), initial);
  await assert.rejects(setDeploymentAdmission(control, member, id, drainKey, drain), { code: 'FORBIDDEN' });
  await assert.rejects(readDeploymentAdmission(control, manager, id), { code: 'NOT_FOUND' });
  await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=true,can_submit=false
    WHERE (organization_id,project_id,principal_id)=(${manager.organizationId},${manager.projectId},${manager.principalId})`.execute(admin);
  assert.deepEqual(await readDeploymentAdmission(control, manager, id), { ...initial, can_manage: true });
  await assert.rejects(setDeploymentAdmission(control, { ...manager, projectId: randomUUID() }, id, drainKey, drain), { code: 'FORBIDDEN' });
  await assert.rejects(setDeploymentAdmission(control, manager, randomUUID(), drainKey, drain), { code: 'NOT_FOUND' });

  // Hold the manager's real transaction through the overlapping fresh submit.
  // Observe PostgreSQL waiting on this exact backend before committing the drain.
  const ready = Promise.withResolvers<number>();
  const release = Promise.withResolvers<void>();
  const transaction = admin.transaction().execute(async tx => {
    await sql`SET LOCAL ROLE harniqo_control`.execute(tx);
    await sql`SELECT set_config('app.organization_id',${manager.organizationId},true),
      set_config('app.principal_id',${manager.principalId},true)`.execute(tx);
    const result = await sql<{ pid: number; receipt: { revision: number } }>`SELECT pg_backend_pid() AS pid,
      harniqo.set_deployment_admission(${manager.projectId},${id},${drainKey},'draining',1) AS receipt`.execute(tx);
    assert.equal(result.rows[0]!.receipt.revision, 2);
    ready.resolve(result.rows[0]!.pid);
    await release.promise;
  });
  const holder = await Promise.race([ready.promise, transaction.then(() => { throw new Error('no drain lock'); })]);
  const denied = assert.rejects(freshSubmit(), { code: 'DEPLOYMENT_DRAINING' });
  try {
    const deadline = performance.now() + 3000;
    for (;;) {
      const { rows } = await sql`SELECT 1 FROM pg_stat_activity WHERE ${holder}::int = ANY(pg_blocking_pids(pid))`.execute(admin);
      if (rows.length) break;
      assert.ok(performance.now() < deadline, 'fresh command must contend on this admission');
      await delay(20);
    }
  } finally { release.resolve(); await transaction; }
  await denied;
  await replaySubmit();
  assert.ok(!(await listRunTargets(control, member)).some(target => target.id === id));
  const readable = (await listRunTargets(control, member, undefined, true)).find(target => target.id === id);
  assert.equal(readable?.can_submit, false);
  assert.equal(readable?.can_stop, true);
  await assert.rejects(setDeploymentAdmission(control, manager, id, drainKey, resume), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(setDeploymentAdmission(control, manager, id, randomUUID(), drain), { code: 'REVISION_CONFLICT' });
  const resumeKey = randomUUID();
  const restored = await Promise.all([resumeKey,resumeKey].map(key => setDeploymentAdmission(control, manager, id, key, resume)));
  assert.deepEqual(restored[0], { ...initial, revision: 3, can_manage: true });
  assert.deepEqual(restored[1], restored[0]);
  assert.deepEqual(await setDeploymentAdmission(control, manager, id, drainKey, drain),
    { deployment_id: id, mode: 'draining', revision: 2, can_manage: true });
  assert.deepEqual(await readDeploymentAdmission(control, member, id), { ...initial, revision: 3 });
  assert.ok((await listRunTargets(control, member)).some(target => target.id === id));
  assert.deepEqual((await sql`SELECT previous_mode, mode, revision::int FROM harniqo.deployment_admission_commands
    WHERE deployment_id=${id} ORDER BY revision`.execute(admin)).rows,
  [{previous_mode:'accepting',mode:'draining',revision:2}, {previous_mode:'draining',mode:'accepting',revision:3}]);
  await assert.rejects(sql`UPDATE harniqo.deployment_admissions SET mode='draining' WHERE deployment_id=${id}`.execute(control), { code: '42501' });
  await sql`UPDATE harniqo.project_memberships SET can_read=false,can_submit=false WHERE principal_id=${manager.principalId}`.execute(admin);
  await sql`UPDATE harniqo.project_memberships SET can_read=true,can_submit=true WHERE principal_id=${manager.principalId}`.execute(admin);
  await assert.rejects(setDeploymentAdmission(control, manager, id, drainKey, drain), { code: 'FORBIDDEN' });
}

export async function verifyAdmissionHttp(admin: Kysely<unknown>, manager: ProjectPrincipal, url: string,
  readerToken: string, managerToken: string, submit: () => Promise<Response>) {
  const request = (bearer: string, body?: object, key?: string) => fetch(url, {
    method: body ? 'PUT' : 'GET', signal: AbortSignal.timeout(3000),
    headers: { authorization: 'Bearer ' + bearer,
      ...(body && { 'content-type': 'application/json' }), ...(key && { 'idempotency-key': key }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const origin = new URL(url).origin;
  const projects = '/v1/workbench/deployment-projects';
  const directory = (project: string) => `/v1/organizations/${manager.organizationId}/projects/${project}/deployments`;
  const get = (path: string) => fetch(origin + path, {
    headers: { authorization: 'Bearer ' + managerToken }, signal: AbortSignal.timeout(3000),
  });
  const emptyProject = randomUUID();
  const drain = { mode: 'draining', expected_revision: 1 };
  const key = randomUUID();
  assert.partialDeepStrictEqual(await (await request(readerToken)).json(), { mode: 'accepting', revision: 1, can_manage: false });
  assert.equal((await request(readerToken, drain, key)).status, 403);
  assert.equal((await request(managerToken)).status, 404);
  assert.deepEqual(await (await get(projects)).json(), { projects: [], next_cursor: null });
  assert.equal((await get(directory(manager.projectId))).status, 403);
  await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=true
    WHERE (organization_id,project_id,principal_id)=(${manager.organizationId},${manager.projectId},${manager.principalId})`.execute(admin);
  try {
    await sql`INSERT INTO harniqo.project_memberships (organization_id,project_id,principal_id,can_read,can_submit,can_manage_deployments)
      VALUES (${manager.organizationId},${emptyProject},${manager.principalId},true,false,true)`.execute(admin);
    const ids = [manager.projectId, emptyProject].sort();
    const firstProjects = await get(projects + '?limit=1');
    assert.equal(firstProjects.status, 200);
    assert.deepEqual(await firstProjects.json(), {projects:[{organization_id:manager.organizationId,project_id:ids[0],can_manage:true}],next_cursor:ids[0]});
    assert.deepEqual(await (await get(projects + '?limit=1&cursor=' + ids[0])).json(),
      {projects:[{organization_id:manager.organizationId,project_id:ids[1],can_manage:true}],next_cursor:null});
    assert.deepEqual(await (await get(directory(emptyProject))).json(), {deployments:[],next_cursor:null});
    assert.equal((await get(projects + '?limit=51')).status, 400);
    assert.equal((await get(directory(manager.projectId) + '?cursor=invalid')).status, 400);
    assert.partialDeepStrictEqual(await (await request(managerToken)).json(), { can_manage: true });
    const drained = await request(managerToken, drain, key);
    assert.equal(drained.status, 200);
    const receipt = await drained.json();
    assert.partialDeepStrictEqual(receipt, { mode: 'draining', revision: 2, can_manage: true });
    assert.deepEqual(await (await get(directory(manager.projectId))).json(), {
      deployments:[{deployment_id:receipt.deployment_id,name:'Hermes fixture',mode:'draining',revision:2}],next_cursor:null,
    });
    const denied = await submit();
    assert.equal(denied.status, 409);
    assert.partialDeepStrictEqual(await denied.json(), { code: 'DEPLOYMENT_DRAINING' });
    const stale = await request(managerToken, drain, randomUUID());
    assert.equal(stale.status, 409);
    assert.partialDeepStrictEqual(await stale.json(), { code: 'REVISION_CONFLICT' });
    const restored = await request(managerToken, { mode: 'accepting', expected_revision: 2 }, randomUUID());
    assert.equal(restored.status, 200);
    assert.partialDeepStrictEqual(await restored.json(), { mode: 'accepting', revision: 3 });
    assert.deepEqual(await (await request(managerToken, drain, key)).json(), receipt);
    assert.partialDeepStrictEqual(await (await request(readerToken)).json(), { mode: 'accepting', revision: 3 });
  } finally {
    await sql`DELETE FROM harniqo.project_memberships
      WHERE (organization_id,project_id,principal_id)=(${manager.organizationId},${emptyProject},${manager.principalId})`.execute(admin);
    await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=false
      WHERE (organization_id,project_id,principal_id)=(${manager.organizationId},${manager.projectId},${manager.principalId})`.execute(admin);
  }
  assert.deepEqual(await (await get(projects)).json(), {projects:[],next_cursor:null});
  assert.equal((await get(directory(manager.projectId))).status, 403);
}
