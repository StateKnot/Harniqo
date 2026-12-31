import { platformBuild } from './platform-fixture';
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
      ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    if (url.pathname === projectsPath || (url.pathname.endsWith('/deployments') && init.method!=='POST')) assert.equal(url.searchParams.get('limit'), '20');
    return serve(url, init);
  }, { sourceCommit: 'a'.repeat(40), appVersion: '0.1.0' });
}

test('rollouts keep the exact managed scope, command and receipt identities', async () => {
  const command = { action:'start', expected_revision:3, option_id:randomUUID() };
  const key = randomUUID();
  const job = {id:randomUUID(), state:'draining', option_id:command.option_id, configuration_sha256:'b'.repeat(64),
    source_revision_id:randomUUID(), target_revision_id:null, rollback_revision_id:null, members:1,
    ready_members:0, requires_data_check:true, data_checked:false};
  const rollout = {deployment_id:firstDeployment, job};
  let calls = 0;
  const client = fixture((url, init) => {
    if (url.pathname === projectsPath) return catalog([projectRow(first)]);
    if (url.pathname === projectPath(first)) return deployments([deploymentRow(firstDeployment)]);
    assert.equal(url.pathname, projectPath(first) + '/' + firstDeployment + '/configuration/rollouts');
    calls++;
    if (init.method === 'POST') {
      assert.deepEqual(JSON.parse(String(init.body)),command);
      assert.equal(new Headers(init.headers).get('idempotency-key'),key);
    }
    return Response.json(rollout);
  });
  await client.managementProjects(undefined);
  await client.projectDeployments(first,undefined);
  assert.deepEqual(await client.deploymentRollout(second,firstDeployment),{ok:false,error:'access_denied'});
  assert.deepEqual(await client.deploymentRollout(first,firstDeployment,{...command,force:true},key),{ok:false,error:'invalid_workbench_input'});
  assert.equal(calls,0);
  assert.deepEqual(await client.deploymentRollout(first,firstDeployment,command,key),{ok:true,rollout});
  assert.deepEqual(await client.deploymentRollout(first,firstDeployment),{ok:true,rollout});
  job.ready_members=2;
  assert.deepEqual(await client.deploymentRollout(first,firstDeployment),{ok:false,error:'invalid_workbench_response'});
  client.close();
});

test('recovery requires both revisions and an exact superseded rollout ID in the receipt', async () => {
  const action = {action:'recover', expected_state:'preparing', job_id:randomUUID(),
    source_revision_id:randomUUID(), target_revision_id:randomUUID()};
  const job = {id:randomUUID(), state:'draining', recovery_of:action.job_id,
    source_revision_id:action.target_revision_id, rollback_revision_id:action.source_revision_id,
    option_id:randomUUID(), configuration_sha256:'c'.repeat(64), target_revision_id:null,
    members:2, ready_members:0, requires_data_check:false, data_checked:false};
  let patch = {};
  const client = fixture((url, init) => {
    if (url.pathname === projectsPath) return catalog([projectRow(first)]);
    if (url.pathname === projectPath(first)) return deployments([deploymentRow(firstDeployment)]);
    assert.deepEqual(JSON.parse(String(init.body)),action);
    return Response.json({deployment_id:firstDeployment,job:{...job,...patch}});
  });
  await client.managementProjects(undefined);
  await client.projectDeployments(first,undefined);
  assert.deepEqual(await client.deploymentRollout(first,firstDeployment,action,randomUUID()),{
    ok:true,rollout:{deployment_id:firstDeployment,job}});
  for (patch of [{recovery_of:randomUUID()}, {id:action.job_id}, {source_revision_id:randomUUID()},
    {rollback_revision_id:randomUUID()}, {rollback_revision_id:null}]) {
    assert.deepEqual(await client.deploymentRollout(first,firstDeployment,action,randomUUID()),
      {ok:false,error:'invalid_workbench_response'});
  }
  client.close();
});

