import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { Kysely,PostgresDialect,sql } from 'kysely';
import { Pool } from 'pg';
import {registerFixture} from '../workbench-store/runtime-catalog.integration.ts';
import { applySchema } from '../release-schema.ts';
import { registerWorkbench } from '../workbench-routes.ts';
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
  const writer=await admin.connect();
  try {
    await writer.query('BEGIN');
    await writer.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true),set_config('app.platform_epoch',$3,true)",[org,owner,seed.profile.platformEpoch]);
    await writer.query('INSERT INTO harniqo.input_snapshots(organization_id,project_id,principal_id,id) VALUES($1,$2,$3,$4)',
      [org,project,owner,seed.profile.inputSnapshotId]);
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
  await registerWorkbench(server,{db,assets:{async *get(key){assert.equal(key,objectKey);yield bytes;}},authenticate:async principalId=>{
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
    platform:{platform_id:randomUUID(),platform_epoch:randomUUID(),build_id:'preview',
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
  const grant={action:'invite_project',target_id:member,project_id:project,roles:['operator','approver'],revision:3};
  await call(member,grant,403);
  const invitation=await call(owner,grant);
  await call(member,{action:'accept',invitation_id:invitation.invitation_id,revision:4});
  assert.deepEqual((await call(member,'projects')).items[0].roles,['operator','approver']);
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
  await call(owner,{...grant,action:'set_project',roles:['maintainer'],revision:5});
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
  await call(owner,{...grant,action:'set_project',roles:[],revision:6});
  await resource(member,path+'/stop',403,stop,retry);
  await resource(member,path+'/events',403);
  await resource(member,content,403);
  assert.deepEqual((await bySession(seed.profile.sessionId)).items,[]);
  assert.deepEqual((await resource(member,tasks)).items,[]);
  assert.deepEqual((await call(member,'projects')).items,[]);
  await call(owner,{action:'transfer',target_id:member,revision:7});
  await call(member,{action:'set_org',target_id:owner,roles:['removed'],revision:8});
  assert.equal((await resource(member,tasks)).items[0].shared_by,owner);
  await resource(member,path+'/read',200,{revision:2});
  const replay=await admin.connect();
  try {
    await replay.query('BEGIN');
    await seedDatabase(replay,seed);
    await replay.query('COMMIT');
  } finally { replay.release(); }
  await call(owner,'members',403);
  await call(owner,'projects',403);
});
