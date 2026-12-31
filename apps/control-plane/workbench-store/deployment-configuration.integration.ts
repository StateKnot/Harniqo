import assert from 'node:assert/strict';
import { deploymentRollout } from './deployment-directory.ts';
import { registerFixture } from './runtime-catalog.integration.ts';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { requestModelCheck, listConfigurationOptions, readDeploymentConfiguration, saveDeploymentDraft, publishDeploymentRevision } from './deployment-configuration.ts';
import type { ConfigurationOption } from './deployment-configuration.ts';

// Exercise the real claim and lease checks with a synthetic provider result.
export async function passFixtureCheck(admin: Kysely<unknown>, control: Kysely<unknown>,
  scope: {organizationId:string; projectId:string; platformEpoch:string; principalId:string},
  deployment: string, target: string, option: string, revision: number) {
  const {organizationId:org,projectId:project,platformEpoch:epoch} = scope;
  const pending = await requestModelCheck(control,scope,deployment,randomUUID(),{
    option_id:option,expected_revision:revision});
  assert.equal(pending.status,'pending');
  await admin.transaction().execute(async tx=>{
    await sql`SET LOCAL SESSION AUTHORIZATION harniqo_provisioner`.execute(tx);
    const {rows} = await sql<{claim:{id:string;lease:string}}>`SELECT
      harniqo.claim_model_check(${org},${project},${target},${epoch},null) AS claim`.execute(tx);
    const {id,lease}=rows[0]!.claim;
    assert.equal(id,pending.id);
    const result=await sql<{ok:boolean}>`SELECT harniqo.confirm_model_check(${id},${lease},'passed') AS ok`.execute(tx);
    assert.equal(result.rows[0]?.ok,true);
  });
}

export async function rollForward(admin: Kysely<unknown>, control: Kysely<unknown>,
  scope: {organizationId:string; projectId:string; platformEpoch:string; principalId:string},
  deployment: string, target: string, option: string) {
  await saveDeploymentDraft(control,scope,deployment,randomUUID(),{expected_revision:2,option_id:option});
  await passFixtureCheck(admin,control,scope,deployment,target,option,3);
  await assert.rejects(publishDeploymentRevision(control,scope,deployment,randomUUID(),{expected_revision:3}),
    {code:'HQ062',message:'ROLLOUT_CONFLICT'});
  const change = (key: string, body: object) => deploymentRollout(control,scope,deployment,scope.platformEpoch,{key,body});
  const started = await change(randomUUID(),{action:'start',option_id:option,expected_revision:3}) as {job:{id:string}};
  const advance = {action:'advance',job_id:started.job.id,expected_state:'draining'};
  const key = randomUUID();
  const published = await change(key,advance);
  assert.deepEqual(await change(key,advance),published);
  assert.partialDeepStrictEqual(published,{job:{state:'preparing',id:started.job.id}});
  return readDeploymentConfiguration(control,scope,deployment);
}