test('only a project manager can confirm a specific offered release, with no host or service secrets', async () => {
  const release=randomUUID(),key=randomUUID();
  const pending={...deploymentRow(firstDeployment),mode:'draining',connection_pending:true,revision:2};
  let writes=0;
  const client=fixture((url,init)=>{
    if(url.pathname===projectsPath) return catalog([projectRow(first)]);
    if(url.pathname===projectPath(first)) return deployments([pending]);
    const path=projectPath(first)+'/'+firstDeployment;
    if(url.pathname===path+'/lifecycle') {
      assert.equal(url.search,'?include_connection=true');
      return Response.json({deployment_id:firstDeployment,kind:'external',mode:'draining',revision:2,
        deployment_revision_id:randomUUID(),external_release_id:release,enabled_targets:1,ready_targets:1,
        active_runs:0,unreleased_attempts:0,checked_at:'2026-12-21T08:10:00.123456Z',connection:{
          pending:true,assigned_to_me:true,harness:'plugin-two',harness_version:'2',adapter_version:'1',
          license:'MIT',image_digest:'sha256:'+'a'.repeat(64),stage:'preview',missing:[],status:'ready'}});
    }
    assert.equal(url.pathname,path+'/admission');
    if(init.method==='PUT'){
      writes++;
      assert.equal(new Headers(init.headers).get('idempotency-key'),key);
      assert.deepEqual(JSON.parse(String(init.body)),{mode:'accepting',expected_revision:2,connect_release_id:release});
      return Response.json({deployment_id:firstDeployment,mode:'accepting',revision:3,can_manage:true});
    }
    return Response.json({...pending,can_manage:true});
  });
  await client.managementProjects(undefined);
  const page=await client.projectDeployments(first,undefined);
  assert.ok(page.ok && page.deployments[0]?.connectionPending);
  const policy=await client.readAdmission(firstDeployment,first);
  assert.ok(policy.ok && policy.admission.connectionPending);
  const status=await client.deploymentLifecycle(first,firstDeployment);
  assert.ok(status.ok && status.lifecycle.connection?.assigned_to_me);
  for (const invalid of [null,{},'https://example.invalid']) {
    assert.deepEqual(await client.setAdmission(firstDeployment,'accepting',2,key,first,invalid),{ok:false,error:'invalid_workbench_input'});
  }
  assert.equal((await client.setAdmission(firstDeployment,'draining',2,key,first,release)).ok,false);
  assert.equal((await client.setAdmission(firstDeployment,'accepting',2,key,undefined,release)).ok,false);
  assert.equal(writes,0);
  assert.equal((await client.setAdmission(firstDeployment,'accepting',2,key,first,release)).ok,true);
  assert.equal(writes,1);
  client.close();
});

test('deployment status is manager scoped and rejects mismatched pins, counts and private fields', async () => {
  const good = { ...deploymentRow(firstDeployment), kind: 'external', deployment_revision_id: randomUUID(),
    external_release_id: randomUUID(), active_runs: 0, unreleased_attempts: 1, enabled_targets: 1, ready_targets: 0,
    checked_at: '2026-12-21T08:10:00.123456Z' };
  const { name, ...lifecycle } = good;
  let patch = {};
  const client = fixture(url => {
    if (url.pathname === projectsPath) return catalog([projectRow(first)]);
    if (url.pathname === projectPath(first)) return deployments([deploymentRow(firstDeployment)]);
    assert.equal(url.pathname, projectPath(first) + '/' + firstDeployment + '/lifecycle');
    return Response.json({ ...lifecycle, ...patch });
  });
  await client.managementProjects(undefined);
  await client.projectDeployments(first, undefined);
  assert.deepEqual(await client.deploymentLifecycle(second, firstDeployment), { ok: false, error: 'access_denied' });
  assert.deepEqual(await client.deploymentLifecycle(first, firstDeployment), { ok: true, lifecycle });
  for (patch of [{ deployment_id: secondDeployment }, { external_release_id: null }, { kind: 'managed' },
    { ready_targets: 2 }, { active_runs: -1 }, { credential: 'private' }]) {
    assert.deepEqual(await client.deploymentLifecycle(first, firstDeployment), { ok: false, error: 'invalid_workbench_response' });
  }
  client.close();
});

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

