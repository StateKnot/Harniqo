import { platformBuild } from './platform-fixture';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DesktopWorkbench } from '../src/main/workbench';

const org = randomUUID(), project = randomUUID(), deployment = randomUUID(), session = randomUUID();
const revision = randomUUID(), run = randomUUID(), anotherRun = randomUUID();
const path = `/v1/organizations/${org}/projects/${project}`;
const nativeId = 'run_' + 'a'.repeat(32);
const at = '2026-12-12T00:00:00.000Z';
const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()].sort() as [string, string, string];

function observation(attemptId: string, tokens?: Record<string, number>) {
  return { usage_id: randomUUID(), attempt_id: attemptId, source_id: nativeId, category: 'model',
    source: tokens ? 'hermes_admission_usage' : 'unavailable', precision: tokens ? 'actual' : 'unknown', cost: { precision: 'unknown' },
    model: 'test-model', recorded_at: at, ...(tokens && { tokens }) };
}

async function fixture(usage: (url: URL, init: RequestInit) => Response | Promise<Response>, harness: 'hermes' | 'openclaw' | 'opencode' | 'octop' = 'hermes') {
  const workspace = new DesktopWorkbench('https://business.example.invalid', 'test-token', Date.now() + 60_000,
    async (input, init = {}) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://business.example.invalid');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-token');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      if (url.pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: project,
        ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
      if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [{
        id: deployment, name: 'Dedicated', harness, organization_id: org, project_id: project, session_id: session,
        configuration_revision_id: revision, deployment_revision_id: revision, input_snapshot_id: revision, budget_policy_id: revision,
      }] });
      if (url.pathname === `${path}/sessions/${session}/runs`) return Response.json({ next_cursor: null,
        runs: [run, anotherRun].map(id => ({ id, state: 'succeeded', accepted_at: at, deployment_revision_id: revision, prompt_preview: '任务' })) });
      if (url.pathname===path+'/usage-limits') return usage(url,init);
      assert.equal(init.method, undefined, 'reading usage never submits a command');
      if (url.pathname !== path + '/budget') assert.equal(url.searchParams.get('limit'), '20');
      return usage(url, init);
    }, { sourceCommit: 'a'.repeat(40), appVersion: '0.1.0' });
  assert.ok((await workspace.list()).ok);
  assert.ok((await workspace.history(deployment, undefined)).ok);
  return workspace;
}

test('Octop service targets retain unknown counters and cost',async()=>{
  const workspace=await fixture(()=>Response.json({run_id:run,records:[observation(first)],next_cursor:null}),'octop');
  const page=await workspace.usage(run,undefined);
  assert.ok(page.ok);
  assert.equal(page.records[0]!.measurement.source,'unavailable');
  assert.equal(page.records[0]!.cost,'unknown');
});

test('Octop service measurements retain both counters without assuming a bill',async()=>{
  const tokens={input:30,output:6,total:36};
  const entry={...observation(first,tokens),source:'octop_service_usage'};
  const workspace=await fixture(()=>Response.json({run_id:run,records:[entry],next_cursor:null}),'octop');
  const page=await workspace.usage(run,undefined);
  assert.ok(page.ok);
  assert.deepEqual(page.records[0]!.measurement,{source:entry.source,tokens});
  assert.equal(page.records[0]!.cost,'unknown');
});

test('Octop rejects cross-runtime measurements and partial or contradictory counters', async () => {
  const base={...observation(first,{input:5,output:6,total:11}),source:'octop_service_usage'};
  for (const change of [{source:'opencode_message_usage'}, {model:undefined}, {tokens:{total:11}},
    {tokens:{input:5,output:6,total:5}}]) {
    const workspace=await fixture(()=>Response.json({run_id:run,records:[{...base,...change}],next_cursor:null}),'octop');
    assert.deepEqual(await workspace.usage(run,undefined),{ok:false,error:'invalid_workbench_response'});
  }
});

