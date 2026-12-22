import assert from 'node:assert/strict';
import { passFixtureCheck, rollForward } from './deployment-configuration.integration.ts';
import { registerFixture } from './runtime-catalog.integration.ts';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'kysely';
import type { Kysely, RawBuilder } from 'kysely';
import { createPreparation, changePreparation, listPreparationMembers, listPreparations, readPreparation } from './managed-preparations.ts';
import { acceptRun, listRunTargets } from './index.ts';
import { saveDeploymentDraft, publishDeploymentRevision } from './deployment-configuration.ts';

type Claim = { preparation_id: string; lease_token: string; state: string; configuration_sha256: string;
  binding: { platformEpoch: string; sessionId: string; inputSnapshotId: string; workspaceId: string; runtimeInstanceId: string } };

export async function verifyManagedPreparations(admin: Kysely<unknown>, control: Kysely<unknown>, ownerUrl: URL) {
  const manager = {organizationId:randomUUID(),projectId:randomUUID(),platformEpoch:randomUUID(),principalId:randomUUID()};
  const {organizationId:org,projectId:project,platformEpoch:epoch} = manager;
  const member = {...manager,principalId:randomUUID()};
  const deployment = randomUUID(), sourceSession = randomUUID(), target = randomUUID(), option = randomUUID(), budget = randomUUID();
  await sql`INSERT INTO harniqo.project_memberships VALUES
    (${org},${project},${manager.principalId},true,false,true),(${org},${project},${member.principalId},true,true,false)`.execute(admin);
  await sql`INSERT INTO harniqo.run_targets (organization_id,project_id,principal_id,session_id,workspace_id,
    deployment_id,deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id)
    VALUES (${org},${project},${member.principalId},${sourceSession},gen_random_uuid(),${deployment},'Managed fixture',
      gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),${budget},${target})`.execute(admin);
  await sql`INSERT INTO harniqo.workbench_organization_budgets (organization_id,run_limit,concurrent_limit)
    VALUES (${org},100,5)`.execute(admin);
  await sql`INSERT INTO harniqo.workbench_project_budgets (organization_id,project_id,budget_policy_id,run_limit,concurrent_limit)
    VALUES (${org},${project},${budget},100,5)`.execute(admin);
  const optionRelease = await registerFixture(ownerUrl,{
    harness_release_id:randomUUID(),adapter_release_id:randomUUID(),image_digest:'sha256:'+'f'.repeat(64)},'dedicated');
  await sql`INSERT INTO harniqo.deployment_configuration_options
    (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
    image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes)
    VALUES (${org},${project},${deployment},${option},${target},${optionRelease.harness_release_id},
    ${optionRelease.adapter_release_id},${optionRelease.image_digest},
    'fixture/model',gen_random_uuid(),gen_random_uuid(),${budget},1,256,1024,60,4096)`.execute(admin);
  await saveDeploymentDraft(control,manager,deployment,randomUUID(),{option_id:option,expected_revision:0});
  await sql`INSERT INTO harniqo.deployment_preparation_hosts VALUES ('harniqo_provisioner',${org},${project},${target},${epoch})`.execute(admin);
  await passFixtureCheck(admin,control,manager,deployment,target,option,1);
  const published = (await publishDeploymentRevision(control,manager,deployment,randomUUID(),{expected_revision:1})).published!;
  const input = {principal_id:member.principalId,deployment_revision_id:published.deployment_revision_id};
  const key = randomUUID();
  await assert.rejects(listPreparationMembers(control,member,deployment,null),{code:'FORBIDDEN'});
  assert.deepEqual(await listPreparationMembers(control,manager,deployment,null),{members:[{principal_id:member.principalId}],next_cursor:null});
  await assert.rejects(createPreparation(control,manager,deployment,key,{...input,principal_id:randomUUID()}),{code:'FORBIDDEN'});
  await assert.rejects(createPreparation(control,manager,deployment,key,{...input,deployment_revision_id:randomUUID()}),{code:'CONFIGURATION_UNAVAILABLE'});
  const [p, same] = await Promise.all([key,key].map(k => createPreparation(control,manager,deployment,k,input))) as [Awaited<ReturnType<typeof createPreparation>>, Awaited<ReturnType<typeof createPreparation>>];
  assert.deepEqual(same,p); assert.equal(p.state,'queued');
  assert.deepEqual(await listPreparations(control,manager,deployment,null),{preparations:[p],next_cursor:null});
  const id = p.preparation_id;
  const get = () => readPreparation(control,manager,deployment,id);
  const change = async (action:'retry'|'cleanup') => changePreparation(control,manager,deployment,id,randomUUID(),action,
    {expected_revision:(await get()).revision});
  async function host<T>(query: RawBuilder<{value:T}>) {
    return admin.transaction().execute(async tx => {
      await sql`SET LOCAL SESSION AUTHORIZATION harniqo_provisioner`.execute(tx);
      return (await query.execute(tx)).rows[0]!.value;
    });
  }
  const claim = () => host(sql< {value:Claim|null} >`SELECT harniqo.claim_preparation(${org},${project},${target},${epoch}) AS value`);
  const advance = (lease:string,action:string,diag:string|null=null) => host(sql<{value:boolean}>
    `SELECT harniqo.advance_preparation(${id},${lease},${action},${diag}) AS value`);
  await sql`DELETE FROM harniqo.deployment_preparation_hosts WHERE organization_id=${org} AND project_id=${project}
    AND execution_target_id=${target} AND platform_epoch=${epoch}`.execute(admin);
  await assert.rejects(claim(),{code:'42501'});
  await assert.rejects(sql`SELECT harniqo.claim_preparation(${org},${project},${target},${epoch})`.execute(control),{code:'42501'});
  await assert.rejects(host(sql`SELECT state AS value FROM harniqo.deployment_preparations`),{code:'42501'});
  await sql`INSERT INTO harniqo.deployment_preparation_hosts VALUES ('harniqo_provisioner',${org},${project},${target},${epoch})`.execute(admin);
  await assert.rejects(host(sql`SELECT harniqo.claim_preparation(${org},${project},${target},${randomUUID()}) AS value`),{code:'42501'});
  const first = (await claim())!;
  assert.equal(first.preparation_id,id); assert.equal(first.state,'preparing'); assert.equal(await claim(),null);
  await sql`DELETE FROM harniqo.deployment_preparation_hosts WHERE execution_target_id=${target}`.execute(admin);
  await assert.rejects(advance(first.lease_token,'renew'),{code:'42501'});
  await sql`INSERT INTO harniqo.deployment_preparation_hosts VALUES ('harniqo_provisioner',${org},${project},${target},${epoch})`.execute(admin);
  assert.equal(await advance(first.lease_token,'bind'),false);
  const regranted=(await claim())!;
  assert.deepEqual(regranted.binding,first.binding);
  assert.equal(await advance(regranted.lease_token,'failed','capacity_unavailable'),true);
  assert.equal((await get()).diagnostic_code,'capacity_unavailable');
  await assert.rejects(changePreparation(control,manager,deployment,id,key,'retry',{expected_revision:(await get()).revision}),{code:'IDEMPOTENCY_CONFLICT'});
  assert.equal((await change('retry')).state,'queued');
  const second=(await claim())!;
  assert.deepEqual(second.binding,first.binding);
  await sql`UPDATE harniqo.deployment_preparations SET lease_until=statement_timestamp()-interval '1 second'
    WHERE preparation_id=${id}`.execute(admin);
  const reclaimed=(await claim())!;
  assert.deepEqual(reclaimed.binding,first.binding); assert.notEqual(reclaimed.lease_token,second.lease_token);
  assert.equal(await advance(second.lease_token,'bind'),false);
  assert.equal(await advance(reclaimed.lease_token,'bind'),true);
  assert.equal(await advance(reclaimed.lease_token,'ready'),false);
  assert.equal((await get()).state,'awaiting_binding');
  await sql`UPDATE harniqo.deployment_preparations SET binding_deadline=statement_timestamp()-interval '1 second' WHERE preparation_id=${id}`.execute(admin);
  assert.equal((await get()).diagnostic_code,'binding_timeout');
  assert.equal((await change('retry')).state,'queued');
  const retry=(await claim())!;
  assert.equal(await advance(retry.lease_token,'bind'),true);
  await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until=statement_timestamp()+interval '1 minute',
    configuration_confirmed_until=statement_timestamp()+interval '1 minute' WHERE runtime_instance_id=${p.runtime_instance_id}`.execute(admin);
  assert.equal((await listRunTargets(control,member,epoch,true))[0]?.can_submit,false);
  assert.equal(await advance(retry.lease_token,'ready'),true);
  assert.equal((await get()).state,'ready');
  assert.equal((await listRunTargets(control,member,epoch,true))[0]?.can_submit,true);
  const req={configuration_revision_id:published.configuration_revision_id,deployment_revision_id:published.deployment_revision_id,
    input_snapshot_id:retry.binding.inputSnapshotId,budget_policy_id:budget,prompt:'fixture command',required_capabilities:[]};
  const holder=Promise.withResolvers<number>(), release=Promise.withResolvers<void>();
  const accepted=acceptRun(control,member,retry.binding.sessionId,randomUUID(),req,async tx=>{
    holder.resolve((await sql<{pid:number}>`SELECT pg_backend_pid() AS pid`.execute(tx)).rows[0]!.pid);
    await release.promise;
  });
  const pid=await Promise.race([holder.promise,accepted.then(()=>{throw new Error('missing acceptance lock');})]);
  const drain=change('cleanup');
  try {
    const deadline=performance.now()+3000;
    while(!(await sql`SELECT 1 FROM pg_stat_activity WHERE ${pid}::int=ANY(pg_blocking_pids(pid))`.execute(admin)).rows.length) {
      assert.ok(performance.now()<deadline,'cleanup must wait on in-flight admission'); await delay(10);
    }
  } finally { release.resolve(); }
  const receipt=await accepted;
  assert.equal((await drain).diagnostic_code,'active_runs');
  assert.equal((await listRunTargets(control,member,epoch,true))[0]?.can_submit,false);
  assert.equal(await claim(),null);
  await assert.rejects(acceptRun(control,member,retry.binding.sessionId,randomUUID(),req,async()=>{}),{code:'CONFIGURATION_UNAVAILABLE'});
  await sql`UPDATE harniqo.runs SET state='cancelled',ended_at=statement_timestamp() WHERE id=${receipt.run_id}`.execute(admin);
  assert.equal((await change('cleanup')).state,'cleanup_queued');
  const cleaning=(await claim())!;
  assert.equal(cleaning.state,'cleaning');
  assert.equal(await advance(cleaning.lease_token,'failed','active_runs'),true);
  assert.equal((await get()).state,'cleanup_failed');
  await change('cleanup');
  const cleanRetry=(await claim())!;
  assert.deepEqual(cleanRetry.binding,cleaning.binding);
  assert.equal(await advance(cleanRetry.lease_token,'cleaned'),true);
  assert.equal((await get()).state,'cleaned');
  assert.deepEqual(await createPreparation(control,manager,deployment,key,input),p);
  assert.equal((await sql`SELECT id FROM harniqo.runs WHERE id=${receipt.run_id}`.execute(admin)).rows.length,1);
  const another=await createPreparation(control,manager,deployment,randomUUID(),input);
  assert.notEqual(another.runtime_instance_id,p.runtime_instance_id);
  const unbound=(await claim())!;
  const successor=await publishDeploymentRevisionAfterDraft();
  assert.equal(await host(sql`SELECT harniqo.advance_preparation(${another.preparation_id},${unbound.lease_token},'bind',NULL) AS value`),false);
  assert.equal((await readPreparation(control,manager,deployment,another.preparation_id)).diagnostic_code,'configuration_changed');
  const next=await createPreparation(control,manager,deployment,randomUUID(),{...input,deployment_revision_id:successor});
  const revoked=(await claim())!;
  assert.equal(revoked.preparation_id,next.preparation_id);
  await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=false WHERE principal_id=${manager.principalId}`.execute(admin);
  assert.equal(await host(sql`SELECT harniqo.advance_preparation(${next.preparation_id},${revoked.lease_token},'bind',NULL) AS value`),false);
  await assert.rejects(createPreparation(control,manager,deployment,key,input),{code:'FORBIDDEN'});
  const otherManager={...manager,principalId:randomUUID()};
  await sql`INSERT INTO harniqo.project_memberships VALUES (${org},${project},${otherManager.principalId},true,false,true)`.execute(admin);
  const failed=await readPreparation(control,otherManager,deployment,next.preparation_id);
  assert.equal(failed.diagnostic_code,'permission_revoked');
  await changePreparation(control,otherManager,deployment,next.preparation_id,randomUUID(),'cleanup',{expected_revision:failed.revision});
  const finalCleanup=(await claim())!;
  assert.equal(finalCleanup.preparation_id,next.preparation_id);
  const rotated=randomUUID();
  await sql`UPDATE harniqo.deployment_preparation_hosts SET platform_epoch=${rotated} WHERE execution_target_id=${target}`.execute(admin);
  assert.equal(await host(sql`SELECT harniqo.advance_preparation(${next.preparation_id},${finalCleanup.lease_token},'cleaned',NULL) AS value`),false);
  await assert.rejects(claim(),{code:'42501'});
  const rotatedCleanup=(await host(sql<{value:Claim}>`SELECT harniqo.claim_preparation(${org},${project},${target},${rotated}) AS value`))!;
  assert.equal(rotatedCleanup.binding.platformEpoch,epoch);
  assert.equal(rotatedCleanup.state,'cleaning');
  assert.equal(await host(sql`SELECT harniqo.advance_preparation(${next.preparation_id},${rotatedCleanup.lease_token},'cleaned',NULL) AS value`),true);
  async function publishDeploymentRevisionAfterDraft() {
    const nextOption = randomUUID();
    await sql`INSERT INTO harniqo.deployment_configuration_options
      SELECT (jsonb_populate_record(o,jsonb_build_object('option_id',${nextOption}::uuid,'max_output_bytes',8192))).*
      FROM harniqo.deployment_configuration_options o WHERE option_id=${option}`.execute(admin);
    return (await rollForward(admin,control,manager,deployment,target,nextOption)).published!.deployment_revision_id;
  }
}