const option = {
  memory_policy:'workspace',
  skills:[{name:'outline',version:'1.0.0',sha256:'e'.repeat(64)}],
  tool_policy:{ read_inputs:true, write_output:'approval', clarify:false },
  option_id: randomUUID(), execution_target_id: randomUUID(), harness_release_id: randomUUID(),
  adapter_release_id: randomUUID(), image_digest: 'sha256:' + 'a'.repeat(64), model: 'example/model:1',
  endpoint_ref: randomUUID(), secret_ref: randomUUID(), budget_policy_id: randomUUID(),
  limits: { vcpus: 2, memory_mib: 2048, disk_mib: 8192, wall_time_seconds: 600, max_output_bytes: 65536 },
};
const emptyConfiguration = { deployment_id: firstDeployment, draft: null, revision: 0, published: null, binding_status: 'unpublished' };
function configuredManager(serve: (path: string, init: RequestInit, query: URLSearchParams) => Response | Promise<Response>) {
  return fixture((url, init) => {
    if (url.pathname === projectsPath) return catalog([projectRow(first)]);
    if (url.pathname === projectPath(first)) return deployments([deploymentRow(firstDeployment)]);
    const root = projectPath(first) + '/' + firstDeployment + '/configuration';
    assert.ok(url.pathname === root || url.pathname.startsWith(root + '/'));
    return serve(url.pathname.slice(root.length), init, url.searchParams);
  });
}
async function selectManagementPage(client: DesktopWorkbench) {
  assert.ok((await client.managementProjects(undefined)).ok);
  assert.ok((await client.projectDeployments(first, undefined)).ok);
}

test('manager can select an approved option and publish without a personal session; replayed receipt and current binding remain distinct', async () => {
  const draftKey = randomUUID(), publishKey = randomUUID();
  const draft = { ...emptyConfiguration, revision: 1, draft: option };
  const published = { ...draft, revision: 2, binding_status: 'awaiting_binding', published: {
    option, configuration_revision_id: randomUUID(), deployment_revision_id: randomUUID(), configuration_sha256: '7'.repeat(64),
  } };
  let state: object = emptyConfiguration;
  const client = configuredManager((path, init, query) => {
    if (path === '') return Response.json(state);
    if (path === '/options') {
      assert.equal(query.get('limit'), '20');
      if (query.has('cursor')) {
        assert.equal(query.get('cursor'), option.option_id);
        return Response.json({ options: [], next_cursor: null });
      }
      return Response.json({ options: [{ ...option, credential: 'must-not-leave-the-main-process' }], next_cursor: option.option_id });
    }
    if (path === '/draft') {
      assert.equal(init.method, 'PUT');
      assert.equal(new Headers(init.headers).get('idempotency-key'), draftKey);
      assert.deepEqual(JSON.parse(String(init.body)), { expected_revision: 0, option_id: option.option_id });
      if (state === emptyConfiguration) state = draft;
      return Response.json(draft);
    }
    assert.equal(path, '/revisions');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('idempotency-key'), publishKey);
    assert.deepEqual(JSON.parse(String(init.body)), { expected_revision: 1 });
    state = published;
    return Response.json(published);
  });
  assert.deepEqual(await client.readConfiguration(first, firstDeployment), { ok: false, error: 'access_denied' });
  await selectManagementPage(client);
  assert.deepEqual(await client.readConfiguration(first, firstDeployment), { ok: true, configuration: emptyConfiguration });
  assert.deepEqual(await client.configurationOptions(first, firstDeployment), { ok: true, options: [option], nextCursor: option.option_id });
  assert.deepEqual(await client.configurationOptions(first, firstDeployment, option.option_id), { ok: true, options: [], nextCursor: null });
  assert.deepEqual(await client.saveConfigurationDraft(first, firstDeployment, option.option_id, 0, draftKey), { ok: true, configuration: draft });
  assert.deepEqual(await client.publishConfiguration(first, firstDeployment, 1, publishKey), { ok: true, configuration: published });
  state = { ...published, binding_status: 'ready' };
  assert.deepEqual(await client.saveConfigurationDraft(first, firstDeployment, option.option_id, 0, draftKey), { ok: true, configuration: draft });
  assert.deepEqual(await client.readConfiguration(first, firstDeployment), { ok: true, configuration: state });
  client.close();
});

