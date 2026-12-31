import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { Kysely,PostgresDialect,sql } from 'kysely';
import { Pool } from 'pg';
import {registerFixture} from '../workbench-store/runtime-catalog.integration.ts';
import { applySchema } from '../release-schema.ts';
import { registerWorkbench } from '../workbench-routes.ts';
import { mcpSecretCurrent } from '../../../deploy/workbench/mcp.mjs';
import { seedDatabase } from '../../../deploy/workbench/bootstrap.mjs';

// Disposable PG cluster, no TCP listener. Caller provisions the runtime roles.
const socket=process.env.HARNIQO_TEAM_TEST_SOCKET;
test('team API binds authority to the verified identity and a committed project grant', {skip:!socket}, async t=>{
  assert.match(socket,/^\/[a-zA-Z0-9_./-]+$/);
  const pool=user=>new Pool({host:socket,database:'harniqo_team_test',port:10087,user,max:3});
  const admin=pool('harniqo_migrator');
  t.after(()=>admin.end());
  const org=randomUUID(), owner=randomUUID(), project=randomUUID();
  const seed={profile:{organizationId:org,projectId:project,budgetPolicyId:randomUUID(),principalId:owner,
      sessionId:randomUUID(),workspaceId:randomUUID(),deploymentId:randomUUID(),name:'Team target',
      deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),inputSnapshotId:randomUUID(),
      executionTargetId:randomUUID(),runtimeInstanceId:randomUUID(),harnessReleaseId:randomUUID(),platformEpoch:randomUUID()},
    budget:{organizationRunLimit:200,projectRunLimit:50,concurrentLimit:2},
    identities:[{issuer:'https://identity.invalid',subject:'first',principalId:owner,canRead:true,canSubmit:false}]};
  const setup=await admin.connect();
  try {
    await setup.query('BEGIN');
    await applySchema(setup,()=>{});
    await seedDatabase(setup,seed);
    await setup.query("SELECT harniqo.initialize_team($1,$2,'Test')",[org,owner]);
    await seedDatabase(setup,seed);
    await setup.query('COMMIT');
  } finally { setup.release(); }
  const dbUrl=new URL('postgresql://harniqo_migrator@localhost:10087/harniqo_team_test');
  dbUrl.searchParams.set('host',socket);
  await registerFixture(dbUrl,{harness_release_id:seed.profile.harnessReleaseId,adapter_release_id:randomUUID(),
    image_digest:'sha256:'+'b'.repeat(64)},'dedicated',[org,project,seed.profile.sessionId,seed.profile.deploymentRevisionId]);
  const run=randomUUID(),attempt=randomUUID(),artifact=randomUUID();
  const objectKey=['harniqo',org,project,owner,randomUUID()].join('/');
  const bytes=Buffer.from('report'),digest=createHash('sha256').update(bytes).digest('hex');
  const input=randomUUID(),unused=randomUUID(),inputKey=['harniqo',org,project,owner,randomUUID()].join('/');
  const source=Buffer.from('shared input'),checksum=createHash('sha256').update(source).digest('hex');
  const writer=await admin.connect();
  try {
    await writer.query('BEGIN');
    await writer.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true),set_config('app.platform_epoch',$3,true)",[org,owner,seed.profile.platformEpoch]);
    await writer.query('INSERT INTO harniqo.input_snapshots(organization_id,project_id,principal_id,id) VALUES($1,$2,$3,$4)',
      [org,project,owner,seed.profile.inputSnapshotId]);
    await writer.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=$1',[seed.profile.sessionId]);
    // Both uploads are ready. Only one was committed to the submitted snapshot.
    for(const file of [input,unused]) {
      const storage=file===input?inputKey:['harniqo',org,project,owner,randomUUID()].join('/');
      await writer.query(`INSERT INTO harniqo.workbench_uploads(organization_id,project_id,principal_id,id,request_key,
        request_hash,filename,media_type,size_bytes,sha256,state,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,'brief.txt','text/plain',$7,$6,'prepared',now()+interval '1 hour')`,
        [org,project,owner,file,randomUUID(),checksum,source.length]);
      await writer.query(`INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,
        purpose,upload_id,filename,size_bytes,sha256,published_at)
        VALUES($1,$2,$3,$4,'input',$5,'brief.txt',$6,$7,now())`,[org,project,owner,storage,file,source.length,checksum]);
      await writer.query("UPDATE harniqo.workbench_uploads SET state='ready',object_key=$2,verified_at=now() WHERE id=$1",[file,storage]);
    }
    await writer.query(`INSERT INTO harniqo.input_snapshot_files(organization_id,project_id,principal_id,snapshot_id,file_id,ordinal)
      VALUES($1,$2,$3,$4,$5,0)`,[org,project,owner,seed.profile.inputSnapshotId,input]);
    await writer.query(`INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,
        deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,
        required_capabilities,prompt,state,revision,last_seq,accepted_at)
      SELECT organization_id,project_id,principal_id,$1,session_id,workspace_id,deployment_revision_id,configuration_revision_id,
        input_snapshot_id,budget_policy_id,execution_target_id,ARRAY[]::text[],'Shared work','accepted',1,1,now()
        FROM harniqo.run_targets WHERE session_id=$2`,[run,seed.profile.sessionId]);
    await writer.query(`INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
      VALUES($1,$2,$3,gen_random_uuid(),$4,1,now(),'{"type":"run.status_changed","payload":{"state":"accepted","run_revision":1}}')`,
      [org,project,owner,run]);
    await writer.query(`INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,purpose,
      run_id,attempt_id,filename,size_bytes,sha256) VALUES($1,$2,$3,$4,'artifact',$5,$6,'report.txt',$7,$8)`,
      [org,project,owner,objectKey,run,attempt,bytes.length,digest]);
    await writer.query(`INSERT INTO harniqo.workbench_artifacts(organization_id,project_id,principal_id,object_key,
      run_id,attempt_id,filename,size_bytes,sha256,id,media_type) VALUES($1,$2,$3,$4,$5,$6,'report.txt',$7,$8,$9,'text/plain')`,
      [org,project,owner,objectKey,run,attempt,bytes.length,digest,artifact]);
    await writer.query('COMMIT');
  } finally { writer.release(); }
  const db=new Kysely({dialect:new PostgresDialect({pool:pool('harniqo_control')})});
  // In-process requests have no TLS socket. Only the test loopback proxy supplies the protocol.
  const server=Fastify({trustProxy:'127.0.0.1'});
  t.after(async()=>{await server.close();await db.destroy();});
  // Replace only the browser/token provider. The real runtime database role
  // must still resolve this subject before a team operation can execute.
  const subjects=new Map([[owner,'first']]);
  await registerWorkbench(server,{db,assets:{async *get(key){
    if(key===inputKey) yield source;
    else {assert.equal(key,objectKey);yield bytes;}
  }},authenticate:async principalId=>{
    const subject=subjects.get(principalId);
    const result=await db.transaction().execute(async tx=>{
      await sql`SELECT set_config('app.organization_id',${org},true),
        set_config('app.oidc_issuer','https://identity.invalid',true),
        set_config('app.oidc_subject',${subject},true)`.execute(tx);
      return sql`SELECT principal_id FROM harniqo.external_identities WHERE enabled`.execute(tx);
    });
    if(result.rows.length!==1||result.rows[0].principal_id!==principalId)
      throw Object.assign(new Error('membership denied'),{code:'FORBIDDEN'});
    return {organizationId:org,principalId};
  },
    reserveAndEnqueue:async()=>{throw Error('unexpected enqueue');},
    platform:{platform_id:randomUUID(),platform_epoch:seed.profile.platformEpoch,build_id:'preview',
      software_version:'0.1.0',selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0'],
      feature_flags:[],minimum_component_versions:{desktop:'0.1.0',runner:'0.1.0',execution_agent:'0.1.0'}}});
  async function call(actor,body,status=200,key=randomUUID()){
    const read=typeof body==='string';
    const result=await server.inject({url:'/v1/workbench/team'+(read?'?section='+body:''),method:read?'GET':'POST',
      headers:{'x-forwarded-proto':'https',authorization:actor,'idempotency-key':key},
      ...(read?{}:{payload:{organization_id:org,principal_id:actor,...body}})});
    assert.equal(result.statusCode,status,JSON.stringify(result.json()));
    return result.json();
  }
  const path='/v1/organizations/'+org+'/projects/'+project+'/runs/'+run;
  async function resource(actor,url,status=200,payload,requestKey=randomUUID()){
    const reply=await server.inject({method:payload?'POST':'GET',url,
      headers:{'x-forwarded-proto':'https',authorization:actor,'idempotency-key':requestKey},...(payload?{payload}:{})});
    assert.equal(reply.statusCode,status,url+' '+reply.body.slice(0,200));
    return reply.json();
  }
  const tasks='/v1/workbench/tasks';
  const insecure=await server.inject({url:'/v1/workbench/team?section=projects',headers:{authorization:owner}});
  assert.equal(insecure.statusCode,401);
  const team=await call(owner,'projects');
  assert.equal(team.items[0].manage,true);
  const offer={action:'invite_org',roles:['member'],subject:'second',revision:1};
  await call(owner,{...offer,organization_id:randomUUID()},403);
  await call(owner,{...offer,principal_id:randomUUID()},403);
  await call(owner,{...offer,roles:['owner']},400);
  const both=await Promise.all([0,1].map(async i=>{
    const res=await server.inject({url:'/v1/workbench/team',method:'POST',
      headers:{'x-forwarded-proto':'https',authorization:owner,'idempotency-key':randomUUID()},
      payload:{...offer,organization_id:org,principal_id:owner,subject:'second'+i}});
    return res.statusCode;
  }));
  assert.deepEqual(both.sort(),[200,409]);
  const invite=(await call(owner,'invitations')).items[0],member=invite.recipient;
  subjects.set(member,'second'+both.indexOf(200));
  assert.equal((await call(member,'invitations')).items[0].id,invite.id);
  const accept={action:'accept',invitation_id:invite.id,revision:2};
  await call(member,{...accept,roles:['admin']},400);
  await call(member,accept);
  await call(member,'members',403);
  assert.deepEqual((await call(member,'projects')).items,[]);
  assert.deepEqual((await resource(member,tasks)).items,[]);
  await resource(member,path,403);
  const orgAudit='/v1/workbench/audit', projectAudit=orgAudit+'?project_id='+project;
  await resource(member,orgAudit,403);
  await resource(owner,orgAudit+'?organization_id='+org,400);
  const orgChanges=await resource(owner,orgAudit);
  assert.equal(orgChanges.project_id,null);
  assert.equal(orgChanges.principal_id,owner);
  assert.equal(orgChanges.organization_id,org);
  assert.ok(!JSON.stringify(orgChanges).includes('second'));
  const invitations=orgChanges.items.filter(row=>row.kind==='invitation'&&row.target_id===invite.id);
  assert.equal(invitations.length,2);
  assert.equal(invitations[0].actor_id,member);
  assert.equal(invitations[0].before.state,'pending');
  assert.equal(invitations[0].after.state,'accepted');
  assert.equal(invitations[1].actor_id,owner);
  assert.equal(invitations[1].source,'member');
  assert.equal(invitations[1].after.recipient,member);
  assert.ok(orgChanges.items.some(row=>row.kind==='identity' && row.target_id===member && row.after.enabled));
  await resource(owner,projectAudit+'&after='+invitations[0].id,400);
  await assert.rejects(sql.raw('SELECT * FROM harniqo.access_changes').execute(db),{code:'42501'});
  const grant={action:'invite_project',target_id:member,project_id:project,roles:['operator','approver'],revision:3};
  await call(member,grant,403);
  const invitation=await call(owner,grant);
  await call(member,{action:'accept',invitation_id:invitation.invitation_id,revision:4});
  assert.deepEqual((await call(member,'projects')).items[0].roles,['operator','approver']);
  await resource(member,projectAudit,403);
  const foreignOrg=randomUUID(), foreignUser=randomUUID();
  await admin.query(`INSERT INTO harniqo.project_memberships
    (organization_id,project_id,principal_id,can_read,can_submit)
    VALUES($1,$2,$3,true,false)`,[foreignOrg,project,foreignUser]);
  const foreignChange=(await admin.query('SELECT id FROM harniqo.access_changes WHERE organization_id=$1',[foreignOrg])).rows[0].id;
  await resource(owner,projectAudit+'&after='+foreignChange,400);
  const beforeRollback=await resource(owner,projectAudit);
  assert.ok(!JSON.stringify(beforeRollback).includes(foreignUser));
  const stored=await admin.query(`SELECT id FROM harniqo.access_changes WHERE organization_id=$1 AND
    (previous::text LIKE '%second%' OR current_value::text LIKE '%second%' OR
      previous::text LIKE '%identity.invalid%' OR current_value::text LIKE '%identity.invalid%')`,[org]);
  assert.equal(stored.rowCount,0);
  await assert.rejects(admin.query('DELETE FROM harniqo.access_changes WHERE id=$1',[foreignChange]));
  await assert.rejects(admin.query('UPDATE harniqo.access_changes SET actor_id=$1 WHERE id=$2',[owner,foreignChange]));
  await admin.query('UPDATE harniqo.project_memberships SET can_read=can_read WHERE organization_id=$1',[org]);
  const grantEvent=beforeRollback.items.find(item=>item.kind==='project_access' && item.target_id===member);
  assert.equal(grantEvent.actor_id,member);
  assert.equal(grantEvent.after.can_approve,true);
  assert.equal(grantEvent.after.can_manage_deployments,false);
  const rollback=await admin.connect();
  try {
    await rollback.query('BEGIN');
    await rollback.query('UPDATE harniqo.project_memberships SET can_approve=false WHERE principal_id=$1',[member]);
    await rollback.query('ROLLBACK');
  } finally {rollback.release();}
  assert.deepEqual(await resource(owner,projectAudit),beforeRollback);
  await t.test('managers revoke all bindings of one project reference, never the replacement',async()=>{
    const ref=randomUUID(),replacement=randomUUID(),dep=seed.profile.deploymentId,dep2=randomUUID();
    const projectUrl='/v1/organizations/'+org+'/projects/'+project;
    const url=projectUrl+'/model-secrets/'+ref;
    await admin.query('INSERT INTO harniqo.deployment_admissions(organization_id,project_id,deployment_id) VALUES($1,$2,$3)',[org,project,dep2]);
    const install=(deployment,secret)=>admin.query(`INSERT INTO harniqo.deployment_configuration_options
      (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
        image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes)
      VALUES($1,$2,$3,gen_random_uuid(),$4,$5,gen_random_uuid(),$6,'fixture',gen_random_uuid(),$7,$8,1,512,1024,60,1024)
      RETURNING option_id`,[org,project,deployment,seed.profile.executionTargetId,seed.profile.harnessReleaseId,
        'sha256:'+'b'.repeat(64),secret,seed.profile.budgetPolicyId]);
    const first=(await install(dep,ref)).rows[0].option_id;
    const next=(await install(dep,replacement)).rows[0].option_id;
    await resource(member,url,403);
    await resource(owner,url.replace(project,randomUUID()),403);
    await resource(owner,url.replace(ref,randomUUID()),404);
    const initial=await resource(owner,url);
    await install(dep2,ref);
    await admin.query(`INSERT INTO harniqo.project_configuration_templates(organization_id,project_id,option_id,snapshot)
      SELECT organization_id,project_id,option_id,harniqo.configuration_option_snapshot(o)
      FROM harniqo.deployment_configuration_options o WHERE option_id=$1`,[first]);
    await resource(owner,url,409,{expected_revision:initial.revision});
    const view=await resource(owner,url);
    assert.deepEqual(view,{secret_ref:ref,deployments:2,templates:1,options:2,revoked:false,revision:view.revision});
    const epoch=seed.profile.platformEpoch,target=seed.profile.executionTargetId;
    await admin.query(`INSERT INTO harniqo.deployment_preparation_hosts
      (login_role,organization_id,project_id,execution_target_id,platform_epoch)
      VALUES('harniqo_provisioner',$1,$2,$3,$4)`,[org,project,target,epoch]);
    const configuration=projectUrl+'/deployments/'+dep+'/configuration';
    async function draft(option_id,expected_revision) {
      const reply=await server.inject({url:configuration+'/draft',method:'PUT',
        headers:{'x-forwarded-proto':'https',authorization:owner,'idempotency-key':randomUUID()},
        payload:{option_id,expected_revision}});
      assert.equal(reply.statusCode,200,reply.body.slice(0,200));
      assert.equal(reply.json().draft.option_id,option_id);
    }
    const provisioner=pool('harniqo_provisioner');
    t.after(()=>provisioner.end());
    const claim=async()=>(await provisioner.query('SELECT harniqo.claim_model_check($1,$2,$3,$4,null) AS job',
      [org,project,target,epoch])).rows[0].job;
    const authorize=async job=>(await provisioner.query('SELECT harniqo.confirm_model_check($1,$2,null) AS ok',
      [job.id,job.lease])).rows[0].ok;
    await draft(first,0);
    const check={option_id:first,expected_revision:1};
    await resource(owner,configuration+'/checks',200,check);
    const oldJob=await claim();
    assert.equal(oldJob.secretRef,ref);
    assert.equal(await authorize(oldJob),true);
    const key=randomUUID(),body={expected_revision:view.revision};
    await resource(member,url,403,body);
    await resource(owner,url,400,{...body,key:'forbidden'});
    const gone=await resource(owner,url,200,body,key);
    const changes=await resource(owner,projectAudit);
    const withdrawal=changes.items.find(row=>row.kind==='model_credential' && row.target_id===ref);
    assert.equal(withdrawal.actor_id,owner);
    assert.deepEqual(withdrawal.before,{revoked:false});
    assert.deepEqual(withdrawal.after,{revoked:true});
    assert.ok(changes.items.some(row=>row.kind==='deployment' && row.after.draft_option_id===first));
    assert.equal(JSON.stringify(changes).includes(key),false);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM harniqo.access_changes
      WHERE target_id=$1 AND kind='model_credential' AND current_value->>'revoked'='true'`,[ref])).rows[0].n,1);
    assert.deepEqual(gone,{secret_ref:ref,deployments:0,templates:0,options:0,revoked:true,revision:gone.revision});
    assert.deepEqual(await resource(owner,url,200,body,key),gone);
    assert.deepEqual(await resource(owner,url),gone);
    assert.equal(await authorize(oldJob),false);
    assert.equal((await resource(owner,configuration)).model_check.status,'expired');
    assert.equal((await resource(owner,configuration+'/checks',409,check)).code,'CONFIGURATION_UNAVAILABLE');
    await draft(next,1);
    await resource(owner,configuration+'/checks',200,{option_id:next,expected_revision:2});
    const newJob=await claim();
    assert.equal(newJob.secretRef,replacement);
    assert.equal(await authorize(newJob),true);
    await resource(owner,url.replace(ref,replacement),409,body,key);
    await resource(owner,url,409,body);
    await assert.rejects(install(dep2,ref),{code:'HQ122'});
    await assert.rejects(admin.query('UPDATE harniqo.deployment_configuration_options SET enabled=true WHERE option_id=$1',[first]),{code:'HQ122'});
    await assert.rejects(admin.query('UPDATE harniqo.project_configuration_templates SET enabled=true WHERE option_id=$1',[first]),{code:'HQ122'});
    const listed=await resource(owner,projectUrl+'/deployments/'+dep+'/configuration/options');
    assert.deepEqual(listed.options.map(o=>o.option_id),[next]);
    assert.equal((await resource(owner,url.replace(ref,replacement))).revoked,false);
  });
  await t.test('MCP credential withdrawal spans installations and consent, scoped to one project and version',async()=>{
    const ref=randomUUID(),endpoint=randomUUID(),other=randomUUID();
    const directory='/v1/organizations/'+org+'/projects/'+project+'/mcp-installations';
    const pathFor=id=>directory+'/'+id+'/credential';
    async function install(version,pid=project) {
      const hash=createHash('sha256').update(randomUUID()).digest('hex');
      const doc={name:'lookup',version:'1.2.0',protocol:'2025-11-25',secret_ref:ref,secret_version:version,
        route_sha256:'a'.repeat(64),endpoint_ref:endpoint,oauth_scopes:['reports.read'],
        tools:[{name:'lookup',sha256:'b'.repeat(64)}],skills:[],manifest_sha256:hash};
      const {rows}=await admin.query(`INSERT INTO harniqo.mcp_installations(organization_id,project_id,manifest_sha256,manifest)
        VALUES($1,$2,$3,$4) RETURNING installation_id`,[org,pid,hash,doc]);
      return {installation_id:rows[0].installation_id,manifest_sha256:hash,name:doc.name,version:doc.version,tools:['lookup']};
    }
    const a=await install(1),b=await install(1),c=await install(2),remote=await install(1,other);
    const url=pathFor(a.installation_id),urlB=pathFor(b.installation_id),urlC=pathFor(c.installation_id);
    await resource(member,url,403);
    await resource(owner,pathFor(remote.installation_id),404);
    await resource(owner,url.replace(project,other),403);
    const current=(version,pid=project)=>mcpSecretCurrent(admin,org,pid,ref,version);
    assert.equal(await current(1),true);
    const enabled=async pin=>(await admin.query('SELECT harniqo.active_mcp_pins($1,$2,$3,null) AS ok',
      [org,project,JSON.stringify([pin])])).rows[0].ok;
    assert.equal(await enabled(b),true);
    async function configure(pin) {
      const id=randomUUID();
      await admin.query(`INSERT INTO harniqo.deployment_configuration_options
        (organization_id,project_id,deployment_id,option_id,execution_target_id,harness_release_id,adapter_release_id,
          image_digest,model,endpoint_ref,secret_ref,budget_policy_id,vcpus,memory_mib,disk_mib,wall_time_seconds,max_output_bytes,tool_policy,mcp)
        VALUES($1,$2,$3,$4,$5,$6,gen_random_uuid(),$7,'fixture',gen_random_uuid(),gen_random_uuid(),$8,1,512,1024,60,1024,$9,$10)`,
        [org,project,seed.profile.deploymentId,id,seed.profile.executionTargetId,seed.profile.harnessReleaseId,
          'sha256:'+'b'.repeat(64),seed.profile.budgetPolicyId,{read_inputs:true,write_output:'disabled',clarify:false},JSON.stringify([pin])]);
      await admin.query(`INSERT INTO harniqo.project_configuration_templates(organization_id,project_id,option_id,snapshot)
        SELECT organization_id,project_id,option_id,harniqo.configuration_option_snapshot(o)
        FROM harniqo.deployment_configuration_options o WHERE option_id=$1`,[id]);
      return id;
    }
    const old=await configure(a),fresh=await configure(c);
    const initial=await resource(owner,url);
    const grant=async pin=>{
      const id=randomUUID();
      await admin.query(`INSERT INTO harniqo.mcp_member_grants
        (grant_id,organization_id,project_id,principal_id,deployment_revision_id,installation_id) VALUES($1,$2,$3,$4,$5,$6)`,
        [id,org,project,member,seed.profile.deploymentRevisionId,pin.installation_id]);
      return id;
    };
    const oldGrant=await grant(b),freshGrant=await grant(c),pending=randomUUID();
    await admin.query(`INSERT INTO harniqo.mcp_consent_tickets(ticket,organization_id,project_id,principal_id,
      session_id,deployment_revision_id,installation_id,challenge) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [pending,org,project,owner,seed.profile.sessionId,seed.profile.deploymentRevisionId,a.installation_id,'a'.repeat(43)]);
    await resource(owner,url,409,{expected_revision:initial.revision});
    const info=await resource(owner,url);
    assert.deepEqual(info,{secret_ref:ref,secret_version:1,revoked:false,installations:2,grants:1,options:1,
      deployments:1,templates:1,revision:info.revision});
    const body={expected_revision:info.revision},key=randomUUID();
    await resource(member,url,403,body);
    await resource(owner,url,400,{...body,token:'forbidden'});
    await resource(owner,urlC,409,body);
    const receipts=await Promise.all([1,2].map(()=>resource(owner,url,200,body,key)));
    const gone=receipts[0];
    assert.deepEqual(receipts[1],gone);
    assert.deepEqual(gone,{secret_ref:ref,secret_version:1,revoked:true,installations:0,grants:0,options:0,
      deployments:0,templates:0,revision:gone.revision});
    assert.deepEqual(await resource(owner,urlB),gone);
    await resource(owner,urlB,409,body,key);
    assert.equal(await current(1),false);
    assert.equal(await current(1,other),true);
    assert.equal(await current(2),true);
    assert.equal(await enabled(a),false);
    assert.equal(await enabled(b),false);
    assert.equal(await enabled(c),true);
    const next=await resource(owner,urlC);
    assert.deepEqual([next.revoked,next.installations,next.grants,next.templates,next.options],[false,1,1,1,1]);
    const rows=(await resource(owner,directory)).installations;
    assert.deepEqual(rows.filter(r=>!r.revoked_at).map(r=>r.installation_id),[c.installation_id]);
    assert.deepEqual((await admin.query(`SELECT ticket,cleanup_after IS NOT NULL AS cleanup FROM harniqo.mcp_consent_tickets
      WHERE ticket=ANY($1::uuid[])`,[[oldGrant,freshGrant,pending]])).rows,[{ticket:oldGrant,cleanup:true}]);
    assert.deepEqual((await admin.query(`SELECT option_id FROM harniqo.deployment_configuration_options
      WHERE enabled AND option_id=ANY($1::uuid[])`,[[old,fresh]])).rows,[{option_id:fresh}]);
    await assert.rejects(install(1),{code:'HQ123'});
    await assert.rejects(configure(a),{code:'HQ051'});
  });
  const shared=(await resource(member,tasks)).items[0];
  assert.equal(shared?.id,run,'a project member should see the submitted task');
  assert.equal(shared.shared_by,owner);
  const bySession=id=>resource(member,tasks+'/search',200,{text:'session:'+id,filter:'all',limit:20});
  assert.deepEqual((await bySession(seed.profile.sessionId)).items,[shared]);
  assert.deepEqual((await bySession(randomUUID())).items,[]);
  assert.equal(shared.target.can_stop,false);
  assert.equal((await resource(member,path+'?include_prompt=true&include_output=true')).prompt,'Shared work');
  assert.equal((await resource(member,path+'/events')).events.length,1);
  await resource(member,path.replace(project,randomUUID()),403);
  await resource(member,path.replace(org,randomUUID()),403);
  await resource(member,path+'/read',200,{revision:1});
  assert.equal((await resource(member,tasks)).items[0].unread,false);
  assert.equal((await resource(owner,tasks)).items[0].unread,true);
  await resource(member,path+'/stop',404,{reason:'user_requested',expected_run_revision:1});
  const stop={reason:'administrator_requested',administrator_reason:'Requested by test owner',expected_run_revision:1};
  await resource(member,path+'/stop',403,stop);
  await resource(member,path+'/usage');
  assert.equal((await resource(member,path+'/artifacts')).artifacts[0].id,artifact);
  const content=path.replace('/runs/'+run,'/artifacts/'+artifact+'/content');
  const download=await server.inject({url:content,headers:{'x-forwarded-proto':'https',authorization:member,range:'bytes=1-3'}});
  assert.equal(download.statusCode,206,download.body.slice(0,120));
  assert.equal(download.body,'epo');
  await resource(member,content.replace(project,randomUUID()),403);
  await resource(member,content.replace(org,randomUUID()),403);
  const inputs=path+'/inputs',inputContent=inputs+'/'+input+'/content';
  const list=await resource(member,inputs);
  assert.deepEqual(list,{scope:{organization_id:org,project_id:project},run_id:run,
    snapshot:{id:seed.profile.inputSnapshotId,files:[{file_object_id:input,filename:'brief.txt',media_type:'text/plain',
      size_bytes:source.length,sha256:checksum}]}});
  assert.deepEqual(await resource(owner,inputs),list);
  const range=await server.inject({url:inputContent,headers:{'x-forwarded-proto':'https',authorization:member,range:'bytes=7-'}});
  assert.equal(range.statusCode,206,range.body.slice(0,120));
  assert.equal(range.body,'input');
  assert.equal(range.headers.etag,'"'+checksum+'"');
  await resource(member,inputs+'/'+unused+'/content',404);
  await resource(member,inputContent.replace(run,randomUUID()),404);
  await resource(member,inputContent.replace(project,randomUUID()),403);
  await resource(member,inputs.replace(org,randomUUID()),403);
  await resource(member,path+'/branch-inputs',404);
  const comparison=randomUUID(),experiment=randomUUID(),dataset=randomUUID(),root=seed.profile.sessionId;
  const snapshot='c'.repeat(64),reason='Scheduled maintenance';
  const base=path.slice(0,path.indexOf('/runs/'));
  const compare=base+'/comparisons/'+comparison+'/execution',batch=base+'/experiments/'+experiment+'/execution';
  const cancelOne={action:'cancel',root_id:root,snapshot_sha256:snapshot,administrator_reason:reason};
  const cancelAll={action:'cancel',revision:2,sha256:snapshot,administrator_reason:reason};
  await admin.query(`INSERT INTO harniqo.comparisons(id,organization_id,project_id,principal_id,request_key,plan)
    VALUES($1,$2,$3,$4,$5,$6)`,[comparison,org,project,owner,randomUUID(),
    {organization_id:org,project_id:project,blockers:[],snapshot_sha256:snapshot}]);
  await admin.query(`INSERT INTO harniqo.comparison_jobs(comparison_id,root_id,ordinal,organization_id,project_id,principal_id,snapshot_id)
    VALUES($1,$2,1,$3,$4,$5,$6)`,[comparison,root,org,project,owner,seed.profile.inputSnapshotId]);
  await admin.query(`INSERT INTO harniqo.dataset_versions(id,organization_id,project_id,author_id,name,license,confidential,version,sha256,task_count)
    VALUES($1,$2,$3,$4,'Team','MIT',false,1,$5,2)`,[dataset,org,project,owner,snapshot]);
  const trials=[1,2].map(ordinal=>({ordinal,task:ordinal,candidate:1,repetition:1,issues:[]}));
  await admin.query(`INSERT INTO harniqo.experiment_manifests(organization_id,project_id,author_id,id,dataset_id,request_key,manifest)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[org,project,owner,experiment,dataset,randomUUID(),
    {draft:{experiment_id:experiment,concurrency:2},dataset:{id:dataset},sha256:snapshot,trials,candidates:[{}]}]);
  await admin.query(`INSERT INTO harniqo.experiment_commands VALUES
    ($1,$2,$3,$4,gen_random_uuid()::text,'{"action":"start"}',1),($1,$2,$3,$4,gen_random_uuid()::text,'{"action":"pause"}',2)`,
    [org,project,owner,experiment]);
  await admin.query(`INSERT INTO harniqo.trial_jobs(organization_id,project_id,principal_id,experiment_id,ordinal,claim)
    VALUES($1,$2,$3,$4,1,NULL),($1,$2,$3,$4,2,gen_random_uuid())`,[org,project,owner,experiment]);
  const reportPath=base+'/experiments/'+experiment+'/report',usagePath=base+'/experiments/'+experiment+'/usage';
  const original=await resource(owner,reportPath);
  const sharedReport=await resource(member,reportPath);
  assert.deepEqual(sharedReport.summary,original.summary);
  assert.equal(sharedReport.summary.final.planned,2);
  assert.equal(sharedReport.progress.can_control,false);
  assert.equal(sharedReport.progress.can_review,false);
  assert.deepEqual((await resource(member,usagePath)).items,original.usage.items);
  await resource(member,reportPath.replace(project,randomUUID()),403);
  await resource(member,usagePath.replace(org,randomUUID()),403);
  for(const [url,body] of [[compare,cancelOne],[batch,cancelAll]]) {
    assert.equal((await resource(member,url)).can_delegate_stop,undefined);
    await resource(member,url,403,body);
    await resource(owner,url,403,body);
  }
  await call(owner,{...grant,action:'set_project',roles:['maintainer'],revision:5});
  await resource(member,orgAudit,403);
  await resource(member,orgAudit+'?project_id='+randomUUID(),403);
  const firstPage=await resource(member,projectAudit);
  assert.equal(firstPage.project_id,project);
  assert.equal(firstPage.items.length,25);
  assert.equal(firstPage.next,firstPage.items.at(-1).id);
  const secondPage=await resource(member,projectAudit+'&after='+firstPage.next);
  assert.ok(secondPage.items.length>0);
  const all=[...firstPage.items,...secondPage.items];
  assert.equal(new Set(all.map(row=>row.id)).size,all.length);
  assert.ok(!all.some(row=>['identity','organization_role'].includes(row.kind)));
  assert.ok(all.some(row=>row.kind==='mcp_grant' && row.after.revoked));
  const groupKey=randomUUID();
  await resource(member,batch,400,{...cancelAll,action:'resume'});
  await resource(member,batch,403,{...cancelAll,administrator_reason:undefined});
  await resource(member,batch,409,{...cancelAll,revision:1});
  await resource(member,compare,404,{...cancelOne,root_id:randomUUID()});
  await resource(member,compare,409,{...cancelOne,snapshot_sha256:'e'.repeat(64)});
  // Exercise admission already committed and roll back so the standalone Run
  // test below can exercise a fresh stop on the same fixture.
  const active=await admin.connect();
  try {
    await active.query('BEGIN');
    await active.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true)",[org,member]);
    await active.query(`UPDATE harniqo.trial_jobs SET session_id=$2,run_id=$3,snapshot_id=$4 WHERE experiment_id=$1 AND ordinal=1`,
      [experiment,root,run,seed.profile.inputSnapshotId]);
    await active.query("SELECT harniqo.stop_project_execution($1,'experiment',$2,$3,$4,NULL,2,$5)",[project,experiment,groupKey,snapshot,reason]);
    const current=(await active.query('SELECT harniqo.experiment_execution($1,$2) AS progress',[project,experiment])).rows[0].progress;
    assert.equal(current.state,'cancelling');
    assert.deepEqual(current.items.map(i=>i.state),['stopping','cancelled']);
    assert.equal((await active.query('SELECT actor FROM harniqo.project_stop_audit WHERE run_id=$1',[run])).rows[0].actor,member);
  } finally { await active.query('ROLLBACK');active.release(); }
  for(const [url,body] of [[compare,cancelOne],[batch,cancelAll]]) {
    const progress=await resource(member,url);
    assert.equal(progress.can_control,false);
    assert.equal(progress.can_delegate_stop,true);
    await resource(member,url.replace(project,randomUUID()),403,body);
    await resource(member,url.replace(org,randomUUID()),403,body);
    const [a,b]=await Promise.all([0,1].map(()=>resource(member,url,200,body,groupKey)));
    assert.deepEqual(a,b);
    assert.ok(a.items.length && a.items.every(i=>i.state==='cancelled'));
    assert.equal(JSON.stringify(a).includes(reason),false);
    await resource(member,url,409,{...body,administrator_reason:'changed'},groupKey);
  }
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM harniqo.project_execution_stops WHERE actor=$1 AND reason=$2',
    [member,reason])).rows[0].n,2);
  assert.equal((await admin.query('SELECT FROM harniqo.trial_jobs WHERE experiment_id=$1 AND claim IS NOT NULL',[experiment])).rowCount,0);
  assert.equal((await resource(member,tasks)).items[0].target.can_stop,true);
  await resource(member,path+'/stop',400,{...stop,administrator_reason:undefined});
  await resource(member,path+'/stop',400,{...stop,administrator_reason:'  '});
  await resource(member,path+'/stop',409,{...stop,expected_run_revision:2});
  const retry=randomUUID();
  const receipts=await Promise.all([0,1].map(()=>resource(member,path+'/stop',202,stop,retry)));
  assert.deepEqual(receipts[0],receipts[1]);
  assert.equal(receipts[0].state,'stopping');
  assert.equal(receipts[0].stop_confirmed,false);
  await resource(member,path+'/stop',409,{...stop,administrator_reason:'Another reason'},retry);
  const history=(await resource(member,path+'/events')).events;
  assert.equal(history.length,2);
  assert.equal(JSON.stringify(history).includes(stop.administrator_reason),false);
  const audit=await admin.query('SELECT actor,submitter,reason,command_id FROM harniqo.project_stop_audit WHERE run_id=$1',[run]);
  assert.deepEqual(audit.rows,[{actor:member,submitter:owner,reason:stop.administrator_reason,command_id:receipts[0].command_id}]);
  // The report has its own retention boundary. Retired reports must not
  // reappear through the team grant, even though the ledger is retained.
  await admin.query(`INSERT INTO harniqo.report_removals(kind,report_id,organization_id,project_id,author_id,runs,reviews)
    VALUES('experiment',$1,$2,$3,$4,0,0)`,[experiment,org,project,owner]);
  for (const actor of [member,owner]) {
    await resource(actor,reportPath,404);
    assert.equal((await resource(actor,usagePath)).report_removed,true);
  }
  await call(owner,{...grant,action:'set_project',roles:[],revision:6});
  await resource(member,projectAudit,403);
  await resource(member,projectAudit+'&after='+firstPage.next,403);
  await resource(member,compare,403,cancelOne,groupKey);
  await resource(member,batch,403,cancelAll,groupKey);
  await resource(member,reportPath,403);
  await resource(member,usagePath,403);
  await resource(member,path+'/stop',403,stop,retry);
  await resource(member,path+'/events',403);
  await resource(member,content,403);
  await resource(member,inputs,403);
  await resource(member,inputContent,403);
  assert.deepEqual((await bySession(seed.profile.sessionId)).items,[]);
  assert.deepEqual((await resource(member,tasks)).items,[]);
  assert.deepEqual((await call(member,'projects')).items,[]);
  await call(owner,{action:'transfer',target_id:member,revision:7});
  await call(member,{action:'set_org',target_id:owner,roles:['removed'],revision:8});
  assert.equal((await resource(member,tasks)).items[0].shared_by,owner);
  await resource(member,path+'/read',200,{revision:2});
  assert.deepEqual(await resource(member,inputs),list);
  const replay=await admin.connect();
  try {
    await replay.query('BEGIN');
    await seedDatabase(replay,seed);
    await replay.query('COMMIT');
  } finally { replay.release(); }
  await call(owner,'members',403);
  await call(owner,'projects',403);
});