test('only the bound Harness can supply measured tokens, including after paging', async () => {
  const origins={hermes:'hermes_admission_usage',openclaw:'openclaw_history_usage',
    opencode:'opencode_message_usage',octop:'octop_service_usage'};
  for(const harness of ['hermes','openclaw','opencode','octop'] as const) {
    let source=origins[harness];
    const workspace=await fixture(url=>Response.json(url.searchParams.has('cursor')
      ?{run_id:run,records:[{...observation(second,{input:2,output:3,total:5}),source}],next_cursor:null}
      :{run_id:run,records:[observation(first)],next_cursor:first}),harness);
    const page=await workspace.usage(run,undefined);
    assert.ok(page.ok && page.records[0]?.measurement.source==='unavailable');
    for(source of Object.values(origins)) {
      const result=await workspace.usage(run,page.nextCursor);
      if(source===origins[harness]) assert.ok(result.ok && result.records[0]?.measurement.source===source);
      else assert.deepEqual(result,{ok:false,error:'invalid_workbench_response'},harness+' / '+source);
    }
  }
});

test('native totals cannot be smaller than an observed count, even when rates are unknown',async()=>{
  for(const tokens of [{input:4,total:3},{output:2,total:1}]) {
    const workspace=await fixture(()=>Response.json({run_id:run,records:[observation(first,tokens)],next_cursor:null}));
    assert.deepEqual(await workspace.usage(run,undefined),{ok:false,error:'invalid_workbench_response'});
  }
});

test('OpenCode deployments expose native message totals without inventing an input/output split', async () => {
  const entry = { ...observation(first, { total: 15 }), source: 'opencode_message_usage' };
  const workspace = await fixture(() => Response.json({ run_id: run, records: [entry], next_cursor: null }), 'opencode');
  const page = await workspace.usage(run, undefined);
  assert.ok(page.ok);
  assert.deepEqual(page.records[0]!.measurement, { source: entry.source, tokens: { total: 15 } });
});

test('usage paginates by Attempt and exposes measured zero, missing counts and unknown fees separately', async () => {
  const unknown = observation(first);
  const actual = observation(second, { input: 0, output: 12 });
  const final = observation(third, { total: 475 });
  let reads = 0;
  const workspace = await fixture(url => {
    reads++;
    assert.equal(url.pathname, `${path}/runs/${run}/usage`);
    return Response.json(url.searchParams.has('cursor')
      ? (assert.equal(url.searchParams.get('cursor'), second), { run_id: run, records: [final], next_cursor: null })
      : { run_id: run, records: [unknown, actual], next_cursor: second });
  });
  assert.deepEqual(await workspace.usage(randomUUID(), undefined), { ok: false, error: 'invalid_workbench_input' });
  assert.deepEqual(await workspace.usage(run, '../other-run'), { ok: false, error: 'invalid_workbench_input' });
  assert.equal(reads, 0);
  const page = await workspace.usage(run, undefined);
  assert.ok(page.ok);
  assert.equal(page.nextCursor, second);
  assert.deepEqual(page.records[0], {
    id: unknown.usage_id, attemptId: first, nativeRunId: nativeId, recordedAt: at, model: 'test-model', cost: 'unknown',
    measurement: { source: 'unavailable' },
  });
  assert.deepEqual(page.records[1]!.measurement, { source: 'hermes_admission_usage', tokens: { input: 0, output: 12 } });
  const last = await workspace.usage(run, page.nextCursor);
  assert.ok(last.ok);
  assert.deepEqual(last.records[0]!.measurement, { source: 'hermes_admission_usage', tokens: { total: 475 } });
  assert.equal(last.nextCursor, null);
  workspace.close();
  assert.deepEqual(await workspace.usage(run, undefined), { ok: false, error: 'sign_in_required' });
  assert.equal(reads, 2);
});

