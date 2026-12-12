import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DesktopWorkbench } from '../src/main/workbench';

const org = randomUUID();
const [first, second] = [randomUUID(), randomUUID()].sort() as [string, string];
const [firstDeployment, secondDeployment] = [randomUUID(), randomUUID()].sort() as [string, string];
const projectRow = (project_id: string) => ({ project_id, organization_id: org, can_manage: true });
const deploymentRow = (deployment_id: string) => ({ deployment_id, name: 'Hermes', mode: 'accepting', revision: 1 });
const projectPath = (id: string) => `/v1/organizations/${org}/projects/${id}/deployments`;
const projectsPath = '/v1/workbench/deployment-projects';
const catalog = (items: object[], next: string | null = null) => Response.json({ projects: items, next_cursor: next });
const deployments = (items: object[], next: string | null = null) => Response.json({ deployments: items, next_cursor: next });

function fixture(serve: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  return new DesktopWorkbench('https://business.invalid', 'member-token', Date.now() + 60000, async (input, init = {}) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://business.invalid');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer member-token');
    assert.equal(init.redirect, 'error');
    if (url.pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: first,
      selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    if (url.pathname === projectsPath || url.pathname.endsWith('/deployments')) assert.equal(url.searchParams.get('limit'), '20');
    return serve(url, init);
  }, { sourceCommit: 'a'.repeat(40), appVersion: '0.1.0' });
}

test('management-only account discovers projects and can drain/resume a trusted deployment without acquiring session or submit permission', async () => {
  let mode = 'accepting', revision = 1;
  const mutates: string[] = [];
  const client = fixture((url, init) => {
    if (url.pathname === projectsPath) return catalog([projectRow(first)]);
    if (url.pathname === projectPath(first)) return deployments([deploymentRow(firstDeployment)]);
    assert.equal(url.pathname, projectPath(first) + '/' + firstDeployment + '/admission');
    if (init.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      assert.equal(body.expected_revision, revision);
      assert.ok(new Headers(init.headers).has('idempotency-key'));
      mode = body.mode;
      revision++;
      mutates.push(mode);
    }
    return Response.json({ deployment_id: firstDeployment, mode, revision, can_manage: true });
  });
  assert.deepEqual(await client.projectDeployments(first, undefined), { ok: false, error: 'access_denied' });
  assert.deepEqual(await client.managementProjects(undefined), { ok: true, projects: [first], nextCursor: null });
  assert.deepEqual(await client.readAdmission(firstDeployment, first), { ok: false, error: 'access_denied' });
  assert.ok((await client.projectDeployments(first, undefined)).ok);
  assert.deepEqual(await client.readAdmission(firstDeployment, second), { ok: false, error: 'access_denied' });
  assert.deepEqual(await client.setAdmission(firstDeployment, 'draining', 1, randomUUID(), first), { ok: false, error: 'access_denied' });
  assert.ok((await client.readAdmission(firstDeployment, first)).ok);
  for (const mode of ['draining', 'accepting']) assert.ok((await client.setAdmission(firstDeployment, mode, revision, randomUUID(), first)).ok);
  assert.deepEqual(mutates, ['draining', 'accepting']);
  assert.deepEqual(await client.readAdmission(firstDeployment), { ok: false, error: 'deployment_changed' });
  assert.deepEqual(await client.start(firstDeployment, 'run', randomUUID()), { ok: false, error: 'deployment_changed' });
  assert.deepEqual(await client.history(firstDeployment, undefined), { ok: false, error: 'deployment_changed' });
  client.close();
});

test('changing project/page drops old grants, late responses stay discarded, revocation clears the current management scope', async () => {
  let resolveOld!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { resolveOld = resolve; });
  let deny = false;
  const client = fixture(url => {
    if (url.pathname === projectsPath) return url.searchParams.get('cursor') === first
      ? catalog([projectRow(second)]) : catalog([projectRow(first)], first);
    if (url.pathname === projectPath(first)) return old;
    if (url.pathname === projectPath(second)) return url.searchParams.has('cursor')
      ? deployments([deploymentRow(secondDeployment)]) : deployments([deploymentRow(firstDeployment)], firstDeployment);
    assert.ok(url.pathname.startsWith(projectPath(second)));
    if (deny) return new Response(null, { status: 403 });
    return Response.json({ deployment_id: firstDeployment, mode: 'accepting', revision: 3, can_manage: true });
  });
  await client.managementProjects(undefined);
  const late = client.projectDeployments(first, undefined);
  assert.ok((await client.managementProjects(first)).ok);
  assert.ok((await client.projectDeployments(second, undefined)).ok);
  resolveOld(deployments([deploymentRow(firstDeployment)]));
  assert.deepEqual(await late, { ok: false, error: 'deployment_changed' });
  assert.deepEqual(await client.readAdmission(firstDeployment, first), { ok: false, error: 'access_denied' });
  assert.ok((await client.readAdmission(firstDeployment, second)).ok);
  await client.projectDeployments(second, firstDeployment);
  assert.deepEqual(await client.setAdmission(firstDeployment, 'draining', 3, randomUUID(), second), { ok: false, error: 'access_denied' });
  deny = true;
  assert.deepEqual(await client.readAdmission(secondDeployment, second), { ok: false, error: 'access_denied' });
  assert.deepEqual(await client.projectDeployments(second, undefined), { ok: false, error: 'access_denied' });
  client.close();
});

test('rejects mixed organizations, duplicate projects, oversized/unordered pages and accounts without management projects', async () => {
  let response = () => new Response(null, { status: 404 });
  const client = fixture(() => response());
  assert.deepEqual(await client.managementProjects(undefined), { ok: false, error: 'management_unavailable' });
  response = () => catalog([]);
  assert.deepEqual(await client.managementProjects(undefined), { ok: true, projects: [], nextCursor: null });
  for (const rows of [
    [projectRow(first), { ...projectRow(second), organization_id: randomUUID() }], [projectRow(first), projectRow(first)],
    [projectRow(second), projectRow(first)], [{ ...projectRow(first), can_manage: false }], Array(21).fill(projectRow(first)),
  ]) {
    response = () => catalog(rows);
    assert.deepEqual(await client.managementProjects(undefined), { ok: false, error: 'invalid_workbench_response' });
  }
  assert.deepEqual(await client.managementProjects('../forbidden'), { ok: false, error: 'invalid_workbench_input' });
  client.close();
});
