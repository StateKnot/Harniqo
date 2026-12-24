import { platformBuild } from './platform-fixture';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DesktopWorkbench } from '../src/main/workbench';

const organization = randomUUID(), project = randomUUID(), deployment = randomUUID(), session = randomUUID(), revision = randomUUID();
const scoped = `/v1/organizations/${organization}/projects/${project}`;
const path = `${scoped}/deployments/${deployment}/admission`;
const target = { id: deployment, name: 'Hermes', harness: 'hermes', organization_id: organization, project_id: project,
  session_id: session, configuration_revision_id: revision, deployment_revision_id: revision, input_snapshot_id: revision,
  budget_policy_id: revision };
function policy(mode: 'draining' | 'accepting', revision: number, canManage = true) {
  return { deployment_id: deployment, mode, revision, can_manage: canManage };
}
async function fixture(serve: (url: URL, init: RequestInit) => Response | Promise<Response>, available = () => true) {
  const client = new DesktopWorkbench('https://control.invalid', 'token', Date.now() + 60000, async (input, init = {}) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://control.invalid');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer token');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    if (url.pathname === '/v1/handshakes') return Response.json({ platform_id: organization, platform_epoch: revision,
      ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [{
      ...target, can_submit: available(), can_stop: true, can_upload: available(),
    }] });
    return serve(url, init);
  }, { appVersion: '0.1.0', sourceCommit: 'a'.repeat(40) });
  assert.ok((await client.list()).ok);
  return client;
}

test('known deployment, observed management permission, revision and idempotency key fence each change', async () => {
  const key = randomUUID();
  let reads = 0, writes = 0;
  let manage = false, lost = true;
  const client = await fixture((url, init) => {
    assert.equal(url.pathname, path);
    assert.equal(url.search, '');
    if (init.method !== 'PUT') { reads++; return Response.json(policy('accepting', 7, manage)); }
    writes++;
    assert.deepEqual(JSON.parse(String(init.body)), { mode: 'draining', expected_revision: 7 });
    assert.equal(new Headers(init.headers).get('idempotency-key'), key);
    if (lost) { lost = false; throw new TypeError('response lost'); }
    return Response.json(policy('draining', 8));
  });
  assert.deepEqual(await client.readAdmission(randomUUID()), { ok: false, error: 'deployment_changed' });
  assert.deepEqual(await client.readAdmission('../deployments/unlisted'), { ok: false, error: 'invalid_workbench_input' });
  assert.deepEqual(await client.setAdmission(deployment, 'draining', 7, key), { ok: false, error: 'access_denied' });
  assert.equal((await client.readAdmission(deployment)).ok, true);
  assert.deepEqual(await client.setAdmission(deployment, 'draining', 7, key), { ok: false, error: 'access_denied' });
  assert.equal(writes, 0);
  manage = true;
  assert.deepEqual(await client.readAdmission(deployment), { ok: true, admission: { id: deployment, mode: 'accepting', revision: 7, canManage: true } });
  assert.deepEqual(await client.setAdmission(deployment, 'draining', 7, key), { ok: false, error: 'business_unavailable' });
  assert.deepEqual(await client.setAdmission(deployment, 'draining', 7, key),
    { ok: true, admission: { id: deployment, mode: 'draining', revision: 8, canManage: true } });
  assert.equal(reads, 2);
  assert.equal(writes, 2);
  client.close();
});