test('configuration rejects cross-scope requests, malformed choices and inconsistent binding status, tolerates older servers and revokes denied access', async () => {
  let next = () => Response.json(emptyConfiguration);
  let calls = 0;
  const client = configuredManager(() => { calls++; return next(); });
  await selectManagementPage(client);
  assert.deepEqual(await client.configurationOptions(second, firstDeployment), { ok: false, error: 'access_denied' });
  assert.deepEqual(await client.readConfiguration(undefined, firstDeployment), { ok: false, error: 'invalid_workbench_input' });
  assert.deepEqual(await client.saveConfigurationDraft(first, firstDeployment, 'https://other.invalid', 0, randomUUID()), { ok: false, error: 'invalid_workbench_input' });
  assert.deepEqual(await client.publishConfiguration(first, firstDeployment, -1, randomUUID()), { ok: false, error: 'invalid_workbench_input' });
  assert.deepEqual(await client.configurationOptions(first, firstDeployment, 'untrusted'), { ok: false, error: 'invalid_workbench_input' });
  assert.equal(calls, 0);
  for (const changed of [{ secret_ref: 'secret-value' }, { endpoint_ref: 'https://other.invalid' }, { model: 'https://other.invalid' },
    { memory_policy:'global' }, { memory_policy:null },
    { skills:[...option.skills,...option.skills] }, { skills:[{...option.skills[0],content:'forbidden'}] },
    { skills:[{...option.skills[0],name:'../unsafe'}] }, { tool_policy:{ ...option.tool_policy, write_output:'automatic' } }, { tool_policy:{ ...option.tool_policy, shell:true } },
    { limits: { ...option.limits, memory_mib: 1 } }, { image_digest: 'latest' }]) {
    next = () => Response.json({ options: [{ ...option, ...changed }], next_cursor: null });
    assert.deepEqual(await client.configurationOptions(first, firstDeployment), { ok: false, error: 'invalid_workbench_response' });
  }
  next = () => Response.json({ ...emptyConfiguration, binding_status: 'ready' });
  assert.deepEqual(await client.readConfiguration(first, firstDeployment), { ok: false, error: 'invalid_workbench_response' });
  next = () => Response.json({ ...emptyConfiguration, deployment_id: secondDeployment });
  assert.deepEqual(await client.readConfiguration(first, firstDeployment), { ok: false, error: 'invalid_workbench_response' });
  next = () => new Response(null, { status: 404 });
  assert.deepEqual(await client.readConfiguration(first, firstDeployment), { ok: false, error: 'configuration_unavailable' });
  for (const [code, error] of [['REVISION_CONFLICT', 'configuration_revision_changed'], ['CONFIGURATION_UNAVAILABLE', 'configuration_option_unavailable']]) {
    next = () => Response.json({ code }, { status: 409 });
    assert.deepEqual(await client.publishConfiguration(first, firstDeployment, 1, randomUUID()), { ok: false, error });
  }
  next = () => new Response(null, { status: 403 });
  assert.deepEqual(await client.readConfiguration(first, firstDeployment), { ok: false, error: 'access_denied' });
  const afterRevocation = calls;
  assert.deepEqual(await client.configurationOptions(first, firstDeployment), { ok: false, error: 'access_denied' });
  assert.equal(calls, afterRevocation);
  client.close();
});

