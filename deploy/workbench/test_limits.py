"""Real control role + Fastify injection, migrated PostgreSQL and isolated private credentials."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'private'))
from bundle import IMAGES
from control import ROOT
from test_recovery_plan import exercise
from test_recovery_authority import execute, SCOPE, CATALOG, ADMISSION

TEST=r"""
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {Kysely,PostgresDialect} from 'kysely';
import Fastify from 'fastify';
import {registerWorkbench} from './workbench-routes.ts';
const dir=process.argv[1], read=file=>readFileSync(dir+'/'+file,'utf8').trim();
const {organizationId:org,projectId:pid,principalId:actor}=JSON.parse(read('profile.json'));
const {platform}=JSON.parse(read('workbench.json'));
const pool=role=>new Pool({connectionString:read(role+'.database-url')});
const owner=pool('migrator'),control=pool('control');
const db=new Kysely({dialect:new PostgresDialect({pool:control})});
const app=Fastify({trustProxy:true});
const path='/v1/organizations/'+org+'/projects/'+pid+'/usage-limits';
const boot=async(...args)=>promisify(execFile)(process.execPath,['../../deploy/workbench/bootstrap.mjs',dir,...args]);
const grant=(action,key=randomUUID())=>boot('budget-admin',action,org,actor,key);
async function request(payload,expected=200,key=randomUUID(),url=path) {
  const r=await app.inject({method:payload?'POST':'GET',url,payload,
    headers:{'x-forwarded-proto':'https','idempotency-key':key}});
  assert.equal(r.statusCode,expected,r.body);
  return r.json();
}
const limits={scope:'project',run_limit:30,concurrent_limit:3,revision:0,storage_limit:'10',
  reason:'Initial allocation',money:{currency:'USD',amount_limit:'10',previous_revision_id:null,
    per_run_hold:'3',per_verification_hold:'0.1'}};