test('conflict is explicit, drain blocks fresh submit and resume respects effective readiness and stop access', async () => {
  let mode: 'accepting' | 'draining' = 'accepting';
  let version = 2;
  let ready = true;
  const client = await fixture((url, init) => {
    if (url.pathname === `${scoped}/sessions/${session}/runs`) {
      if (init.method === 'POST') return Response.json({ code: 'DEPLOYMENT_DRAINING' }, { status: 409 });
      return Response.json({ runs: [], next_cursor: null });
    }
    assert.equal(url.pathname, path);
    if (init.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      if (body.expected_revision !== version) return Response.json({ code: 'REVISION_CONFLICT' }, { status: 409 });
      mode = body.mode; version++;
    }
    return Response.json(policy(mode, version));
  }, () => mode === 'accepting' && ready);
  assert.ok((await client.readAdmission(deployment)).ok);
  assert.deepEqual(await client.setAdmission(deployment, 'draining', 1, randomUUID()), { ok: false, error: 'admission_revision_changed' });
  assert.ok((await client.setAdmission(deployment, 'draining', 2, randomUUID())).ok);
  assert.deepEqual(await client.start(deployment, '指令', randomUUID()), { ok: false, error: 'deployment_draining' });
  let listed = await client.list();
  assert.ok(listed.ok);
  assert.equal(listed.deployments[0]?.canSubmit, false);
  assert.equal(listed.deployments[0]?.canStop, true);
  assert.ok((await client.history(deployment, undefined)).ok);
  ready = false;
  assert.ok((await client.setAdmission(deployment, 'accepting', 3, randomUUID())).ok);
  listed = await client.list();
  assert.ok(listed.ok);
  assert.equal(listed.deployments[0]?.canSubmit, false);
  ready = true;
  listed = await client.list();
  assert.ok(listed.ok && listed.deployments[0]?.canSubmit);
  client.close();
});

test('platform drain reports a definite refusal without retrying a new instruction', async () => {
  let received = 0;
  const client = await fixture((url, init) => {
    assert.equal(url.pathname, scoped + '/sessions/' + session + '/runs');
    if (init.method !== 'POST') return Response.json({ runs: [], next_cursor: null });
    received++;
    return Response.json({ code: 'PLATFORM_DRAINING' }, { status: 409 });
  });
  assert.deepEqual(await client.start(deployment, '新指令', randomUUID()), { ok:false, error:'platform_draining' });
  assert.equal(received, 1);
});

test('older servers and revoked access keep the normal workbench usable, and mismatched write receipts fail closed', async () => {
  let response = () => new Response('route unavailable', { status: 404 });
  const client = await fixture((url, init) => {
    if (url.pathname === `${scoped}/sessions/${session}/runs`) return Response.json({ runs: [], next_cursor: null });
    assert.equal(url.pathname, path);
    if (init.method === 'PUT') return Response.json({ ...policy('draining', 10), deployment_id: randomUUID() });
    return response();
  });
  assert.deepEqual(await client.readAdmission(deployment), { ok: false, error: 'admission_unavailable' });
  assert.ok((await client.history(deployment, undefined)).ok);
  response = () => Response.json(policy('accepting', 9));
  assert.ok((await client.readAdmission(deployment)).ok);
  assert.deepEqual(await client.setAdmission(deployment, 'draining', 9, randomUUID()), { ok: false, error: 'invalid_workbench_response' });
  response = () => new Response(null, { status: 403 });
  assert.deepEqual(await client.readAdmission(deployment), { ok: false, error: 'access_denied' });
  assert.deepEqual(await client.setAdmission(deployment, 'draining', 9, randomUUID()), { ok: false, error: 'access_denied' });
  assert.ok((await client.history(deployment, undefined)).ok);
  client.close();
});

test('a newer desktop reads the prior patch and refuses to write after a minimum or epoch change', async () => {
  for (const reason of ['version_incompatible','platform_changed']) {
    let handshakes = 0, writes = 0;
    const client = new DesktopWorkbench('https://control.invalid','token',Date.now()+60000,async (input,init={}) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/handshakes') {
        assert.equal(JSON.parse(String(init.body)).software_version,'0.1.2');
        const changed = handshakes++ > 0;
        return Response.json({...platformBuild, platform_id:organization,
          platform_epoch:changed && reason==='platform_changed' ? randomUUID() : revision,
          selected_contract_version:'0.1.0', supported_contract_versions:['0.1.0'],
          minimum_component_versions:{...platformBuild.minimum_component_versions,
            desktop:changed && reason==='version_incompatible' ? '0.1.10' : '0.1.0'}});
      }
      if (url.pathname==='/v1/workbench/deployments') return Response.json({deployments:[target]});
      if (init.method==='PUT') writes++;
      return Response.json(policy('accepting',7));
    },{appVersion:'0.1.2',sourceCommit:'a'.repeat(40)});
    assert.ok((await client.list()).ok);
    assert.ok((await client.readAdmission(deployment)).ok);
    assert.deepEqual(await client.setAdmission(deployment,'draining',7,randomUUID()),{ok:false,error:reason});
    assert.equal(writes,0);
    client.close();
  }
});
