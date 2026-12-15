import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { Client } from 'pg';
import type { ProjectPrincipal } from './index.ts';

// Exercise the public routes against the same authenticated service used to submit real commands.
export async function verifyConfigurationHttp(owner: Kysely<unknown>, manager: ProjectPrincipal,
  projectUrl: string, deployment: string, originalSession: string, previousRun: string,
  readerToken: string, managerToken: string, readerId: string, platformEpoch: string, ownerUrl: URL) {
  const url = projectUrl + '/deployments/' + deployment + '/configuration';
  const request = (url: string, token: string, method = 'GET', body?: object, key?: string) => fetch(url, {
    method, headers: { authorization: 'Bearer ' + token, ...(key && { 'idempotency-key': key }),
      ...(body && { 'content-type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  const get = async (response: Response, status = 200) => {
    const result = await response.json();
    assert.equal(response.status, status, result.code);
    return result;
  };
  const optionId = randomUUID();
  await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=true
    WHERE (organization_id,project_id,principal_id)=(${manager.organizationId},${manager.projectId},${manager.principalId})`.execute(owner);
  assert.equal((await request(url, readerToken)).status, 403);
  const initial = await get(await request(url, managerToken));
  assert.deepEqual(initial, { deployment_id: deployment, revision: 0, draft: null, published: null, binding_status: 'unpublished' });
  await sql`INSERT INTO harniqo.deployment_configuration_options
    (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
     image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes)
    SELECT organization_id,project_id,deployment_id,${optionId},execution_target_id,gen_random_uuid(),gen_random_uuid(),
      ${'sha256:' + 'a'.repeat(64)},'example/model',gen_random_uuid(),gen_random_uuid(),budget_policy_id,1,1024,8192,60,2048
    FROM harniqo.run_targets WHERE session_id=${originalSession}`.execute(owner);
  const options = await get(await request(url + '/options?limit=1', managerToken));
  assert.equal(options.options[0].option_id, optionId);
  const draft = { option_id: optionId, expected_revision: 0 };
  assert.equal((await request(url + '/draft', managerToken, 'PUT', draft)).status, 400);
  assert.equal((await request(url + '/draft', managerToken, 'PUT', { ...draft, api_key: 'extra' }, randomUUID())).status, 400);
  const draftKey = randomUUID();
  const saved = await get(await request(url + '/draft', managerToken, 'PUT', draft, draftKey));
  assert.deepEqual(saved, { ...initial, revision: 1, draft: options.options[0] });
  const stale = await get(await request(url + '/revisions', managerToken, 'POST', { expected_revision: 0 }, randomUUID()), 409);
  assert.equal(stale.code, 'REVISION_CONFLICT');
  const key = randomUUID();
  const published = await get(await request(url + '/revisions', managerToken, 'POST', { expected_revision: 1 }, key));
  assert.equal(published.binding_status, 'awaiting_binding');
  assert.equal(published.revision, 2);
  assert.deepEqual(published.published.option, options.options[0]);
  assert.match(published.published.configuration_sha256, /^[0-9a-f]{64}$/u);
  assert.deepEqual(await get(await request(url + '/revisions', managerToken, 'POST', { expected_revision: 1 }, key)), published);
  assert.deepEqual(await get(await request(url + '/draft', managerToken, 'PUT', draft, draftKey)), saved);
  assert.deepEqual(await get(await request(url, managerToken)), published);

  const newSession = randomUUID();
  const inputSnapshotId = randomUUID();
  const spec = { organizationId: manager.organizationId, projectId: manager.projectId, deploymentId: deployment,
    deploymentRevisionId: published.published.deployment_revision_id, principalId: readerId, sessionId: newSession,
    workspaceId: randomUUID(), runtimeInstanceId: randomUUID(), inputSnapshotId, platformEpoch };
  await sql`UPDATE harniqo.project_memberships SET can_submit=true
    WHERE (organization_id,project_id,principal_id)=(${manager.organizationId},${manager.projectId},${readerId})`.execute(owner);
  const { bindConfiguration } = await import(new URL('../../../deploy/workbench/configuration-binding.mjs', import.meta.url).href);
  const client = new Client({ connectionString: ownerUrl.href });
  await client.connect();
  try {
    await client.query('BEGIN');
    const bound = await bindConfiguration(client, spec);
    assert.equal(bound.configurationProfile.configurationSha256, published.published.configuration_sha256);
    assert.deepEqual(await bindConfiguration(client, spec), bound);
    await client.query('COMMIT');
  } finally { await client.end(); }
  const catalog = new URL('/v1/workbench/deployments?include_history=true', projectUrl).href;
  assert.partialDeepStrictEqual(await get(await request(catalog, readerToken)), {
    deployments: [{ id: deployment, session_id: newSession, has_previous_sessions: true, can_submit: false }],
  });
  const history = projectUrl + '/sessions/' + newSession + '/runs';
  assert.deepEqual(await get(await request(history, readerToken)), { runs: [], next_cursor: null });
  const rejected = await get(await request(history, readerToken, 'POST', {
    deployment_revision_id: published.published.deployment_revision_id,
    configuration_revision_id: published.published.configuration_revision_id, input_snapshot_id: inputSnapshotId,
    budget_policy_id: published.published.option.budget_policy_id, prompt: 'fixture', required_capabilities: [],
  }, randomUUID()), 409);
  assert.equal(rejected.code, 'CONFIGURATION_UNAVAILABLE');
  const merged = await get(await request(history + '?include_deployment_history=true', readerToken));
  assert.ok(merged.runs.some((entry: {id: string; session_id: string}) =>
    entry.id === previousRun && entry.session_id === originalSession));
  assert.equal((await request(history + '?include_deployment_history=true', managerToken)).status, 404);
  const first = await get(await request(history + '?include_deployment_history=true&limit=1', readerToken));
  assert.equal((await request(history + '?cursor=' + first.next_cursor, readerToken)).status, 400);
  const old = await get(await request(projectUrl + '/runs/' + previousRun, readerToken));
  assert.equal(old.run.session_id, originalSession);
  assert.notEqual(old.run.configuration_revision_id, published.published.configuration_revision_id);
  assert.equal(Object.hasOwn(old.run, 'configuration_sha256'), false);
}