test('old Runs with no usage rows, forbidden reads and service outages have distinct outcomes', async () => {
  const allowed = `${path}/runs/${run}/usage`;
  let offline = false;
  const workspace = await fixture(url => {
    if (offline) throw new TypeError('unavailable');
    if (url.pathname === allowed) return Response.json({ run_id: run, records: [], next_cursor: null });
    assert.equal(url.pathname, `${path}/runs/${anotherRun}/usage`);
    return new Response(null, { status: 403 });
  });
  assert.deepEqual(await workspace.usage(run, undefined), { ok: true, records: [], nextCursor: null });
  assert.deepEqual(await workspace.usage(anotherRun, undefined), { ok: false, error: 'access_denied' });
  offline = true;
  assert.deepEqual(await workspace.usage(run, undefined), { ok: false, error: 'business_unavailable' });
  workspace.close();
});

test('rejects scope mismatch, repeated or oversized pages and invented measurements', async () => {
  const item = observation(second, { input: 42 });
  const good = { run_id: run, records: [item], next_cursor: null };
  const responses: object[] = [
    { ...good, run_id: anotherRun }, { ...good, records: Array(21).fill(item) }, { ...good, records: [item, item] },
    { ...good, next_cursor: item.usage_id }, { ...good, next_cursor: first }, { ...good, records: [], next_cursor: first },
    ...[
      { tokens: {} }, { tokens: { total: -1 } }, { tokens: { total: 0.1 } }, { tokens: { cached_estimate: 1 } },
      { precision: 'unknown' }, { source: 'unavailable' }, { cost: { precision: 'unknown', amount: 0 } },
      { source_id: 'session-cumulative-total' },
    ].map(patch => ({ ...good, records: [{ ...item, ...patch }] })),
  ];
  let body: object = {};
  const workspace = await fixture(() => Response.json(body));
  for (const invalid of responses) {
    body = invalid;
    assert.deepEqual(await workspace.usage(run, undefined), { ok: false, error: 'invalid_workbench_response' });
  }
  body = good;
  assert.deepEqual(await workspace.usage(run, second), { ok: false, error: 'invalid_workbench_response' });
  workspace.close();
});

test('environment-only attempts paginate with model receipts and preserve unknown and measured zero', async () => {
  const held = { usage_id: randomUUID(), attempt_id: second, category: 'environment', source: 'platform_allocation',
    precision: 'unknown', allocated_at: at, cost: { precision: 'unknown' }, limits: { vcpus: 1, memory_mib: 512, disk_mib: 2048 } };
  const closed = { ...held, usage_id: randomUUID(), attempt_id: first, precision: 'actual', released_at: at, duration_ms: 0 };
  const legacy = { ...held, usage_id: randomUUID(), attempt_id: third, allocated_at: undefined, released_at: at, limits: undefined };
  const workspace = await fixture(url => Response.json(url.searchParams.has('cursor')
    ? { run_id: run, records: [], environments: [legacy], next_cursor: null }
    : { run_id: run, records: [observation(first)], environments: [closed, held], next_cursor: second }));
  const page = await workspace.usage(run, undefined);
  assert.ok(page.ok);
  assert.equal(page.nextCursor, second);
  assert.equal(page.environments?.[0]?.durationMs, 0);
  assert.deepEqual(page.environments?.[1], { id: held.usage_id, attemptId: second, source: held.source, allocatedAt: at,
    limits: held.limits, cost: 'unknown' });
  const next = await workspace.usage(run, second);
  assert.ok(next.ok);
  assert.deepEqual(next.environments, [{ id: legacy.usage_id, attemptId: third, source: held.source, releasedAt: at, cost: 'unknown' }]);
  workspace.close();
});