export async function verifyDeploymentConfiguration(admin: Kysely<unknown>, control: Kysely<unknown>, ownerUrl: URL) {
  const scope = { platformEpoch: randomUUID(), organizationId: randomUUID(), projectId: randomUUID(), principalId: randomUUID() };
  const reader = { ...scope, principalId: randomUUID() };
  const manager = { ...scope, principalId: randomUUID() };
  const deployment = randomUUID();
  const another = randomUUID();
  const budgetId = randomUUID();
  await admin.transaction().execute(async tx => {
    await sql`SET LOCAL ROLE harniqo_migrator`.execute(tx);
    for (const member of [scope, reader, manager]) {
      await sql`INSERT INTO harniqo.project_memberships VALUES
        (${member.organizationId},${member.projectId},${member.principalId},true,false,${member !== reader})`.execute(tx);
    }
    await sql`INSERT INTO harniqo.workbench_organization_budgets (organization_id,run_limit,concurrent_limit)
      VALUES (${scope.organizationId},100,5)`.execute(tx);
    await sql`INSERT INTO harniqo.workbench_project_budgets (organization_id,project_id,budget_policy_id,run_limit,concurrent_limit)
      VALUES (${scope.organizationId},${scope.projectId},${budgetId},100,5)`.execute(tx);
    for (const id of [deployment, another]) {
      await sql`INSERT INTO harniqo.deployment_admissions (organization_id,project_id,deployment_id)
        VALUES (${scope.organizationId},${scope.projectId},${id})`.execute(tx);
    }
  });

  const first: ConfigurationOption = {
    option_id: randomUUID(), execution_target_id: randomUUID(), harness_release_id: randomUUID(),
    adapter_release_id: randomUUID(), image_digest: 'sha256:'+'1'.repeat(64), model: 'example/test-1',
    endpoint_ref: randomUUID(), secret_ref: randomUUID(), budget_policy_id: budgetId,
    limits: { vcpus: 2, memory_mib: 1024, disk_mib: 4096, wall_time_seconds: 60, max_output_bytes: 5368709120 },
  };
  await registerFixture(ownerUrl,first,'dedicated');
  const second = { ...first, option_id:randomUUID(), model:'example/test-2' };
  const ops = new URL('../../../deploy/workbench/', import.meta.url);
  const { manageConfigurationOption } = await import(new URL('configuration-option.mjs',ops).href);
  const { seedDatabase } = await import(new URL('bootstrap.mjs',ops).href);
  const { bindConfiguration } = await import(new URL('configuration-binding.mjs',ops).href);
  const pool = new Pool({ connectionString:process.env.HARNIQO_TEST_POSTGRES_URL!, max:1 });
  async function migrate<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE harniqo_migrator');
      const receipt = await operation(client);
      await client.query('COMMIT');
      return receipt;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }
  const changeOption = (action: 'approve' | 'withdraw', option: ConfigurationOption | string) =>
    migrate(client => manageConfigurationOption(client,
      [action,scope.organizationId,scope.projectId,deployment,typeof option === 'string' ? option : 'fixture.json'],
      async () => JSON.stringify(option)));
  try {
    assert.deepEqual(await readDeploymentConfiguration(control, scope, deployment),
      { deployment_id:deployment, revision:0, draft:null, published:null, binding_status:'unpublished' });
    await assert.rejects(listConfigurationOptions(control, reader, deployment, null), {code:'FORBIDDEN'});
    await assert.rejects(readDeploymentConfiguration(control, {...scope, organizationId:randomUUID()}, deployment), {code:'FORBIDDEN'});
    await assert.rejects(readDeploymentConfiguration(control, scope, randomUUID()), {code:'NOT_FOUND'});
    await assert.rejects(publishDeploymentRevision(control, scope, deployment, randomUUID(), {expected_revision:0}), {code:'CONFIGURATION_UNAVAILABLE'});
    await assert.rejects(changeOption('approve', {...first, model:'https://invalid.example'}), {message:'INVALID_CONFIGURATION_OPTION'});
    await assert.rejects(changeOption('approve', {...first, limits:{...first.limits,vcpus:129}}), {message:'INVALID_CONFIGURATION_LIMITS'});
    await assert.rejects(changeOption('approve', {...first,budget_policy_id:randomUUID()}), {message:'CONFIGURATION_UNAVAILABLE'});
    await assert.rejects(changeOption('approve', {...first,limits:{...first.limits,wall_time_seconds:121}}), {message:'HERMES_DEADLINE_OUT_OF_RANGE'});
    const approved = await changeOption('approve', first);
    // The CLI rejects invalid limits before SQL. Exercise the storage constraint independently.
    await assert.rejects(migrate(client => client.query(`INSERT INTO harniqo.deployment_configuration_options
      SELECT (jsonb_populate_record(o,'{"vcpus":129}'::jsonb)).*
      FROM harniqo.deployment_configuration_options o WHERE option_id=$1`, [first.option_id])), {code:'23514'});
    assert.deepEqual(await changeOption('approve', first), approved);
    await assert.rejects(changeOption('approve', {...first, endpoint_ref:randomUUID()}), {message:'EXISTING_OPTION_DIFFERS'});
    await changeOption('approve', second);
    const sorted = [first, second].sort((a,b) => a.option_id.localeCompare(b.option_id));
    const page = await listConfigurationOptions(control, scope, deployment, null, 1);
    assert.deepEqual(page, {options:sorted.slice(0,1),next_cursor:sorted[0]!.option_id});
    assert.deepEqual(await listConfigurationOptions(control, scope, deployment, page.next_cursor, 1),
      {options:sorted.slice(1),next_cursor:null});
    await assert.rejects(saveDeploymentDraft(control, scope, another, randomUUID(), {expected_revision:0,option_id:first.option_id}),
      {code:'CONFIGURATION_UNAVAILABLE'});
    const key = randomUUID();
    const draftInput = {expected_revision:0,option_id:first.option_id};
    const [draft, duplicate] = await Promise.all([saveDeploymentDraft(control, scope, deployment, key, draftInput),
      saveDeploymentDraft(control, scope, deployment, key, draftInput)]);
    assert.deepEqual(draft, duplicate);
    assert.equal(draft.revision,1);
    assert.deepEqual(draft.draft, first);
    assert.deepEqual(await readDeploymentConfiguration(control, manager, deployment), draft);
    await assert.rejects(saveDeploymentDraft(control, scope, deployment, key, {...draftInput,option_id:second.option_id}),{code:'IDEMPOTENCY_CONFLICT'});
    await assert.rejects(saveDeploymentDraft(control, manager, deployment, randomUUID(), draftInput),{code:'REVISION_CONFLICT'});
    const replaceBudget = (id: string) => sql`UPDATE harniqo.workbench_project_budgets SET budget_policy_id=${id}
      WHERE (organization_id,project_id)=(${scope.organizationId},${scope.projectId})`.execute(admin);
    await replaceBudget(randomUUID());
    assert.deepEqual(await listConfigurationOptions(control,scope,deployment,null), {options:[],next_cursor:null});
    await assert.rejects(saveDeploymentDraft(control,manager,deployment,randomUUID(),{expected_revision:1,option_id:second.option_id}),
      {code:'CONFIGURATION_UNAVAILABLE'});
    await assert.rejects(publishDeploymentRevision(control,manager,deployment,randomUUID(),{expected_revision:1}),
      {code:'CONFIGURATION_UNAVAILABLE'});
    await replaceBudget(budgetId);
    await changeOption('withdraw',first.option_id);
    await assert.rejects(publishDeploymentRevision(control, manager, deployment, randomUUID(), {expected_revision:1}),{code:'CONFIGURATION_UNAVAILABLE'});
    assert.deepEqual(await listConfigurationOptions(control, scope, deployment, null), {options:[second],next_cursor:null});
    await changeOption('approve',first);
    await sql`INSERT INTO harniqo.deployment_preparation_hosts VALUES
      ('harniqo_provisioner',${scope.organizationId},${scope.projectId},${first.execution_target_id},${scope.platformEpoch})`.execute(admin);
    await passFixtureCheck(admin,control,scope,deployment,first.execution_target_id,first.option_id,1);
    const publications = await Promise.allSettled([manager,scope].map(async actor => {
      const publishKey = randomUUID();
      const publish = () => publishDeploymentRevision(control, actor, deployment, publishKey, {expected_revision:1});
      const result = await publish();
      assert.deepEqual(await publish(),result);
      return result;
    }));
    const successes = publications.filter(x=>x.status==='fulfilled');
    const failures = publications.filter(x=>x.status==='rejected');
    assert.equal(successes.length,1);
    assert.equal(failures.length,1);
    assert.equal(failures[0]!.reason.code,'REVISION_CONFLICT');
    const published = successes[0]!.value;
    assert.equal(published.revision,2);
    assert.equal(published.draft,null);
    assert.equal(published.binding_status,'awaiting_binding');
    assert.deepEqual(published.published?.option,first);
    const digest = createHash('sha256').update([
      'harniqo.configuration.v1',scope.organizationId,scope.projectId,deployment,first.option_id,first.execution_target_id,
      first.harness_release_id,first.adapter_release_id,first.image_digest,first.model,first.endpoint_ref,first.secret_ref,
      first.budget_policy_id,first.limits.vcpus,first.limits.memory_mib,first.limits.disk_mib,first.limits.wall_time_seconds,
      first.limits.max_output_bytes,
    ].join('\n')).digest('hex');
    assert.equal(published.published!.configuration_sha256,digest);
    const newer = await rollForward(admin,control,manager,deployment,second.execution_target_id,second.option_id);
    assert.notEqual(newer.published!.deployment_revision_id,published.published!.deployment_revision_id);
    assert.notEqual(newer.published!.configuration_revision_id,published.published!.configuration_revision_id);
    assert.notEqual(newer.published!.configuration_sha256,digest);
    const profile = {
      organizationId:scope.organizationId, projectId:scope.projectId, principalId:randomUUID(),
      workspaceId:randomUUID(), sessionId:randomUUID(), deploymentId:deployment, name:'Hermes test',
      executionTargetId:first.execution_target_id, runtimeInstanceId:randomUUID(), harnessReleaseId:first.harness_release_id,
      platformEpoch:scope.platformEpoch, deploymentRevisionId:randomUUID(), configurationRevisionId:randomUUID(),
      inputSnapshotId:randomUUID(), budgetPolicyId:budgetId,
    };
    const seed = {profile,identities:[{issuer:'https://example.invalid',subject:profile.principalId,
      principalId:profile.principalId,canRead:true,canSubmit:true}],budget:{organizationRunLimit:100,projectRunLimit:100,concurrentLimit:5}};
    const reseed = () => migrate(client => seedDatabase(client,seed));
    await reseed();
    await sql`UPDATE harniqo.run_targets SET enabled=false WHERE session_id=${profile.sessionId}`.execute(admin);
    await assert.rejects(reseed(), {message:'EXISTING_SEED_DIFFERS'});
    await sql`UPDATE harniqo.run_targets SET superseded=true WHERE session_id=${profile.sessionId}`.execute(admin);
    await assert.rejects(reseed(), {message:'EXISTING_SEED_DIFFERS'});
    await sql`UPDATE harniqo.run_targets SET superseded=false,enabled=true WHERE session_id=${profile.sessionId}`.execute(admin);
    const binding = {organizationId:scope.organizationId,projectId:scope.projectId,deploymentId:deployment,
      deploymentRevisionId:newer.published!.deployment_revision_id,principalId:profile.principalId,sessionId:randomUUID(),
      workspaceId:randomUUID(),runtimeInstanceId:randomUUID(),inputSnapshotId:randomUUID(),platformEpoch:profile.platformEpoch};
    await migrate(client => bindConfiguration(client,binding));
    await reseed();
    const targets = await sql<{session_id:string; enabled:boolean; superseded:boolean}>`SELECT session_id,enabled,superseded
      FROM harniqo.run_targets WHERE principal_id=${profile.principalId} ORDER BY enabled`.execute(admin);
    assert.deepEqual(targets.rows, [{session_id:profile.sessionId,enabled:false,superseded:true},
      {session_id:binding.sessionId,enabled:true,superseded:false}]);
    await assert.rejects(migrate(client => seedDatabase(client,{...seed,profile:{...profile,name:'different seed'}})), {message:'EXISTING_SEED_DIFFERS'});
    const old = await sql<{snapshot:ConfigurationOption}>`SELECT snapshot FROM harniqo.deployment_configuration_revisions
      WHERE deployment_revision_id=${published.published!.deployment_revision_id}`.execute(admin);
    assert.deepEqual(old.rows[0]!.snapshot,first);
    await assert.rejects(sql`UPDATE harniqo.deployment_configuration_revisions SET snapshot='{}' WHERE
      deployment_revision_id=${published.published!.deployment_revision_id}`.execute(admin),{code:'P0001'});
    await assert.rejects(sql`SELECT * FROM harniqo.deployment_configuration_options`.execute(control), {code:'42501'});
    await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=false WHERE
      (organization_id,project_id,principal_id)=(${scope.organizationId},${scope.projectId},${scope.principalId})`.execute(admin);
    await assert.rejects(saveDeploymentDraft(control,scope,deployment,key,draftInput),{code:'FORBIDDEN'});
  } finally { await pool.end(); }
}
