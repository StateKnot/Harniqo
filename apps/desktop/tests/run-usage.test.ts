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

async function fixture(usage: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const workspace = new DesktopWorkbench('https://business.example.invalid', 'test-token', Date.now() + 60_000,
    async (input, init = {}) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://business.example.invalid');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-token');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      if (url.pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: project,
        selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
      if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [{
        id: deployment, name: 'Hermes', harness: 'hermes', organization_id: org, project_id: project, session_id: session,
        configuration_revision_id: revision, deployment_revision_id: revision, input_snapshot_id: revision, budget_policy_id: revision,
      }] });
      if (url.pathname === `${path}/sessions/${session}/runs`) return Response.json({ next_cursor: null,
        runs: [run, anotherRun].map(id => ({ id, state: 'succeeded', accepted_at: at, deployment_revision_id: revision, prompt_preview: '任务' })) });
      assert.equal(init.method, undefined, 'reading usage never submits a command');
      assert.equal(url.searchParams.get('limit'), '20');
      return usage(url, init);
    }, { sourceCommit: 'a'.repeat(40), appVersion: '0.1.0' });
  assert.ok((await workspace.list()).ok);
  assert.ok((await workspace.history(deployment, undefined)).ok);
  return workspace;
}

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