test('rejects inconsistent allocation times, charges, identities and attempt cursors', async () => {
  const closed = { usage_id: randomUUID(), attempt_id: second, category: 'environment', source: 'platform_allocation',
    precision: 'actual', allocated_at: at, released_at: '2026-12-12T00:00:00.006Z', duration_ms: 6, cost: { precision: 'unknown' } };
  const model = observation(first);
  const good = { run_id: run, records: [model], environments: [closed], next_cursor: second };
  const cases = [
    { ...good, next_cursor: first }, { ...good, environments: [closed, closed] }, { ...good, environments: [] },
    ...[{ duration_ms: 5 }, { duration_ms: -1 }, { allocated_at: undefined }, { precision: 'unknown' },
      { released_at: '2026-02-31T00:00:00.000Z' }, { usage_id: model.usage_id }, { source: 'other' },
      { cost: { precision: 'unknown', amount: '0' } }, { limits: { vcpus: 1 } },
    ].map(patch => ({ ...good, environments: [{ ...closed, ...patch }] })),
  ];
  let body: object = good;
  const workspace = await fixture(() => Response.json(body));
  assert.ok((await workspace.usage(run, undefined)).ok);
  for (const invalid of cases) {
    body = invalid;
    assert.deepEqual(await workspace.usage(run, undefined), { ok: false, error: 'invalid_workbench_response' });
  }
  workspace.close();
});

test('estimates preserve fractional charges and require matching measured quantities and one Run price version', async () => {
  const basis = { precision: 'estimated', source: 'operator_rate_card', price_version: randomUUID(), currency: 'CNY' };
  const model = { ...observation(first, { input: 19, output: 4, total: 23 }),
    cost: { ...basis, input_per_million: '1.000001', output_per_million: '3.5', amount: '0.000033000019' } };
  const env = { usage_id: randomUUID(), attempt_id: first, category: 'environment', source: 'platform_allocation',
    precision: 'actual', allocated_at: at, released_at: '2026-12-12T00:00:00.006Z', duration_ms: 6,
    cost: { ...basis, environment_per_second: '0.000000001', amount: '0.000000000006' } };
  const good = { run_id: run, records: [model], environments: [env], next_cursor: null };
  let body: object = good;
  const workspace = await fixture(() => Response.json(body));
  const result = await workspace.usage(run, undefined);
  assert.ok(result.ok);
  assert.deepEqual(result.records[0]?.cost, { precision: 'estimated', source: basis.source, priceVersion: basis.price_version,
    currency: basis.currency, amount: model.cost.amount, inputPerMillion: '1.000001', outputPerMillion: '3.5' });
  assert.deepEqual(result.environments?.[0]?.cost, { precision: 'estimated', source: basis.source, priceVersion: basis.price_version,
    currency: basis.currency, amount: env.cost.amount, environmentPerSecond: '0.000000001' });
  for (const invalid of [
    ...[{ amount: 0 }, { amount: '0.000033000018' }, { precision: 'actual' }, { currency: 'USD' },
      { price_version: randomUUID() }, { source: 'bill' }, { input_per_million: '1.0000010' },
    ].map(patch => ({ ...good, records: [{ ...model, cost: { ...model.cost, ...patch } }] })),
    ...[{ model: undefined }, { tokens: { input: 19 } }, { tokens: { input: 19, output: 4, total: 24 } }]
      .map(patch => ({ ...good, records: [{ ...model, ...patch }] })),
    { ...good, environments: [{ ...env, cost: { ...env.cost, amount: '0' } }] },
    { ...good, environments: [{ ...env, precision: 'unknown', duration_ms: undefined }] },
  ]) {
    body = invalid;
    assert.deepEqual(await workspace.usage(run, undefined), { ok: false, error: 'invalid_workbench_response' });
  }
  body = { ...good, records: [{ ...model, tokens: { input: 0, output: 0 }, cost: { ...model.cost, amount: '0' } }] };
  assert.ok((await workspace.usage(run, undefined)).ok, 'a measured zero is distinct from unknown');
  workspace.close();
});