try {
  await registerWorkbench(app,{db,platform,authenticate:async()=>({organizationId:org,principalId:actor}),
    site:{organizationId:org,platformId:platform.platform_id,epoch:platform.platform_epoch}});
  assert.equal((await request()).organization,null);
  await request(limits,403);
  await request(undefined,403,randomUUID(),path.replace(pid,randomUUID()));
  await request(undefined,403,randomUUID(),path.replace(org,randomUUID()));
  await assert.rejects(control.query('SELECT * FROM harniqo.quota_history'),{code:'42501'});
  const enable=randomUUID();
  await grant('grant',enable);
  await request({...limits,concurrent_limit:31},400);
  await request({...limits,actor_id:randomUUID()},400);
  const key=randomUUID();
  const first=await request(limits,200,key);
  assert.equal(first.project.revision,1);
  assert.equal(first.project.money.per_run_hold,'3');
  assert.equal((await request(limits,200,key)).history.length,1);
  assert.equal((await request({...limits,run_limit:40},409,key)).code,'IDEMPOTENCY_CONFLICT');
  assert.equal((await request(limits,409)).code,'REVISION_CONFLICT');
  await request({...limits,revision:1},409);
  const orgLimits={...limits,scope:'organization',storage_limit:'15',money:{currency:'USD',amount_limit:'5'}};
  const both=await request(orgLimits);
  assert.equal(both.organization.money.available,'5');
  assert.equal(both.history.length,2);
  await boot(dir+'/seed.json');
  assert.equal((await request()).project.run_limit,30);
  const upload=await owner.query("INSERT INTO harniqo.workbench_uploads(organization_id,project_id,principal_id,id,"+
    "request_key,request_hash,filename,media_type,size_bytes,sha256,state,expires_at) "+
    "VALUES($1,$2,$3,gen_random_uuid(),gen_random_uuid()::text,repeat('a',64),'x','text/plain',6,repeat('b',64),'prepared',now()+interval '1 hour') RETURNING id",
    [org,pid,actor]);
  const put=async(size)=>owner.query("INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,"+
    "object_key,purpose,upload_id,filename,size_bytes,sha256) VALUES($1,$2,$3,$4,'input',$5,'x',$6,repeat('b',64))",
    [org,pid,actor,['harniqo',org,pid,actor,randomUUID()].join('/'),upload.rows[0].id,size]);
  const race=await Promise.allSettled([put(6),put(6)]);
  assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(race.find(x=>x.status==='rejected').reason.message,'project_storage_limit');
  await assert.rejects(owner.query("UPDATE harniqo.workbench_objects SET state='deleting'"),{code:'23514'});
  await owner.query("UPDATE harniqo.workbench_objects SET writer_until=clock_timestamp()-interval '1 minute'");
  await owner.query("UPDATE harniqo.workbench_objects SET state='deleting'");
  assert.equal((await request()).organization.storage_used,'6');
  const larger={...limits,revision:1,storage_limit:'100',money:null};
  await request(larger);
  await assert.rejects(put(10),{code:'HQ108',message:'organization_storage_limit'});
  await owner.query("UPDATE harniqo.workbench_objects SET state='deleted',deleted_at=clock_timestamp()");
  await owner.query("UPDATE harniqo.workbench_objects SET state='deleted'");
  assert.equal((await request()).project.storage_used,'0');
  await put(15);
  assert.equal((await request()).organization_storage_exhausted,true);
  const pending=await owner.query("SELECT resource_id,id FROM harniqo.commands WHERE operation='submit_run'");
  const tx=await control.connect();
  async function reserve() {
    await tx.query('BEGIN');
    try {
      await tx.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true)",[org,actor]);
      const {resource_id,id}=pending.rows[0];
      return (await tx.query('SELECT harniqo.reserve_workbench_run($1,$2) AS result',[resource_id,id])).rows[0].result;
    } finally { await tx.query('ROLLBACK'); }
  }
  const update=async(held,settled)=>owner.query("UPDATE harniqo.project_spend_accounts SET held=$1,settled=$2",[held,settled]);
  let after;
  try {
    assert.equal(await reserve(),'reserved');
    assert.equal((await request()).organization.money.held,'0');
    await update('4','0');
    await assert.rejects(reserve(),{code:'HQ402',message:'organization_spend_exhausted'});
    after=await request();
    assert.equal(after.project.admitted_runs,0);
    assert.equal(after.project.money.held,'4');
    assert.equal(after.organization.currencies[0].held,'4');
  } finally { tx.release(); }
  assert.equal((await request()).organization_funds_exhausted,true);
  await assert.rejects(update('6','0'),{code:'HQ402'});
  await update('0','5.000000000001');
  const over=await request();
  assert.equal(over.organization.money.available,'-0.000000000001');
  assert.deepEqual(over.project.money.alerts,['account_mismatch']);
  await grant('revoke');
  await grant('grant',enable);
  await request(limits,403,key);
  const member=await request();
  assert.deepEqual(member.history,[]);
  assert.equal(member.organization,null);
  assert.equal(member.project.money.settled,'5.000000000001');
  if(process.env.HARNIQO_TEST_DESKTOP_RECOVERY==='1') {
    // Replay the exact HTTP views through the compiled desktop parser, including declared drift.
    const {DesktopWorkbench}=await import('../desktop/.test-build/src/main/workbench.js');
    const {platformBuild}=await import('../desktop/.test-build/tests/platform-fixture.js');
    const id=randomUUID(),rev=randomUUID();
    let view;
    const client=new DesktopWorkbench('https://platform.example.invalid:10051','fixture-token',Date.now()+60000,async url=>{
      const route=new URL(String(url)).pathname;
      if(route==='/v1/handshakes') return Response.json({...platformBuild,platform_id:org,platform_epoch:rev,
        selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
      if(route==='/v1/workbench/deployments') return Response.json({deployments:[{id,name:'Hermes',harness:'hermes',
        organization_id:org,project_id:pid,session_id:rev,configuration_revision_id:rev,
        deployment_revision_id:rev,input_snapshot_id:rev,budget_policy_id:rev}]});
      assert.equal(route,path);
      return Response.json(view);
    },{sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
    try {
      assert.ok((await client.list()).ok);
      for(view of [first,both,after,over,member]) {
        assert.deepEqual(await client.usageLimits(id),{ok:true,...view});
      }
      console.log('M7-05 desktop accepted five PG17 snapshots including flagged drift and revoked admin view');
    } finally {client.close();}
  }
  await assert.rejects(owner.query('DELETE FROM harniqo.quota_history'),/immutable_spend_record/);
  console.log('Real PG17 roles and HTTP injection: scoped grants, revocation, replay, revision conflicts, re-seed, storage race, deletion and money checks OK');
} finally {
  await app.close();
  await Promise.all([db.destroy(),owner.end()]);
}
"""


if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp).resolve()
        def suite(server):
            execute(server,SCOPE+CATALOG+ADMISSION.split('INSERT INTO harniqo.project_spend_revisions')[0])
            subprocess.run(['node','--input-type=module','-e',TEST,root/'config'],cwd=ROOT/'apps/control-plane',
                           check=True,timeout=60)
        exercise(root,IMAGES['postgres'],capture=True,coordinated=suite)