test('preparation commands use scoped management, explicit revisions and safe identities', async () => {
  const memberId = randomUUID();
  const preparationId = randomUUID();
  const revisionId = randomUUID();
  const receipt = { principal_id: memberId, preparation_id: preparationId, deployment_revision_id: revisionId,
    runtime_instance_id: randomUUID(), revision: 1, state: 'queued', diagnostic_code: null };
  const key = randomUUID();
  const base = projectPath(first) + '/' + firstDeployment;
  let denied = false;
  let missing = false;
  let calls = 0;
  let invalid = false;
  const manager = fixture((url, init) => {
    if (url.pathname === projectsPath) return catalog([projectRow(first)]);
    if (url.pathname === projectPath(first)) return deployments([deploymentRow(firstDeployment)]);
    calls++;
    if (denied) return new Response(null, { status: 403 });
    if (missing) return new Response(null, { status: 404 });
    if (url.pathname === base + '/preparation-members') {
      assert.equal(url.searchParams.get('limit'), '20');
      return Response.json({ members: [{ principal_id: memberId }], next_cursor: null });
    }
    if (init.method === 'POST') {
      assert.equal(new Headers(init.headers).get('idempotency-key'), key);
      if (url.pathname === base + '/preparations') assert.deepEqual(JSON.parse(String(init.body)), { principal_id: memberId, deployment_revision_id: revisionId });
      else {
        assert.equal(url.pathname, base + '/preparations/' + preparationId + '/cleanup');
        assert.deepEqual(JSON.parse(String(init.body)), { expected_revision: 1 });
        return Response.json({code:'REVISION_CONFLICT'}, {status:409});
      }
    }
    if (url.pathname === base + '/preparations' && !init.method) return Response.json({preparations:[receipt], next_cursor:null});
    return Response.json(invalid ? { ...receipt, diagnostic_code: 'private server message' } : { ...receipt, operator_path: 'private' });
  });
  assert.deepEqual(await manager.preparationMembers(first,firstDeployment), {ok:false,error:'access_denied'});
  await selectManagementPage(manager);
  assert.deepEqual(await manager.preparationMembers(first,firstDeployment), {ok:true,members:[memberId],nextCursor:null});
  assert.deepEqual(await manager.preparations(first,firstDeployment), {ok:true,preparations:[receipt],nextCursor:null});
  assert.deepEqual(await manager.startPreparation(first,firstDeployment,memberId,revisionId,key), {ok:true,preparation:receipt});
  assert.deepEqual(await manager.readPreparation(first,firstDeployment,preparationId), {ok:true,preparation:receipt});
  assert.deepEqual(await manager.readPreparation(first,firstDeployment,randomUUID()), {ok:false,error:'invalid_workbench_response'});
  assert.deepEqual(await manager.changePreparation(first,firstDeployment,preparationId,'cleanup',1,key), {ok:false,error:'preparation_conflict'});
  assert.deepEqual(await manager.changePreparation(first,firstDeployment,preparationId,'unsafe',1,key), {ok:false,error:'invalid_workbench_input'});
  invalid = true;
  assert.deepEqual(await manager.readPreparation(first,firstDeployment,preparationId), {ok:false,error:'invalid_workbench_response'});
  missing = true;
  assert.deepEqual(await manager.preparations(first,firstDeployment), {ok:false,error:'preparation_unavailable'});
  denied = true;
  assert.deepEqual(await manager.preparations(first,firstDeployment), {ok:false,error:'access_denied'});
  const before = calls;
  assert.deepEqual(await manager.startPreparation(first,firstDeployment,memberId,revisionId,key), {ok:false,error:'access_denied'});
  assert.equal(calls,before);
  manager.close();
});

test('empty project creation checks current page, validates the receipt and explicitly grants first access',async()=>{
  const key=randomUUID(), grantKey=randomUUID(), member=randomUUID(), revision=randomUUID();
  const path=projectPath(first);
  let posts=0;
  const client=fixture((url,init)=>{
    if (url.pathname===projectsPath) return catalog([projectRow(first)]);
    if (url.pathname===path) {
      if (init.method!=='POST') return deployments([]);
      posts++;
      assert.equal(new Headers(init.headers).get('idempotency-key'),key);
      assert.deepEqual(JSON.parse(String(init.body)),{name:'研发助手'});
      return Response.json({name:posts===1?'wrong':'研发助手',deployment_id:firstDeployment});
    }
    assert.equal(url.pathname,path+'/'+firstDeployment+'/first-preparations');
    if (init.method!=='POST') return Response.json({members:[{principal_id:member}],next_cursor:null});
    assert.equal(new Headers(init.headers).get('idempotency-key'),grantKey);
    assert.deepEqual(JSON.parse(String(init.body)),{principal_id:member,deployment_revision_id:revision});
    return Response.json({principal_id:member,deployment_revision_id:revision,preparation_id:randomUUID(),
      runtime_instance_id:randomUUID(),revision:1,state:'queued',diagnostic_code:null});
  });
  const create=()=>client.createProjectDeployment(first,'研发助手',key);
  assert.deepEqual(await create(),{ok:false,error:'access_denied'});
  await selectManagementPage(client);
  assert.deepEqual(await client.createProjectDeployment(second,'研发助手',key),{ok:false,error:'access_denied'});
  for (const name of [' ','a\nb','\u200fteam','x'.repeat(129)])
    assert.deepEqual(await client.createProjectDeployment(first,name,key),{ok:false,error:'invalid_workbench_input'});
  assert.deepEqual(await create(),{ok:false,error:'invalid_workbench_response'});
  assert.deepEqual(await client.preparationMembers(first,firstDeployment,undefined,true),{ok:false,error:'access_denied'});
  assert.deepEqual(await create(),{ok:true,deployment:{id:firstDeployment,name:'研发助手'}});
  assert.deepEqual(await client.preparationMembers(first,firstDeployment,undefined,true),{ok:true,members:[member],nextCursor:null});
  assert.deepEqual(await client.startPreparation(first,firstDeployment,member,revision,grantKey,'true'),{ok:false,error:'invalid_workbench_input'});
  const result=await client.startPreparation(first,firstDeployment,member,revision,grantKey,true);
  assert.ok(result.ok);
  assert.equal(result.preparation.state,'queued');
  assert.equal(posts,2);
});