test('project budget is read only through a known deployment, validates its policy, and never claims organization headroom', async () => {
  const valid = { organization_id: org, project_id: project, budget_policy_id: revision, observed_at: at,
    run_limit: 8, admitted_runs: 6, concurrent_limit: 3, active_reservations: 2,
    organization_run_exhausted: false, organization_concurrency_exhausted: true };
  let response = Response.json(valid);
  let calls = 0;
  const workspace = await fixture(url => {
    assert.equal(url.pathname, path + '/budget');
    assert.equal(url.search, '');
    calls++;
    return response;
  });
  assert.deepEqual(await workspace.projectBudget('../budget'), { ok: false, error: 'invalid_workbench_input' });
  assert.deepEqual(await workspace.projectBudget(randomUUID()), { ok: false, error: 'deployment_changed' });
  assert.equal(calls, 0);
  assert.deepEqual(await workspace.projectBudget(deployment), { ok: true, observedAt: at, admittedRuns: 6,
    runLimit: 8, concurrentLimit: 3, activeReservations: 2, organizationRunExhausted: false, organizationConcurrencyExhausted: true });
  const spend = {currency:'CNY', amount_limit:'10', per_run_hold:'0.1', held:'1.000000000001',
    settled:'8.9', awaiting_bills:1};
  response = Response.json({...valid,spend});
  const paid=await workspace.projectBudget(deployment);
  assert.ok(paid.ok);
  assert.deepEqual(paid.spend,{currency:'CNY',amountLimit:'10',perRunHold:'0.1',held:'1.000000000001',
    settled:'8.9',awaitingBills:1,remaining:'0.099999999999',exhausted:true});
  response=Response.json({...valid,admitted_runs:1,active_reservations:0,spend:{...spend,awaiting_bills:3}});
  const graded=await workspace.projectBudget(deployment);
  assert.ok(graded.ok && graded.spend?.awaitingBills===3);
  for (const patch of [{spend:{...spend,held:0}},{spend:{...spend,settled:'-1'}},{spend:{...spend,currency:'cny'}},
    {spend:{...spend,per_run_hold:'0'}},{spend:{...spend,awaiting_bills:19}},
    { project_id: randomUUID() }, { organization_id: randomUUID() }, { budget_policy_id: randomUUID() },
    { admitted_runs: 9 }, { active_reservations: 7 }, { run_limit: '8' }, { concurrent_limit: 0 }, { observed_at: undefined },
    { organization_run_exhausted: 1 }, { organization_concurrency_exhausted: undefined }]) {
    response = Response.json({ ...valid, ...patch });
    assert.deepEqual(await workspace.projectBudget(deployment), { ok: false, error: 'invalid_workbench_response' });
  }
  response = new Response(null, { status: 403 });
  assert.deepEqual(await workspace.projectBudget(deployment), { ok: false, error: 'access_denied' });
  workspace.close();
  assert.deepEqual(await workspace.projectBudget(deployment), { ok: false, error: 'sign_in_required' });
});

test('gateway reservations remain distinct from measured tokens and reject impossible counters', async () => {
  const gateway = { max_requests: 2, max_output_tokens: 6, max_request_tokens: 4,
    authorized_requests: 2, confirmed_responses: 1, reserved_output_tokens: 5, last_denial: 'request_limit' };
  let patch = {};
  const workspace = await fixture(() => Response.json({ run_id: run, records: [], next_cursor: null, gateway: { ...gateway, ...patch } }));
  assert.deepEqual(await workspace.usage(run, undefined), { ok: true, records: [], nextCursor: null, gateway: {
    maxRequests: 2, maxOutputTokens: 6, maxRequestTokens: 4, authorizedRequests: 2, confirmedResponses: 1,
    reservedOutputTokens: 5, lastDenial: 'request_limit' } });
  const execution = {max_tool_steps: 3, authorized_tool_steps: 3, max_input_tokens: 500, reserved_input_tokens: 300};
  for (const cause of ['step_limit', 'input_limit']) {
    patch = { ...execution, last_denial: cause };
    const result = await workspace.usage(run, undefined);
    assert.ok(result.ok);
    assert.equal(result.gateway?.lastDenial, cause);
    assert.equal(result.gateway?.execution?.authorizedToolSteps, 3);
    assert.equal(result.gateway?.execution?.reservedInputTokens, 300);
  }
  for (patch of [{ max_tool_steps: 3 }, { last_denial: 'input_limit' },
    { ...execution, authorized_tool_steps: 4 }, { ...execution, reserved_input_tokens: 501 },
    { ...execution, reserved_input_tokens: 0 }, { authorized_requests: 3 }, { authorized_requests: 1 }, { confirmed_responses: 3 }, { max_request_tokens: 9 },
    { reserved_output_tokens: 0 }, { reserved_output_tokens: 7 }, { last_denial: 'unexpected' }]) {
    assert.deepEqual(await workspace.usage(run, undefined), { ok: false, error: 'invalid_workbench_response' });
  }
  workspace.close();
});

