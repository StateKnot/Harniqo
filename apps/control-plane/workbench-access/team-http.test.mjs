import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { Kysely,PostgresDialect,sql } from 'kysely';
import { Pool } from 'pg';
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
  const seed={profile:{organizationId:org,projectId:project,budgetPolicyId:randomUUID()},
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
  const db=new Kysely({dialect:new PostgresDialect({pool:pool('harniqo_control')})});
  // In-process requests have no TLS socket. Only the test loopback proxy supplies the protocol.
  const server=Fastify({trustProxy:'127.0.0.1'});
  t.after(async()=>{await server.close();await db.destroy();});
  // Replace only the browser/token provider. The real runtime database role
  // must still resolve this subject before a team operation can execute.
  const subjects=new Map([[owner,'first']]);
  await registerWorkbench(server,{db,authenticate:async principalId=>{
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
  const grant={action:'invite_project',target_id:member,project_id:project,roles:['operator','approver'],revision:3};
  await call(member,grant,403);
  const invitation=await call(owner,grant);
  await call(member,{action:'accept',invitation_id:invitation.invitation_id,revision:4});
  assert.deepEqual((await call(member,'projects')).items[0].roles,['operator','approver']);
  await call(owner,{...grant,action:'set_project',roles:[],revision:5});
  assert.deepEqual((await call(member,'projects')).items,[]);
  await call(owner,{action:'transfer',target_id:member,revision:6});
  await call(member,{action:'set_org',target_id:owner,roles:['removed'],revision:7});
  const replay=await admin.connect();
  try {
    await replay.query('BEGIN');
    await seedDatabase(replay,seed);
    await replay.query('COMMIT');
  } finally { replay.release(); }
  await call(owner,'members',403);
  await call(owner,'projects',403);
});
