import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { assignHermesJob, executeHermesAssignment } from '../workbench-execution/index.ts';
import { registerFixture } from './runtime-catalog.integration.ts';
import { Client, Pool } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { reconcileOnePreparation } from '../workbench-worker/preparations.ts';
import { writeFile, mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { checkModel, dedicatedProvider, reconcileModelCheck } from '../workbench-worker/model-checks.ts';
import type { ProjectPrincipal } from './index.ts';

// Exercise the public routes against the same authenticated service used to submit real commands.
export async function verifyConfigurationHttp(owner: Kysely<unknown>, rolloutWorker: Kysely<unknown>, manager: ProjectPrincipal,
  projectUrl: string, deployment: string, originalSession: string, previousRun: string,
  readerToken: string, managerToken: string, readerId: string, platformEpoch: string, ownerUrl: URL, provisionerUrl: URL, temp: string, ca: Buffer, longStream=false) {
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
  // The Supervisor retains at most a quarter of this allowance for previews.
  // 1,001 numbered Unicode deltas occupy 6,898 bytes before recovery.
  const outputBytes = longStream ? 32768 : 2048;
  const optionId = randomUUID();
  await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=true
    WHERE (organization_id,project_id,principal_id)=(${manager.organizationId},${manager.projectId},${manager.principalId})`.execute(owner);
  assert.equal((await request(url, readerToken)).status, 403);
  const initial = await get(await request(url, managerToken));
  assert.deepEqual(initial, { deployment_id: deployment, revision: 0, draft: null, published: null, binding_status: 'unpublished' });
  await sql`INSERT INTO harniqo.deployment_configuration_options
    (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
     image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes,tool_policy,memory_policy)
    SELECT organization_id,project_id,deployment_id,${optionId},execution_target_id,gen_random_uuid(),gen_random_uuid(),
      ${'sha256:' + 'a'.repeat(64)},'example/model',gen_random_uuid(),gen_random_uuid(),budget_policy_id,1,1024,8192,60,${outputBytes},
      '{"read_inputs":true,"write_output":"approval","clarify":false}'::jsonb,'workspace'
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
  const unverified=await get(await request(url+'/revisions',managerToken,'POST',{expected_revision:1},key),422);
  assert.equal(unverified.code,'CAPABILITY_UNSUPPORTED');
  const noMemory=await registerFixture(ownerUrl,{...options.options[0],memory_policy:undefined},'dedicated');
  assert.equal((await get(await request(url+'/revisions',managerToken,'POST',{expected_revision:1},key),422)).code,
    'CAPABILITY_UNSUPPORTED','a supported tool set alone does not prove memory');
  await sql`UPDATE harniqo.runtime_releases SET retired_at=now() WHERE id=${noMemory.id}`.execute(owner);
  await registerFixture(ownerUrl,options.options[0],'dedicated');
  await registerFixture(ownerUrl,options.options[0],'workspace_vm');
  assert.equal((await get(await request(url+'/revisions',managerToken,'POST',{expected_revision:1},key),409)).code,'MODEL_CHECK_REQUIRED');
  const option=options.options[0];
  await sql`INSERT INTO harniqo.deployment_preparation_hosts(login_role,organization_id,project_id,execution_target_id,platform_epoch)
    VALUES ('harniqo_provisioner',${manager.organizationId},${manager.projectId},${option.execution_target_id},${platformEpoch})
    ON CONFLICT DO NOTHING`.execute(owner);
  const refs=join(temp,'model-checks');
  await mkdir(join(refs,'endpoints',option.endpoint_ref),{recursive:true,mode:0o700});
  await mkdir(join(refs,'secrets'),{mode:0o700});
  await writeFile(join(refs,'endpoints',option.endpoint_ref,'base-url'),'https://provider.test:10074/v1',{mode:0o600});
  const secret=join(refs,'secrets',option.secret_ref);
  async function verifyDraft(base:string,projectId:string,option_id:string,expected_revision:number,fail=false) {
    const body={option_id,expected_revision}, checkKey=randomUUID();
    async function requestCheck() {return request(base+'/checks',managerToken,'POST',body,checkKey);}
    const pending=await get(await requestCheck());
    assert.equal(pending.status,'pending');
    assert.deepEqual(await get(await requestCheck()),pending);
    const db=new Client({connectionString:provisionerUrl.href});
    await db.connect();
    try {
      const scope={organizationId:manager.organizationId,projectId,executionTargetId:option.execution_target_id,platformEpoch};
      await writeFile(secret,fail?'wrong':'model-fixture',{mode:0o600});
      let calls=0;
      const consume=()=>reconcileModelCheck(db,scope,dedicatedProvider(refs),new AbortController().signal,
        async (claim,resolve,confirm,signal)=>{
          calls++;
          return checkModel(claim,resolve,confirm,signal,{ca,privateAddressExceptions:['127.0.0.1'],
            resolve:async ()=>[{address:'127.0.0.1',family:4}]});
        });
      assert.deepEqual((await Promise.all([consume(),consume()])).sort(),[false,true]);
      assert.equal(calls,1);
    } finally {await db.end();}
    const report=await get(await requestCheck());
    assert.equal(report.id,pending.id);
    assert.equal(report.status,fail?'credential_rejected':'passed');
    assert.deepEqual((await get(await request(base,managerToken))).model_check,report);
    assert.ok(!JSON.stringify(report).includes('model-fixture'));
    return report;
  }
  const checkBody={expected_revision:1,option_id:optionId};
  await get(await request(url+'/checks',readerToken,'POST',checkBody,randomUUID()),403);
  await get(await request(url+'/checks',managerToken,'POST',{...checkBody,base_url:'https://example.invalid'},randomUUID()),400);
  await get(await request(url+'/checks',managerToken,'POST',{...checkBody,expected_revision:0},randomUUID()),409);
  await verifyDraft(url,manager.projectId,optionId,1,true);
  await get(await request(url+'/revisions',managerToken,'POST',{expected_revision:1},key),409);
  const oldCheck=await verifyDraft(url,manager.projectId,optionId,1);
  await sql`UPDATE harniqo.model_checks SET completed_at=now()-interval '11 minutes' WHERE check_id=${oldCheck.id}`.execute(owner);
  assert.equal((await get(await request(url,managerToken))).model_check.status,'expired');
  await get(await request(url+'/revisions',managerToken,'POST',{expected_revision:1},key),409);
  await verifyDraft(url,manager.projectId,optionId,1);
  const requireClarification=(required:boolean)=>sql`UPDATE harniqo.deployment_admissions
    SET required_features=CASE WHEN ${required} THEN ARRAY['clarification'] ELSE '{}'::text[] END
    WHERE deployment_id=${deployment}`.execute(owner);
  await requireClarification(true);
  assert.equal((await get(await request(url+'/revisions',managerToken,'POST',{expected_revision:1},key),422)).code,
    'CAPABILITY_UNSUPPORTED');
  await requireClarification(false);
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
    assert.deepEqual(bound.configurationProfile.toolPolicy,option.tool_policy);
    assert.equal(bound.configurationProfile.memoryPolicy,'workspace');
    assert.equal(bound.configurationProfile.configurationSha256, published.published.configuration_sha256);
    assert.deepEqual(await bindConfiguration(client, spec), bound);
    await client.query('COMMIT');
  } finally { await client.end(); }
  const catalog = new URL('/v1/workbench/deployments?include_history=true', projectUrl).href;
  assert.partialDeepStrictEqual(await get(await request(catalog, readerToken)), {
    deployments: [{ id: deployment, session_id: newSession, has_previous_sessions: true, can_submit: false }],
  });
  const capabilities=()=>request(projectUrl+'/sessions/'+newSession+'/capabilities',readerToken).then(r=>get(r));
  const session=await capabilities();
  assert.deepEqual(session.disabled_by_policy,['clarification','mcp_tools']);
  assert.equal(session.memory_policy,'workspace');
  assert.deepEqual(session.required_capabilities,['new_session','workspace_memory']);
  await requireClarification(true);
  const blocked=await capabilities();
  assert.equal(blocked.release.features.clarification.status,'supported');
  assert.deepEqual(blocked.missing,['clarification']);
  await requireClarification(false);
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

  // A project with memberships and a budget, but no Sessions, targets or deployments.
  const project=randomUUID(), org=manager.organizationId, budget=randomUUID();
  const empty=projectUrl.slice(0,projectUrl.lastIndexOf('/')+1)+project+'/deployments';
  const readOnly=randomUUID();
  const ops=await import(new URL('../../../deploy/workbench/bootstrap.mjs',import.meta.url).href);
  const seed={
    profile:{organizationId:org,projectId:project,budgetPolicyId:budget},
    budget:{organizationRunLimit:2,projectRunLimit:5,concurrentLimit:1},
    identities:[manager.principalId,readerId,readOnly].map(principalId=>({
      issuer:'https://test.invalid',subject:randomUUID(),principalId,canRead:true,canSubmit:principalId===readerId,
    })),
  };
  ops.validateSeed(seed);
  const bootstrap=new Client({connectionString:ownerUrl.href});
  await bootstrap.connect();
  try {
    await bootstrap.query('BEGIN');
    await ops.seedDatabase(bootstrap,seed);
    await ops.changeDeploymentPermission(bootstrap,['grant',org,project,manager.principalId]);
    for (const [action,changed] of [['grant',true],['grant',false],['revoke',true]] as const) {
      assert.deepEqual(await ops.changeDeploymentPermission(bootstrap,[action,org,project,manager.principalId],true),{
        organizationId:org,projectId:project,principalId:manager.principalId,canApprove:action==='grant',changed,
      });
    }
    await ops.seedDatabase(bootstrap,seed);
    await bootstrap.query('COMMIT');
  } finally {await bootstrap.end();}
  const content='---\nname: outline\ndescription: Summarize the request\n---\nReturn a numbered outline.';
  const skill={name:'outline',version:'1.0.0',sha256:createHash('sha256').update(content).digest('hex')};
  const template={...options.options[0],option_id:randomUUID(),budget_policy_id:budget,skills:[skill],memory_policy:'disabled',
    tool_policy:{read_inputs:false,write_output:'disabled',clarify:false}};
  const {manageConfigurationOption,installSkill}=await import(new URL('../../../deploy/workbench/configuration-option.mjs',import.meta.url).href);
  const configure=async (action:string)=>{
    const db=new Client({connectionString:ownerUrl.href});
    await db.connect();
    try {
      await db.query('BEGIN');
      await manageConfigurationOption(db,[action,org,project,'project',template.option_id],async ()=>JSON.stringify(template));
      if (action==='approve') await ops.registerPreparationHost(db,['grant',org,project,template.execution_target_id,platformEpoch]);
      await db.query('COMMIT');
    } finally {await db.end();}
  };
  const installer=new Client({connectionString:ownerUrl.href});
  await installer.connect();
  try {
    const install=(pid:string,body=content,hash=skill.sha256)=>installSkill(installer,
      [org,pid,skill.name,skill.version,hash,'private'],async()=>body);
    await assert.rejects(install(project,content+'!'),/SKILL_HASH_MISMATCH/);
    await install(manager.projectId);
    await assert.rejects(configure('approve'),/unavailable project skill/);
    const {registerInstallation,manageMcp}=await import(new URL('../../../deploy/workbench/mcp.mjs',import.meta.url).href);
    const {mcpDigest}=await import('../../model-egress/mcp.ts');
    const metadata={name:'reports',version:'1.2.0',skills:[skill],endpoint_ref:randomUUID(),secret_ref:randomUUID(),
      secret_version:1,route_sha256:'b'.repeat(64),protocol:'2025-11-25',tools:[{name:'lookup',sha256:'c'.repeat(64)}]};
    const manifest={...metadata,manifest_sha256:mcpDigest(metadata)};
    const directory=empty.replace(/deployments$/u,'mcp-installations');
    await assert.rejects(registerInstallation(installer,org,project,manifest),/unavailable project skill/);
    assert.deepEqual(await install(project),skill);
    const record=await registerInstallation(installer,org,project,manifest);
    assert.deepEqual(await registerInstallation(installer,org,project,manifest),record);
    assert.equal((await request(directory,readerToken)).status,403);
    assert.deepEqual(await get(await request(projectUrl+'/mcp-installations',managerToken)),{installations:[],next_cursor:null});
    const one=await get(await request(directory,managerToken));
    assert.deepEqual(one.installations,[{...manifest,installation_id:record.installation_id,
      verified_at:one.installations[0].verified_at,revoked_at:null}]);
    const rotated={...metadata,secret_version:2,route_sha256:'a'.repeat(64)};
    const newer=await registerInstallation(installer,org,project,{...rotated,manifest_sha256:mcpDigest(rotated)});
    const page=await get(await request(directory+'?limit=1',managerToken));
    assert.equal(page.installations.length,1);
    assert.equal(page.next_cursor,page.installations[0].installation_id);
    const last=await get(await request(directory+'?cursor='+page.next_cursor,managerToken));
    assert.equal(last.next_cursor,null);
    assert.deepEqual([page.next_cursor,last.installations[0].installation_id],[record.installation_id,newer.installation_id].sort());
    const revoke=(pid:string)=>manageMcp(['revoke',org,pid,record.installation_id],null,(fn:Function)=>fn(installer));
    await assert.rejects(revoke(manager.projectId),/MCP_INSTALLATION_UNAVAILABLE/);
    assert.deepEqual(await revoke(project),await revoke(project));
    await assert.rejects(registerInstallation(installer,org,project,manifest),/MCP_REVOKED/);
    await assert.rejects(installer.query('UPDATE harniqo.mcp_installations SET revoked_at=NULL,revoked_by=NULL WHERE installation_id=$1',
      [record.installation_id]),/immutable MCP/);
    const rows=(await get(await request(directory,managerToken))).installations;
    assert.ok(rows.find((row:{secret_version:number})=>row.secret_version===1).revoked_at);
    assert.equal(rows.find((row:{secret_version:number})=>row.secret_version===2).revoked_at,null);
    assert.deepEqual(await install(project),skill);
    assert.deepEqual(await install(project),skill);
    await assert.rejects(install(project,content+'!',createHash('sha256').update(content+'!').digest('hex')),/SKILL_VERSION_CONFLICT/);
  } finally {await installer.end();}
  await configure('approve');
  assert.deepEqual(await get(await request(empty,managerToken)),{deployments:[],next_cursor:null});
  const label={name:'研发助手'},createKey=randomUUID();
  await get(await request(empty,readerToken,'POST',label,createKey),403);
  await get(await request(empty,managerToken,'POST',{...label,secret:'forbidden'},createKey),400);
  const create=()=>getRequest(empty,label,createKey);
  function getRequest(path:string,data:object,key:string,status=200) {
    return request(path,managerToken,'POST',data,key).then(res=>get(res,status));
  }
  const [created,replay]=await Promise.all([create(),create()]);
  assert.deepEqual(created,replay);
  assert.equal(created.name,label.name);
  assert.equal((await getRequest(empty,{name:'other'},createKey,409)).code,'IDEMPOTENCY_CONFLICT');
  assert.equal((await getRequest(empty,label,randomUUID(),409)).code,'REVISION_CONFLICT');
  const path=empty+'/'+created.deployment_id;
  const firstPath=path+'/first-preparations';
  const available=await get(await request(path+'/configuration/options',managerToken));
  assert.deepEqual(available.options,[template]);
  await get(await request(path+'/configuration/draft',managerToken,'PUT',{option_id:template.option_id,expected_revision:0},randomUUID()));
  await verifyDraft(path+'/configuration',project,template.option_id,1);
  await sql`UPDATE harniqo.deployment_admissions SET required_features=ARRAY['workspace_memory']
    WHERE deployment_id=${created.deployment_id}`.execute(owner);
  assert.equal((await getRequest(path+'/configuration/revisions',{expected_revision:1},randomUUID(),422)).code,
    'CAPABILITY_UNSUPPORTED','deployment requirements cannot override a disabled memory policy');
  await sql`UPDATE harniqo.deployment_admissions SET required_features='{}'
    WHERE deployment_id=${created.deployment_id}`.execute(owner);
  const revision=await getRequest(path+'/configuration/revisions',{expected_revision:1},randomUUID());
  assert.deepEqual(revision.published.option,template);
  const o=template, limits=o.limits;
  assert.equal(revision.published.configuration_sha256,createHash('sha256').update(['harniqo.configuration.v4',
    org,project,created.deployment_id,o.option_id,o.execution_target_id,o.harness_release_id,o.adapter_release_id,
    o.image_digest,o.model,o.endpoint_ref,o.secret_ref,budget,limits.vcpus,limits.memory_mib,limits.disk_mib,
    limits.wall_time_seconds,limits.max_output_bytes,false,'disabled',false,'outline@1.0.0:'+skill.sha256,'disabled'].join('\n')).digest('hex'));
  const grant={principal_id:readerId,deployment_revision_id:revision.published.deployment_revision_id};
  assert.deepEqual((await get(await request(firstPath,managerToken))).members,[{principal_id:readerId}]);
  await get(await request(firstPath,readerToken),403);
  await getRequest(firstPath,{...grant,principal_id:readOnly},randomUUID(),403);
  await getRequest(firstPath,{...grant,deployment_revision_id:published.published.deployment_revision_id},randomUUID(),409);
  await getRequest(path+'/preparations',grant,randomUUID(),403);
  const grantKey=randomUUID();
  const [queued,retried]=await Promise.all([getRequest(firstPath,grant,grantKey),getRequest(firstPath,grant,grantKey)]);
  assert.deepEqual(queued,retried);
  assert.equal(queued.state,'queued');
  await getRequest(firstPath,grant,randomUUID(),409);
  assert.deepEqual((await get(await request(firstPath,managerToken))).members,[]);
  assert.deepEqual((await get(await request(path+'/preparation-members',managerToken))).members,[{principal_id:readerId}]);
  const visible=(await get(await request(catalog,readerToken))).deployments.filter((x:{id:string})=>x.id===created.deployment_id);
  assert.equal(visible.length,1);
  assert.equal(visible[0].can_submit,false);
  assert.equal(visible[0].has_previous_sessions,undefined);
  const registry=await sql`SELECT 1 FROM harniqo.deployment_preparations p JOIN harniqo.run_targets t USING(session_id)
    WHERE p.preparation_id=${queued.preparation_id} AND harniqo.preparation_denial(p) IS NULL`.execute(owner);
  assert.equal(registry.rows.length,1);
  const host=new Client({connectionString:provisionerUrl.href});
  await host.connect();
  try {
    const claim=(await host.query('SELECT harniqo.claim_preparation($1,$2,$3,$4) AS item',
      [org,project,template.execution_target_id,platformEpoch])).rows[0].item;
    assert.equal(claim.preparation_id,queued.preparation_id);
    assert.deepEqual(claim.skill_documents,[{...skill,content}]);
    assert.equal(claim.binding.runtimeInstanceId,queued.runtime_instance_id);
    const advance=async (action:string)=>(await host.query('SELECT harniqo.advance_preparation($1,$2,$3,NULL) AS ok',
      [queued.preparation_id,claim.lease_token,action])).rows[0].ok;
    assert.equal(await advance('bind'),true);
    const guarded=await sql`UPDATE harniqo.run_targets SET accepts_files=true
      WHERE deployment_revision_id=${grant.deployment_revision_id} RETURNING accepts_files`.execute(owner);
    assert.deepEqual(guarded.rows,[{accepts_files:false}]);
    assert.equal(await advance('ready'),false,'binding alone cannot establish readiness');
  } finally {await host.end();}
  await configure('withdraw');
  assert.deepEqual((await get(await request(path+'/configuration/options',managerToken))).options,[]);
  await configure('approve');
  assert.deepEqual((await get(await request(path+'/configuration/options',managerToken))).options,[template]);
  // A replacement is published before the old option can leave this deployment's catalog.
  const separate=await getRequest(empty,{name:'版本历史'},randomUUID());
  const config=empty+'/'+separate.deployment_id+'/configuration';
  const versions=config+'/revisions', retire=config+'/retirements';
  const save=(option_id:string,expected_revision:number,status=200)=>
    request(config+'/draft',managerToken,'PUT',{option_id,expected_revision},randomUUID()).then(res=>get(res,status));
  await get(await request(versions,readerToken),403);
  assert.deepEqual((await get(await request(versions,managerToken))).revisions,[]);
  await save(template.option_id,0);
  await verifyDraft(config,project,template.option_id,1);
  const before=await getRequest(versions,{expected_revision:1},randomUUID());
  await getRequest(retire,{expected_revision:2,option_id:template.option_id},randomUUID(),409);
  const replacement=randomUUID();
  const update=content+'\nUse short headings.';
  const nextSkill={...skill,version:'2.0.0',sha256:createHash('sha256').update(update).digest('hex')};
  const operator=new Client({connectionString:ownerUrl.href});
  await operator.connect();
  try {
    await installSkill(operator,[org,project,nextSkill.name,nextSkill.version,nextSkill.sha256,'private'],async()=>update);
    await manageConfigurationOption(operator,['approve',org,project,separate.deployment_id,'private'],
      async()=>JSON.stringify({...template,option_id:replacement,skills:[nextSkill],memory_policy:'workspace',limits:{...template.limits,max_output_bytes:4096}}));
  } finally {await operator.end();}
  await save(replacement,2);
  await getRequest(versions,{expected_revision:3},randomUUID(),409);
  await verifyDraft(config,project,replacement,3);
  // Direct replacement must not bypass a drain, even after a successful check.
  await getRequest(versions,{expected_revision:3},randomUUID(),409);
  const jobs=config+'/rollouts';
  const start={action:'start',expected_revision:3,option_id:replacement};
  const beginKey=randomUUID();
  await get(await request(jobs,readerToken,'POST',start,beginKey),403);
  await getRequest(jobs,{...start,force:true},beginKey,400);
  assert.equal((await get(await request(jobs,managerToken))).job,null);
  const begin=()=>getRequest(jobs,start,beginKey);
  const [accepted,repeated]=await Promise.all([begin(),begin()]);
  assert.deepEqual(accepted,repeated);
  assert.partialDeepStrictEqual(accepted.job,{state:'draining',source_revision_id:before.published.deployment_revision_id,
    rollback_revision_id:null,requires_data_check:false,option_id:replacement});
  const resume=empty+'/'+separate.deployment_id+'/admission';
  const policy=await get(await request(resume,managerToken));
  assert.equal(policy.mode,'draining');
  await get(await request(resume,managerToken,'PUT',{mode:'accepting',expected_revision:policy.revision},randomUUID()),409);
  await save(template.option_id,3,409);
  await getRequest(jobs,start,randomUUID(),409);
  const advance={action:'advance',job_id:accepted.job.id,expected_state:'draining'};
  await getRequest(jobs,advance,beginKey,409);
  const advanceKey=randomUUID();
  const switching=await getRequest(jobs,advance,advanceKey);
  assert.equal(switching.job.state,'preparing');
  assert.deepEqual(await getRequest(jobs,advance,advanceKey),switching);
  await getRequest(jobs,advance,randomUUID(),409);
  const completed=await getRequest(jobs,{...advance,expected_state:'preparing'},randomUUID());
  assert.equal(completed.job.state,'completed');
  assert.deepEqual(await get(await request(jobs,managerToken)),completed);
  assert.deepEqual(await begin(),accepted);
  const after=await get(await request(config,managerToken));
  assert.equal(completed.job.target_revision_id,after.published.deployment_revision_id);
  await get(await request(resume,managerToken,'PUT',{mode:'accepting',expected_revision:policy.revision},randomUUID()));
  assert.equal(before.published.option.memory_policy,'disabled');
  assert.equal(after.published.option.memory_policy,'workspace');
  assert.deepEqual(after.published.option.skills,[nextSkill]);
  assert.deepEqual(before.published.option.skills,[skill]);
  const page=await get(await request(versions+'?limit=1',managerToken));
  assert.equal(page.next_cursor,after.published.deployment_revision_id);
  assert.partialDeepStrictEqual(page.revisions,[{...after.published,retirement:null}]);
  await get(await request(versions+'?cursor='+revision.published.deployment_revision_id,managerToken),400);
  // Restoring a historical option creates a fresh revision and leaves both
  // original snapshots addressable. Cancellation must leave the head intact.
  await save(template.option_id,4);
  const restore={action:'start',expected_revision:5,option_id:template.option_id};
  const cancelled=await getRequest(jobs,restore,randomUUID());
  assert.equal(cancelled.job.rollback_revision_id,before.published.deployment_revision_id);
  const halt={action:'cancel',job_id:cancelled.job.id,expected_state:'draining'};
  assert.equal((await getRequest(jobs,halt,randomUUID())).job.state,'cancelled');
  assert.deepEqual((await get(await request(config,managerToken))).published,after.published);
  async function restoreOption(id:string,rev:number,previous:string) {
    const begin=await getRequest(jobs,{action:'start',expected_revision:rev,option_id:id},randomUUID());
    assert.equal(begin.job.rollback_revision_id,previous);
    const cmd={action:'advance',job_id:begin.job.id,expected_state:'draining'};
    assert.equal((await getRequest(jobs,cmd,randomUUID(),409)).code,'MODEL_CHECK_REQUIRED');
    assert.equal((await get(await request(jobs,managerToken))).job.state,'draining');
    await verifyDraft(config,project,id,rev);
    const bound=await getRequest(jobs,cmd,randomUUID());
    assert.notEqual(bound.job.target_revision_id,previous);
    await getRequest(jobs,{...cmd,expected_state:'preparing'},randomUUID());
    return get(await request(config,managerToken));
  }
  const restored=await restoreOption(template.option_id,5,before.published.deployment_revision_id);
  assert.deepEqual(restored.published.option,before.published.option);
  assert.equal(restored.published.configuration_sha256,before.published.configuration_sha256);
  await save(replacement,6);
  const latest=await restoreOption(replacement,7,after.published.deployment_revision_id);
  const remove={option_id:template.option_id,expected_revision:8},operation=randomUUID();
  await get(await request(retire,readerToken,'POST',remove,operation),403);
  await getRequest(retire,{...remove,expected_revision:3},operation,409);
  await getRequest(retire,{...remove,extra:true},operation,400);
  const [one,two]=await Promise.all([getRequest(retire,remove,operation),getRequest(retire,remove,operation)]);
  assert.deepEqual(one,two);
  assert.deepEqual(one,{...latest,revision:9});
  await getRequest(retire,{...remove,option_id:replacement},operation,409);
  await configure('approve');
  assert.equal((await save(template.option_id,9,409)).code,'CONFIGURATION_UNAVAILABLE');
  const prior=await get(await request(versions+'?cursor='+page.next_cursor,managerToken));
  assert.equal(prior.next_cursor,null);
  assert.partialDeepStrictEqual(prior.revisions,[{...before.published,published_by:manager.principalId,
    retirement:{principal_id:manager.principalId}}]);
  assert.deepEqual((await get(await request(config+'/options',managerToken))).options.map((o:{option_id:string})=>o.option_id),[replacement]);
  assert.deepEqual((await get(await request(path+'/configuration/options',managerToken))).options,[template]);
  // Changing the runtime requires a matching operator check. The project
  // manager cannot attest compatibility or force the job through this API.
  const binary={...template,option_id:randomUUID(),adapter_release_id:randomUUID()};
  const authority=new Client({connectionString:ownerUrl.href});
  await authority.connect();
  try {
    await manageConfigurationOption(authority,['approve',org,project,separate.deployment_id,'private'],async()=>JSON.stringify(binary));
  } finally { await authority.end(); }
  await save(binary.option_id,9);
  const binaryJob=await getRequest(jobs,{action:'start',expected_revision:10,option_id:binary.option_id},randomUUID());
  assert.equal(binaryJob.job.requires_data_check,true);
  const gate={action:'advance',expected_state:'draining',job_id:binaryJob.job.id};
  const awaitingData=await getRequest(jobs,gate,randomUUID());
  assert.equal(awaitingData.job.state,'awaiting_data');
  const resumeJob={...gate,expected_state:'awaiting_data'};
  await getRequest(jobs,{...resumeJob,data_checked:true},randomUUID(),400);
  assert.equal((await getRequest(jobs,resumeJob,randomUUID(),409)).code,'CONFIGURATION_UNAVAILABLE');
  assert.deepEqual((await get(await request(config,managerToken))).published,latest.published);
  const checker=new Client({connectionString:ownerUrl.href});
  const {manageRuntime}=await import(new URL('../../../deploy/workbench/runtime-catalog.mjs',import.meta.url).href);
  await checker.connect();
  try {
    const scope=[org,project,separate.deployment_id];
    // The test database can run on a VM whose clock leads the test client.
    // Wait for the real lower bound before producing the evidence timestamp.
    const evidenceTime=async(id:string)=>{
      const {rows}=await checker.query("SELECT date_trunc('milliseconds',changed_at) AS since FROM harniqo.deployment_rollouts WHERE id=$1",[id]);
      const delta=rows[0].since.getTime()-Date.now();
      assert.ok(delta<2000,'rollout fixture database clock leads by '+delta+' ms');
      if(delta>0) await new Promise(resolve=>setTimeout(resolve,delta+1));
      return new Date().toISOString();
    };
    const inspect=(id:string,ids=scope)=>manageRuntime(checker,['inspect-rollout',...ids,id]);
    const verify=(id:string,report:object,hash?:string)=>{
      const text=JSON.stringify(report);
      return manageRuntime(checker,['verify-compatible',...scope,id,'private',
        hash??createHash('sha256').update(text).digest('hex')],async()=>text);
    };
    await assert.rejects(inspect(gate.job_id),/NOT_CHECKABLE/);
    const release=await registerFixture(ownerUrl,binary,'dedicated');
    await assert.rejects(inspect(gate.job_id,[org,randomUUID(),separate.deployment_id]),/NOT_CHECKABLE/);
    const {subject}=await inspect(gate.job_id);
    assert.equal(subject.releases.target.id,release.id);
    assert.equal(subject.source_id,latest.published.deployment_revision_id);
    const proof={subject,suite:'harniqo.runtime-data-compatibility.v1',tested_at:await evidenceTime(gate.job_id),
      result:'passed',source_format_sha256:'a'.repeat(64),target_format_sha256:'a'.repeat(64),
      passed:['source_to_target','target_to_source','workspace_ownership','session_history','artifact_read']};
    await assert.rejects(verify(gate.job_id,proof,'0'.repeat(64)),/DIGEST_MISMATCH/);
    for (const override of [{subject:{...subject,platform_epoch:randomUUID()}},{subject:{...subject,source_id:randomUUID()}},
      {tested_at:new Date(0).toISOString()},{passed:proof.passed.slice(1)},{result:'failed'},{target_format_sha256:'b'.repeat(64)}])
      await assert.rejects(verify(gate.job_id,{...proof,...override}),/EVIDENCE_MISMATCH/);
    const receipt=await verify(gate.job_id,proof);
    assert.deepEqual(await verify(gate.job_id,proof),receipt);
    await assert.rejects(verify(gate.job_id,{...proof,extra:true}),/CHECK_CONFLICT/);
    const checked=async()=> (await get(await request(jobs,managerToken))).job.data_checked;
    assert.equal(await checked(),true);
    await manageRuntime(checker,['retire',release.id]);
    await registerFixture(ownerUrl,binary,'dedicated');
    assert.equal(await checked(),false);
    await getRequest(jobs,resumeJob,randomUUID(),409);
    await getRequest(jobs,{...resumeJob,action:'cancel'},randomUUID());
    const fresh=await getRequest(jobs,{action:'start',expected_revision:10,option_id:binary.option_id},randomUUID());
    const id=fresh.job.id;
    await getRequest(jobs,{...gate,job_id:id},randomUUID());
    await assert.rejects(verify(id,proof),/EVIDENCE_MISMATCH/);
    const current=await inspect(id);
    await verify(id,{...proof,subject:current.subject,tested_at:await evidenceTime(id)});
    await verifyDraft(config,project,binary.option_id,10);
    assert.equal((await getRequest(jobs,{...resumeJob,job_id:id},randomUUID())).job.state,'preparing');
    assert.equal((await getRequest(jobs,{...gate,job_id:id,expected_state:'preparing'},randomUUID())).job.state,'completed');
    assert.equal((await get(await request(config,managerToken))).published.option.adapter_release_id,binary.adapter_release_id);
    await assert.rejects(inspect(id),/NOT_CHECKABLE/);
  } finally {await checker.end();}
  // Fail after publication on the deployment with an existing member. The
  // recovery must fence stale leases, but preserve its original workspace.
  const upgraded={...template,option_id:randomUUID(),limits:{...template.limits,max_output_bytes:4096}};
  const admin=new Client({connectionString:ownerUrl.href});
  const worker=new Client({connectionString:provisionerUrl.href});
  await admin.connect();
  await worker.connect();
  try {
    await manageConfigurationOption(admin,['approve',org,project,created.deployment_id,'private'],async()=>JSON.stringify(upgraded));
    const base=path+'/configuration',rollouts=base+'/rollouts';
    const getJob=async()=>(await get(await request(rollouts,managerToken))).job;
    const claim=async()=>(await worker.query('SELECT harniqo.claim_preparation($1,$2,$3,$4) AS item',
      [org,project,template.execution_target_id,platformEpoch])).rows[0].item;
    const finish=async(p:{preparation_id:string;lease_token:string},action:string)=>(await worker.query(
      'SELECT harniqo.advance_preparation($1,$2,$3,NULL) AS ok',[p.preparation_id,p.lease_token,action])).rows[0].ok;
    const snapshot=async()=>(await admin.query('SELECT session_id,workspace_id,principal_id,deployment_revision_id FROM harniqo.run_targets WHERE deployment_id=$1 AND enabled',
      [created.deployment_id])).rows;
    const source=await snapshot();
    assert.equal(source.length,1);
    const draft={option_id:upgraded.option_id,expected_revision:2};
    await get(await request(base+'/draft',managerToken,'PUT',draft,randomUUID()));
    await verifyDraft(base,project,upgraded.option_id,3);
    const job=(await getRequest(rollouts,{...draft,expected_revision:3,action:'start'},randomUUID())).job;
    const advanceJob=(job_id:string,expected_state:string,status=200)=>
      getRequest(rollouts,{action:'advance',job_id,expected_state},randomUUID(),status);
    const changing=(await advanceJob(job.id,'draining')).job;
    assert.partialDeepStrictEqual(changing,{state:'preparing',members:1,ready_members:0});
    const lease=await claim();
    assert.equal(lease.binding.deploymentRevisionId,changing.target_revision_id);
    const recover={action:'recover',expected_state:'preparing',job_id:changing.id,
      source_revision_id:changing.source_revision_id,target_revision_id:changing.target_revision_id};
    const recoverKey=randomUUID();
    await get(await request(rollouts,readerToken,'POST',recover,recoverKey),403);
    await getRequest(jobs,recover,recoverKey,409);
    await getRequest(rollouts,{...recover,source_revision_id:randomUUID()},recoverKey,409);
    await getRequest(rollouts,{...recover,target_revision_id:randomUUID()},recoverKey,409);
    const submitRecovery=()=>getRequest(rollouts,recover,recoverKey);
    const [firstRecovery,secondRecovery]=await Promise.all([submitRecovery(),submitRecovery()]);
    assert.deepEqual(firstRecovery,secondRecovery);
    assert.partialDeepStrictEqual(firstRecovery.job,{state:'draining',recovery_of:changing.id,
      source_revision_id:changing.target_revision_id,rollback_revision_id:changing.source_revision_id,
      configuration_sha256:revision.published.configuration_sha256});
    assert.equal(await finish(lease,'bind'),false);
    assert.equal((await get(await request(path+'/preparations/'+lease.preparation_id,managerToken))).diagnostic_code,'configuration_changed');
    assert.deepEqual(await snapshot(),source);
    const abort={action:'cancel',expected_state:'draining',job_id:firstRecovery.job.id};
    const abortKey=randomUUID();
    const receipt=await getRequest(rollouts,abort,abortKey);
    assert.equal(receipt.job.state,'cancelled');
    const resumed=await getJob();
    assert.partialDeepStrictEqual(resumed,{state:'preparing',resumed_from:changing.id,target_revision_id:changing.target_revision_id});
    assert.deepEqual(await getRequest(rollouts,abort,abortKey),receipt);
    assert.deepEqual(await getJob(),resumed);
    await advanceJob(changing.id,'preparing',409);
    assert.deepEqual(await submitRecovery(),firstRecovery);
    const policy=await get(await request(path+'/admission',managerToken));
    assert.equal(policy.mode,'draining');
    await get(await request(path+'/admission',managerToken,'PUT',{mode:'accepting',expected_revision:policy.revision},randomUUID()),409);
    const retry=(await getRequest(rollouts,{...recover,job_id:resumed.id},randomUUID())).job;
    assert.equal((await advanceJob(retry.id,'draining',409)).code,'MODEL_CHECK_REQUIRED');
    const frozen=await get(await request(base,managerToken));
    assert.deepEqual(frozen.draft,template);
    await verifyDraft(base,project,template.option_id,frozen.revision);
    const installing=(await advanceJob(retry.id,'draining')).job;
    assert.equal(installing.recovery_of,resumed.id);
    assert.notEqual(installing.target_revision_id,changing.source_revision_id);
    const fresh=await claim();
    assert.equal(fresh.binding.deploymentRevisionId,installing.target_revision_id);
    assert.equal(await finish(fresh,'bind'),true);
    await advanceJob(retry.id,'preparing',409);
    await admin.query("UPDATE harniqo.hermes_execution_bindings SET ready_until=now()+interval '1 minute',configuration_confirmed_until=now()+interval '1 minute' WHERE runtime_instance_id=$1",
      [fresh.binding.runtimeInstanceId]);
    assert.equal(await finish(fresh,'ready'),true);
    const done=await advanceJob(retry.id,'preparing');
    assert.partialDeepStrictEqual(done.job,{state:'completed',members:1,ready_members:1});
    assert.equal((await get(await request(path+'/admission',managerToken))).mode,'draining');
    const old=await admin.query('SELECT session_id,workspace_id,principal_id,deployment_revision_id FROM harniqo.run_targets WHERE session_id=$1 AND superseded',[source[0].session_id]);
    assert.deepEqual(old.rows,source);
    assert.notEqual((await snapshot())[0].workspace_id,source[0].workspace_id);
    // A second principal joins before the incompatible upgrade. Neither
    // claim order nor the order of a backup manifest identifies its owner.
    const makeReady=async (lease:typeof fresh)=>{
      await admin.query("UPDATE harniqo.hermes_execution_bindings SET ready_until=now()+interval '1 minute',configuration_confirmed_until=now()+interval '1 minute' WHERE runtime_instance_id=$1",
        [lease.binding.runtimeInstanceId]);
      assert.equal(await finish(lease,'ready'),true);
    };
    await admin.query('UPDATE harniqo.project_memberships SET can_submit=true WHERE (organization_id,project_id,principal_id)=($1,$2,$3)',
      [org,project,manager.principalId]);
    const added=await getRequest(firstPath,{principal_id:manager.principalId,deployment_revision_id:done.job.target_revision_id},randomUUID());
    const second=await claim();
    assert.equal(second.preparation_id,added.preparation_id);
    assert.equal(second.binding.principalId,manager.principalId);
    assert.equal(await finish(second,'bind'),true);
    await makeReady(second);
    const originals=await snapshot();
    assert.equal(originals.length,2);
    // The other project's offline stop still holds its reservation. Allocate
    // two more admissions and one concurrent slot for this isolated project.
    await admin.query('UPDATE harniqo.workbench_organization_budgets SET run_limit=4,concurrent_limit=2 WHERE organization_id=$1',[org]);
    const admission=await get(await request(path+'/admission',managerToken));
    await get(await request(path+'/admission',managerToken,'PUT',{mode:'accepting',expected_revision:admission.revision},randomUUID()));
    const memberProject=empty.slice(0,-'/deployments'.length);
    const submit=async(principalId:string,token:string)=>{
      const deployments=(await get(await request(catalog,token))).deployments;
      const target=deployments.find((d:{id:string})=>d.id===created.deployment_id);
      assert.equal(target.session_id,originals.find(row=>row.principal_id===principalId)!.session_id);
      const {deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,session_id}=target;
      const prompt='member instruction '+randomUUID();
      const send=async(status:number)=>get(await request(memberProject+'/sessions/'+session_id+'/runs',token,'POST',
        {deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,prompt,required_capabilities:[]},randomUUID()),status);
      const {run_id,command_id}=await send(202);
      const assignment={organizationId:org,projectId:project,principalId,runId:run_id,commandId:command_id};
      assert.equal(await assignHermesJob(rolloutWorker,assignment),'assigned');
      const runUrl=memberProject+'/runs/'+run_id;
      const stop=async()=>{
        await get(await request(runUrl+'/stop',token,'POST',{reason:'user_requested',expected_run_revision:2},randomUUID()),202);
        assert.equal(await executeHermesAssignment(rolloutWorker,assignment,async()=>assert.fail('cancelled before start')),'terminal');
      };
      return {principalId,token,runUrl,run_id,session_id,deployment_revision_id,prompt,send,stop};
    };
    const firstCommand=await submit(readerId,readerToken);
    await firstCommand.stop();
    const active=await submit(manager.principalId,managerToken);
    const verifyHistory=async()=>{
      for(const command of [firstCommand,active]){
        const {principalId,token,session_id,deployment_revision_id,run_id,runUrl,prompt}=command;
        const deployments=(await get(await request(catalog,token))).deployments;
        const own=deployments.filter((d:{id:string})=>d.id===created.deployment_id);
        assert.equal(own.length,1);
        assert.equal(own[0].session_id,(await snapshot()).find(row=>row.principal_id===principalId)!.session_id);
        assert.equal(own[0].has_previous_sessions,true);
        const list=memberProject+'/sessions/'+own[0].session_id+'/runs?include_deployment_history=true';
        const {runs}=await get(await request(list,token));
        assert.equal(runs.length,1);
        assert.partialDeepStrictEqual(runs[0],{id:run_id,session_id});
        assert.partialDeepStrictEqual(await get(await request(runUrl+'?include_prompt=true',token)),
          {run:{id:run_id,session_id,deployment_revision_id,state:'cancelled'},prompt});
        const other=command===active?firstCommand:active;
        await get(await request(other.runUrl+'?include_prompt=true',token),404);
      }
    };
    await manageConfigurationOption(admin,['approve',org,project,created.deployment_id,'private'],async()=>JSON.stringify(binary));
    const head=await get(await request(base,managerToken));
    const saved=await get(await request(base+'/draft',managerToken,'PUT',
      {option_id:binary.option_id,expected_revision:head.revision},randomUUID()));
    const backupJob=(await getRequest(rollouts,{action:'start',expected_revision:saved.revision,option_id:binary.option_id},randomUUID())).job;
    const backupPlan=()=>manageRuntime(admin,['plan-backup',org,project,created.deployment_id,backupJob.id]);
    await assert.rejects(backupPlan(),/NOT_CHECKABLE/);
    assert.equal((await advanceJob(backupJob.id,'draining',409)).code,'DEPLOYMENT_DRAINING');
    assert.equal((await firstCommand.send(409)).code,'DEPLOYMENT_DRAINING');
    assert.equal((await get(await request(active.runUrl,managerToken))).run.revision,2);
    await active.stop();
    await advanceJob(backupJob.id,'draining');
    const {plan}=await backupPlan();
    assert.equal(plan.subject.source_id,done.job.target_revision_id);
    const members=[fresh,second].map(({preparation_id,binding:b})=>({
      principal_id:b.principalId,session_id:b.sessionId,workspace_id:b.workspaceId,
      input_snapshot_id:b.inputSnapshotId,runtime_instance_id:b.runtimeInstanceId,preparation_id,
    })).sort((a,b)=>a.workspace_id.localeCompare(b.workspace_id));
    assert.deepEqual(plan.sessions,members);
    const {qualifyTransfer,copyRolloutData}=await import(new URL('../../../deploy/workbench/rollout-data.mjs',import.meta.url).href);
    const {nativeFormat,workspaceArchive}=await import(new URL('../../../deploy/workbench/rollout-export.mjs',import.meta.url).href);
    const {installWorkspace}=await import(new URL('../../../deploy/workbench/managed-materialization.mjs',import.meta.url).href);
    const stateRoot=await realpath(temp),store=join(stateRoot,'transfers');
    await mkdir(store,{mode:0o700});
    const files:{workspace_id:string;sha256:string;bytes:number}[]=[];
    for (const {workspace_id,principal_id,session_id} of members) {
      const tree=join(store,workspace_id);
      await mkdir(tree,{mode:0o700});
      for (const name of ['home','workspace']) await mkdir(join(tree,name),{mode:0o700});
      await writeFile(join(tree,'home','state.db'),session_id);
      await writeFile(join(tree,'workspace','owner.txt'),principal_id);
      files.push({workspace_id,...await workspaceArchive('pack',tree,join(store,workspace_id+'.bin'))});
    }
    const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
    const backup=JSON.stringify({schema:'harniqo.workspace-export.v1',consistency:'application',
      format_sha256:nativeFormat(plan.subject.releases.source),plan,files});
    await writeFile(join(store,'backup.json'),backup,{mode:0o600});
    await copyRolloutData(['restore-copy',store,join(store,hash(backup)),hash(backup)],async()=>plan);
    const install=async(lease:typeof fresh,procedure:'migration'|'restore',job_id:string)=>{
      const {principalId,workspaceId}=lease.binding;
      const member=members.find(m=>m.principal_id===principalId)!;
      const archive=files.find(f=>f.workspace_id===member.workspace_id);
      assert.partialDeepStrictEqual(lease.installation,{archive,job_id,principal_id:principalId,workspace_id:workspaceId,
        source_revision_id:plan.subject.source_id,procedure,backup_sha256:hash(backup)});
      const target=join(store,workspaceId);
      await installWorkspace({stateRoot},lease,target,[],{binding:lease.binding},false);
      assert.equal(await readFile(join(target,'workspace','owner.txt'),'utf8'),principalId);
      const state=procedure==='restore'?'state.db':'sessions.db';
      assert.equal(await readFile(join(target,'home',state),'utf8'),member.session_id);
      await assert.rejects(readFile(join(target,'home',state==='state.db'?'sessions.db':'state.db')),{code:'ENOENT'});
    };
    async function transaction(fn:(db:Client)=>Promise<unknown>) {
      await admin.query('BEGIN');
      try { const result=await fn(admin); await admin.query('COMMIT'); return result; }
      catch (error) {await admin.query('ROLLBACK'); throw error;}
    }
    // The test database may run in a VM whose wall clock is slightly ahead.
    // Observe the real transition before issuing evidence, never postdate it.
    async function evidence(subject:typeof plan.subject) {
      const {rows}=await admin.query('SELECT changed_at FROM harniqo.deployment_rollouts WHERE id=$1',[subject.job_id]);
      const changed=rows[0].changed_at.getTime();
      const ahead=changed-Date.now();
      assert.ok(ahead<2000,'rollout database clock ahead by two seconds or more');
      if (ahead>0) await new Promise(resolve=>setTimeout(resolve,ahead+1));
      assert.ok(Date.now()>=changed);
      return {subject,backup_sha256:hash(backup),result:'passed',tested_at:new Date().toISOString(),
      suite:'harniqo.hermes-layout.v1',procedure:subject.rollback_id?'restore':'migration',
      moves:subject.rollback_id?[]:[{from:'state.db',to:'sessions.db'}],
      source_format_sha256:nativeFormat(subject.releases.source),target_format_sha256:nativeFormat(subject.releases.target),
      passed:['backup_restore','native_open','workspace_ownership','session_history','artifact_read']};
    }
    async function qualify(report:Awaited<ReturnType<typeof evidence>>) {
      const raw=JSON.stringify(report);
      return qualifyTransfer([org,project,created.deployment_id,report.subject.job_id,store,'report',hash(raw)],
        async (file:string)=>file==='report'?raw:readFile(file,'utf8'),transaction);
    }
    const report=await evidence(plan.subject);
    await assert.rejects(qualify({...report,backup_sha256:'0'.repeat(64)}),/BACKUP_DIGEST_MISMATCH/);
    await assert.rejects(qualify({...report,moves:[{from:'state.db',to:'../escape'}]}),/INVALID_LAYOUT/);
    await assert.rejects(qualify({...report,procedure:'restore'}),/EVIDENCE_MISMATCH/);
    assert.deepEqual(await qualify(report),await qualify(report));
    await verifyDraft(base,project,binary.option_id,saved.revision);
    await advanceJob(backupJob.id,'awaiting_data');
    await assert.rejects(backupPlan(),/NOT_CHECKABLE/);
    const leases=[await claim(),await claim()];
    const bindData=async (lease:typeof fresh,receipt:object)=>(await worker.query('SELECT harniqo.bind_restored_workspace($1,$2,$3) AS ok',
      [lease.preparation_id,lease.lease_token,receipt])).rows[0].ok;
    assert.notEqual(leases[0].binding.principalId,leases[1].binding.principalId);
    for (const [i,migrated] of leases.entries()) {
      assert.deepEqual(migrated.installation.moves,report.moves);
      await install(migrated,'migration',backupJob.id);
      assert.equal(await finish(migrated,'bind'),false);
      assert.equal(await bindData(migrated,{...migrated.installation,workspace_id:randomUUID()}),false);
      assert.equal(await bindData(migrated,leases[1-i].installation),false);
      assert.equal(await bindData(migrated,{...migrated.installation,archive:leases[1-i].installation.archive}),false);
      assert.partialDeepStrictEqual(await getJob(),{members:2,ready_members:i});
      await advanceJob(backupJob.id,'preparing',409);
      assert.equal(await bindData(migrated,migrated.installation),true);
      assert.equal(await bindData(migrated,migrated.installation),true);
      await makeReady(migrated);
    }
    assert.partialDeepStrictEqual((await advanceJob(backupJob.id,'preparing')).job,{state:'completed',members:2,ready_members:2});
    const upgradedSessions=await snapshot();
    await verifyHistory();
    const rollbackDraft=await get(await request(base+'/draft',managerToken,'PUT',
      {option_id:template.option_id,expected_revision:saved.revision+1},randomUUID()));
    const undo=(await getRequest(rollouts,{action:'start',expected_revision:rollbackDraft.revision,option_id:template.option_id},randomUUID())).job;
    assert.equal(undo.rollback_revision_id,plan.subject.source_id);
    await advanceJob(undo.id,'draining');
    const undoPlan=(await manageRuntime(admin,['plan-backup',org,project,created.deployment_id,undo.id])).plan;
    const reverse=await evidence(undoPlan.subject);
    await assert.rejects(qualify({...reverse,tested_at:new Date(0).toISOString()}),/ROLLOUT_CHECK_CONFLICT/);
    await assert.rejects(qualify({...reverse,moves:report.moves}),/INVALID_LAYOUT/);
    assert.equal((await qualify(reverse)).procedure,'restore');
    await verifyDraft(base,project,template.option_id,rollbackDraft.revision);
    await advanceJob(undo.id,'awaiting_data');
    const firstRestore=await claim(),restoreLease=await claim();
    assert.notEqual(firstRestore.binding.principalId,restoreLease.binding.principalId);
    for (const lease of [firstRestore,restoreLease]) {
      assert.deepEqual(lease.installation.moves,[]);
      await install(lease,'restore',undo.id);
    }
    assert.equal(await bindData(firstRestore,restoreLease.installation),false);
    assert.equal(await bindData(firstRestore,firstRestore.installation),true);
    await makeReady(firstRestore);
    assert.partialDeepStrictEqual(await getJob(),{members:2,ready_members:1});
    await advanceJob(undo.id,'preparing',409);
    assert.equal(await finish(restoreLease,'bind'),false);
    // Let the daemon reclaim this lease and return the receipt through its normal route.
    await admin.query("UPDATE harniqo.deployment_preparations SET lease_until=now()-interval '1 second' WHERE preparation_id=$1",
      [restoreLease.preparation_id]);
    const directory=join(store,'targets');
    await mkdir(directory,{mode:0o700});
    const pool=new Pool({connectionString:provisionerUrl.href,max:1});
    const timeout=AbortSignal.timeout(5000);
    const restoredId=restoreLease.binding.runtimeInstanceId;
    try {
      const heartbeat=async()=>{
        while (!timeout.aborted) {
          const applied=await admin.query("UPDATE harniqo.hermes_execution_bindings SET ready_until=now()+interval '1 minute',configuration_confirmed_until=now()+interval '1 minute' WHERE runtime_instance_id=$1",[restoredId]);
          if (applied.rowCount) return;
          await delay(20);
        }
        throw Error('restore did not bind');
      };
      const listener=reconcileOnePreparation(pool,{organizationId:org,projectId:project,platformEpoch,
        executionTargetId:template.execution_target_id},{
        async cleanupManagedHost() { throw Error('unexpected cleanup'); },
        async prepareManagedHost(_,req) {
          assert.deepEqual(req.installation,restoreLease.installation);
          assert.notEqual(req.lease_token,restoreLease.lease_token);
          const {organizationId,projectId,principalId,workspaceId,deploymentRevisionId,runtimeInstanceId}=req.binding;
          return {installation:req.installation!,target:{origin:'https://127.0.0.1:10085',caFile:'unused',keyFile:'unused',certFile:'unused',
            binding:{organizationId,projectId,principalId,workspaceId,deploymentRevisionId,runtimeInstanceId,platformEpoch,
              executionTargetId:template.execution_target_id,configurationRevisionId:req.configuration_revision_id,
              budgetPolicyId:template.budget_policy_id,harnessReleaseId:template.harness_release_id,instanceGeneration:1}}};
        }},'fixture',directory,timeout,20);
      await Promise.all([listener,heartbeat()]);
      const registered=JSON.parse(await readFile(join(directory,restoredId+'.json'),'utf8'));
      assert.equal(registered.binding.workspaceId,restoreLease.binding.workspaceId);
      assert.equal(registered.installation,undefined);
      assert.partialDeepStrictEqual((await advanceJob(undo.id,'preparing')).job,{state:'completed',members:2,ready_members:2});
      const restored=await snapshot();
      const retained=[...originals,...upgradedSessions];
      const priorRows=await admin.query(`SELECT session_id,workspace_id,principal_id,deployment_revision_id FROM harniqo.run_targets
        WHERE deployment_id=$1 AND session_id=ANY($2::uuid[]) AND superseded AND NOT enabled`,
        [created.deployment_id,retained.map(r=>r.session_id)]);
      assert.deepEqual(new Set(priorRows.rows),new Set(retained));
      assert.equal(new Set([...retained,...restored].map(r=>r.workspace_id)).size,6);
      await verifyHistory();
      console.log(JSON.stringify({scope:'M4-06 member transfer',members:2,retained:priorRows.rowCount,workspaces:6,
        migrationFiles:2,restoreFiles:2,assignedCommands:2,historyChecks:4,drainBlocked:true,partialCompletionBlocked:true,crossMemberReceiptsDenied:true}));
    } finally { await pool.end(); }
    assert.equal((await get(await request(path+'/admission',managerToken))).mode,'draining');
  } finally {
    await Promise.all([admin.end(),worker.end()]);
  }
  await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=false
    WHERE (organization_id,project_id,principal_id)=(${org},${project},${manager.principalId})`.execute(owner);
  await getRequest(firstPath,grant,grantKey,403);
  await getRequest(empty,label,createKey,403);
}