test('a final bill requires a matching category total, source and timestamp, an unknown bill has no amount',async()=>{
  const pending={state:'awaiting_bill',original_hold:'5',currency:'CNY'};
  const bill={...pending,state:'settled',source:'operator_reconciliation',model_amount:'3',environment_amount:'0.000000000001',
    total_amount:'3.000000000001',settled_at:at};
  let spend:unknown=pending;
  const workspace=await fixture(()=>Response.json({run_id:run,records:[],next_cursor:null,spend}));
  const read=()=>workspace.usage(run,undefined);
  assert.deepEqual(await read(),{ok:true,records:[],nextCursor:null,spend:{state:'awaiting_bill',originalHold:'5',currency:'CNY'}});
  spend=bill;
  assert.deepEqual(await read(),{ok:true,records:[],nextCursor:null,spend:{state:'settled',originalHold:'5',currency:'CNY',
    modelAmount:'3',environmentAmount:'0.000000000001',totalAmount:'3.000000000001',settledAt:at}});
  for (spend of [{...pending,total_amount:'0'},{...bill,total_amount:'3'},{...bill,settled_at:undefined},
    {...bill,source:'estimate'},{...bill,model_amount:3},{...bill,state:'released'}]) {
    assert.deepEqual(await read(),{ok:false,error:'invalid_workbench_response'});
  }
  workspace.close();
});

test('quota IPC keeps the deployment scope, checks responses and forwards only validated changes',async()=>{
  let requests=0;
  const values={revision:0,concurrent_limit:1,run_limit:12,storage_limit:'9007199254740993'};
  const snapshot={organization_id:org,project_id:project,observed_at:at,organization_storage_exhausted:false,
    organization_funds_exhausted:false,project:{...values,storage_used:'0',money:null,active_reservations:0,admitted_runs:0},
    organization:null,history:[]};
  const key=randomUUID();
  const body={...values,scope:'project',money:null,reason:'Storage allocation'};
  const workspace=await fixture((url,init)=>{
    requests++;
    assert.equal(url.pathname,path+'/usage-limits');
    if(init.method==='POST'){
      assert.equal(new Headers(init.headers).get('idempotency-key'),key);
      assert.deepEqual(JSON.parse(String(init.body)),body);
    }
    return Response.json(requests===3?{...snapshot,project_id:randomUUID()}:snapshot);
  });
  assert.equal((await workspace.usageLimits(randomUUID())).ok,false);
  assert.equal((await workspace.usageLimits(deployment,{key,body:{...body,principal_id:org}})).ok,false);
  assert.equal((await workspace.usageLimits(deployment,{key,body:{...body,storage_limit:1}})).ok,false);
  assert.equal(requests,0);
  assert.deepEqual(await workspace.usageLimits(deployment),{ok:true,...snapshot});
  assert.equal((await workspace.usageLimits(deployment,{key,body})).ok,true);
  assert.deepEqual(await workspace.usageLimits(deployment),{ok:false,error:'invalid_workbench_response'});
  workspace.close();
});