test('configuration history pins the deployment, filters raw data and rejects stale or mismatched retirements', async () => {
  const publication = { option, configuration_revision_id: randomUUID(), deployment_revision_id: randomUUID(), configuration_sha256:'d'.repeat(64) };
  const old = { ...publication, published_by: randomUUID(), published_at:'2026-12-20T10:11:12.123456Z', retirement:null };
  const key=randomUUID();
  let foreign=true, stale=true;
  const client=configuredManager((path, init, query)=>{
    if (path==='/revisions') {
      assert.equal(query.get('limit'),'20');
      return Response.json({deployment_id:foreign ? randomUUID() : firstDeployment,
        revisions:[{...old,credential:'private'}],next_cursor:old.deployment_revision_id});
    }
    assert.equal(path,'/retirements');
    assert.equal(init.method,'POST');
    assert.deepEqual(JSON.parse(String(init.body)),{option_id:option.option_id,expected_revision:4});
    assert.equal(new Headers(init.headers).get('idempotency-key'),key);
    const latest={...publication,option:{...option,option_id:randomUUID()},deployment_revision_id:randomUUID()};
    return Response.json({...emptyConfiguration,revision:stale?4:5,binding_status:'ready',published:latest});
  });
  assert.deepEqual(await client.configurationHistory(first,firstDeployment),{ok:false,error:'access_denied'});
  await selectManagementPage(client);
  assert.deepEqual(await client.configurationHistory(first,firstDeployment),{ok:false,error:'invalid_workbench_response'});
  foreign=false;
  assert.deepEqual(await client.configurationHistory(first,firstDeployment),{ok:true,revisions:[old],nextCursor:old.deployment_revision_id});
  assert.deepEqual(await client.configurationHistory(first,firstDeployment,old.deployment_revision_id),{ok:false,error:'invalid_workbench_response'});
  assert.deepEqual(await client.retireConfiguration(first,firstDeployment,'bad',4,key),{ok:false,error:'invalid_workbench_input'});
  assert.deepEqual(await client.retireConfiguration(first,firstDeployment,option.option_id,4,key),{ok:false,error:'invalid_workbench_response'});
  stale=false;
  assert.ok((await client.retireConfiguration(first,firstDeployment,option.option_id,4,key)).ok);
  client.close();
});

test('model checks bind to the saved option and revision and strip provider data from both receipts and polling',async()=>{
  const report={id:randomUUID(),option_id:option.option_id,revision:1,status:'passed',
    started_at:'2026-12-21T01:00:00Z',valid_until:'2026-12-21T01:10:08Z'};
  const key=randomUUID();
  let wrong=true;
  const client=configuredManager((path,init)=>{
    const raw={...report,revision:wrong?2:1,upstream:'private'};
    if (path==='') return Response.json({...emptyConfiguration,revision:1,draft:option,model_check:raw});
    if (path==='/revisions') return Response.json({code:'MODEL_CHECK_REQUIRED'},{status:409});
    assert.equal(path,'/checks');
    assert.equal(init.method,'POST');
    assert.equal(new Headers(init.headers).get('idempotency-key'),key);
    assert.deepEqual(JSON.parse(String(init.body)),{option_id:option.option_id,expected_revision:1});
    return Response.json(raw);
  });
  const request=()=>client.requestModelCheck(first,firstDeployment,option.option_id,1,key);
  const read=()=>client.readConfiguration(first,firstDeployment);
  assert.deepEqual(await request(),{ok:false,error:'access_denied'});
  await selectManagementPage(client);
  assert.deepEqual(await request(),{ok:false,error:'invalid_workbench_response'});
  assert.deepEqual(await read(),{ok:false,error:'invalid_workbench_response'});
  wrong=false;
  assert.deepEqual(await request(),{ok:true,check:report});
  assert.deepEqual(await read(),{ok:true,configuration:{...emptyConfiguration,revision:1,draft:option,model_check:report}});
  assert.deepEqual(await client.publishConfiguration(first,firstDeployment,1,key),{ok:false,error:'model_check_required'});
  client.close();
});

test('MCP directory only opens under a discovered project and rejects unknown secret fields or duplicate tools', async () => {
  const record = { installation_id: randomUUID(), name: 'fixture-mcp', version: '1.0.0', protocol: '2025-11-25',
    endpoint_ref: randomUUID(), secret_ref: randomUUID(), secret_version: 3, route_sha256: 'a'.repeat(64),
    manifest_sha256: 'b'.repeat(64), tools: [{ name: 'lookup', sha256: 'a'.repeat(64) }], skills: [],
    verified_at: '2026-12-18T00:00:00Z', revoked_at: null };
  let item: object = record;
  const client = fixture(url => {
    if (url.pathname === projectsPath) return catalog([projectRow(first)]);
    assert.equal(url.pathname, '/v1/organizations/' + org + '/projects/' + first + '/mcp-installations');
    return Response.json({ installations: [item], next_cursor: null });
  });
  const read = () => client.mcpInstallations(first, undefined);
  assert.deepEqual(await read(), { ok: false, error: 'access_denied' });
  assert.ok((await client.managementProjects(undefined)).ok);
  assert.deepEqual(await read(), { ok: true, installations: [record], nextCursor: null });
  item = { ...record, oauth_scopes: ['reports.read'] };
  assert.deepEqual(await read(), { ok: true, installations: [item], nextCursor: null });
  for (const extra of [{ oauth_scopes: [] }, { oauth_scopes: ['read','read'] }, { oauth_scopes: ['read write'] },
    { token: 'fake' }, { tools: [...record.tools, ...record.tools] }, { secret_version: 0 }]) {
    item = { ...record, ...extra };
    assert.deepEqual(await read(), { ok: false, error: 'invalid_workbench_response' });
  }
});

test('retention changes bind preview, scope, key and body, retain uncertain writes and invalidate revoked previews',async()=>{
  const key=randomUUID(),confirmation='a'.repeat(64);
  const days={inputs:null,history:7,traces:1,reports:null,artifacts:null,audit:null};
  const body={scope:'project',project_revision:0,organization_revision:0,hold:false,days,reason:'test',confirmation:null};
  const submit={key,body:{...body,confirmation}};
  const policy={hold:false,days,revision:0};
  const settings={organization_id:org,project_id:first,organization:policy,project:policy,effective:{hold:false,days},
    can_manage_project:true,can_manage_organization:false,committed_revision:null,preview:null};
  const impact={projects:1,active_runs:1,uncertain_runs:0,unsettled_runs:1,categories:
    Object.fromEntries(Object.keys(days).map(k=>[k,{total:1,protected:1,due:0}]))};
  let calls=0,attempt=0,denied=false,wrong=false;
  const client=fixture((url,init)=>{
    if(url.pathname===projectsPath) return catalog([projectRow(first)]);
    calls++;
    assert.equal(url.pathname,projectPath(first).replace('/deployments','/retention'));
    if(denied) return new Response(null,{status:403});
    if(!init.body) return Response.json(wrong?{...settings,project_id:second}:settings);
    assert.equal(new Headers(init.headers).get('idempotency-key'),key);
    const value=JSON.parse(String(init.body));
    if(!value.confirmation) return Response.json({...settings,preview:{scope:'project',confirmation,impact,effective:settings.effective}});
    assert.deepEqual(value,submit.body);
    if(++attempt===1) throw new Error('lost response');
    return Response.json({...settings,committed_revision:1,project:{...policy,revision:1}});
  });
  assert.ok((await client.managementProjects(undefined)).ok);
  assert.deepEqual(await client.retentionSettings(second),{ok:false,error:'deployment_changed'});
  assert.deepEqual(await client.retentionSettings(first,submit),{ok:false,error:'retention_changed'});
  assert.equal(calls,0);
  assert.ok((await client.retentionSettings(first,{key,body})).ok);
  assert.equal((await client.retentionSettings(first,{key,body:{...submit.body,hold:true}})).ok,false);
  assert.equal((await client.retentionSettings(first,{...submit,key:randomUUID()})).ok,false);
  assert.equal(calls,1);
  assert.equal((await client.retentionSettings(first,submit)).ok,false);
  assert.ok((await client.retentionSettings(first,submit)).ok);
  assert.equal(attempt,2);
  assert.equal((await client.retentionSettings(first,submit)).ok,false);
  assert.ok((await client.retentionSettings(first,{key,body})).ok);
  denied=true;
  assert.deepEqual(await client.retentionSettings(first,submit),{ok:false,error:'access_denied'});
  denied=false;
  assert.deepEqual(await client.retentionSettings(first,submit),{ok:false,error:'retention_changed'});
  wrong=true;
  assert.deepEqual(await client.retentionSettings(first),{ok:false,error:'invalid_workbench_response'});
  client.close();
});

test('model reference only sends revision, rejects returned keys, stale edits and wrong scopes',async()=>{
  const ref=randomUUID(),key=randomUUID(),revision='d'.repeat(64);
  const info={secret_ref:ref,revision,revoked:false,deployments:1,options:2,templates:1};
  let calls=0;
  const client=fixture((url,init)=>{
    if (url.pathname===projectsPath) return catalog([projectRow(first)]);
    if (url.pathname===projectPath(first)) return deployments([deploymentRow(firstDeployment)]);
    assert.equal(url.pathname,`/v1/organizations/${org}/projects/${first}/model-secrets/${ref}`);
    calls++;
    if (calls===1) return Response.json({...info,key:'forbidden'});
    if (calls===2) return Response.json(info);
    assert.equal(init.method,'POST');
    assert.equal(new Headers(init.headers).get('idempotency-key'),key);
    assert.deepEqual(JSON.parse(String(init.body)),{expected_revision:revision});
    if (calls===3) return Response.json({code:'REVISION_CONFLICT'},{status:409});
    return Response.json({...info,revoked:true,options:0,deployments:0,templates:0});
  });
  await selectManagementPage(client);
  assert.equal((await client.modelSecret(second,firstDeployment,ref)).ok,false);
  assert.equal((await client.modelSecret(first,firstDeployment,ref,{key,revision,value:'forbidden'})).ok,false);
  assert.equal(calls,0);
  assert.deepEqual(await client.modelSecret(first,firstDeployment,ref),{ok:false,error:'invalid_workbench_response'});
  assert.deepEqual(await client.modelSecret(first,firstDeployment,ref),{ok:true,secret:info});
  const change=()=>client.modelSecret(first,firstDeployment,ref,{key,revision});
  assert.deepEqual(await change(),{ok:false,error:'configuration_revision_changed'});
  const done=await change();
  assert.ok(done.ok && done.secret.revoked);
});

test('MCP withdrawal binds installation, project and version and exposes no grant details',async()=>{
  const target={installation_id:randomUUID(),secret_ref:randomUUID(),secret_version:4};
  const change={key:randomUUID(),revision:'f'.repeat(64)};
  const info={secret_ref:target.secret_ref,secret_version:4,revoked:false,installations:2,grants:3,
    templates:0,deployments:2,options:3,revision:change.revision};
  let calls=0;
  const client=fixture((url,init)=>{
    if (url.pathname===projectsPath) return catalog([projectRow(first)]);
    assert.equal(url.pathname,`/v1/organizations/${org}/projects/${first}/mcp-installations/${target.installation_id}/credential`);
    calls++;
    if (calls===1) return Response.json({...info,token:'invalid'});
    if (calls===2) return Response.json({...info,secret_version:5});
    if (calls===3) return Response.json(info);
    assert.equal(init.method,'POST');
    assert.equal(new Headers(init.headers).get('idempotency-key'),change.key);
    assert.deepEqual(JSON.parse(String(init.body)),{expected_revision:change.revision});
    if (calls===4) return Response.json({code:'REVISION_CONFLICT'},{status:409});
    return Response.json({...info,revoked:true,installations:0,grants:0,deployments:0,options:0});
  });
  const denied={ok:false,error:'access_denied'};
  assert.deepEqual(await client.mcpSecret(first,target),denied);
  assert.ok((await client.managementProjects(undefined)).ok);
  assert.deepEqual(await client.mcpSecret(second,target),denied);
  assert.equal((await client.mcpSecret(first,{...target,secret_version:0})).ok,false);
  assert.equal((await client.mcpSecret(first,target,{...change,token:'invalid'})).ok,false);
  assert.equal(calls,0);
  for(let i=0;i<2;i++) assert.deepEqual(await client.mcpSecret(first,target),{ok:false,error:'invalid_workbench_response'});
  assert.deepEqual(await client.mcpSecret(first,target),{ok:true,secret:info});
  assert.deepEqual(await client.mcpSecret(first,target,change),{ok:false,error:'configuration_revision_changed'});
  const result=await client.mcpSecret(first,target,change);
  assert.ok(result.ok && result.secret.revoked);
});
