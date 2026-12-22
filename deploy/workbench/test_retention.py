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
from test_recovery_authority import execute, SEED, STARTED

# A retired workspace with a previously finished run, plus a second project
# outside the project grant to check organization-wide impact aggregation.
OLDER = '''
 INSERT INTO harniqo.workbench_project_budgets(organization_id,project_id,budget_policy_id,run_limit,concurrent_limit)
 SELECT organization_id,gen_random_uuid(),gen_random_uuid(),10,1 FROM harniqo.workbench_organization_budgets;
 INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,
   deployment_id,deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,
   budget_policy_id,execution_target_id,enabled,superseded)
 SELECT organization_id,project_id,principal_id,gen_random_uuid(),gen_random_uuid(),
   deployment_id,deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,
   budget_policy_id,execution_target_id,false,true FROM harniqo.run_targets;
 INSERT INTO harniqo.legacy_runtime_links
 SELECT t.session_id,t.deployment_revision_id,r.id FROM harniqo.run_targets t CROSS JOIN harniqo.runtime_releases r
 WHERE t.superseded;
 INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,deployment_revision_id,
    configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,required_capabilities,prompt,state,
    revision,last_seq,accepted_at,ended_at,output_text)
 SELECT organization_id,project_id,principal_id,gen_random_uuid(),session_id,workspace_id,deployment_revision_id,
    configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,ARRAY[]::text[],'past','failed',
    2,2,now()-interval '11 days',now()-interval '10 days','' FROM harniqo.run_targets WHERE superseded;
'''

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
const path='/v1/organizations/'+org+'/projects/'+pid+'/retention';
const boot=async(...args)=>promisify(execFile)(process.execPath,['../../deploy/workbench/bootstrap.mjs',dir,...args]);
const grant=(action,scope,key=randomUUID())=>boot('retention-admin',action,org,actor,key,scope);
async function request(payload,expected=200,key=randomUUID(),url=path) {
  const r=await app.inject({method:payload?'POST':'GET',url,payload,
    headers:{'x-forwarded-proto':'https','idempotency-key':key}});
  assert.equal(r.statusCode,expected,r.body);
  return r.json();
}
try {
  await registerWorkbench(app,{db,platform,authenticate:async()=>({organizationId:org,principalId:actor}),
    site:{organizationId:org,platformId:platform.platform_id,epoch:platform.platform_epoch}});

  const days={inputs:null,history:7,traces:1,artifacts:null,reports:12,audit:30};
  const body={scope:'project',days,hold:false,project_revision:0,organization_revision:0,reason:'Keep run records',confirmation:null};
  const view=await request();
  assert.equal(view.can_manage_project,false);
  assert.equal(view.effective.days.history,null);
  await request(body,403);
  await request(undefined,403,randomUUID(),path.replace(pid,randomUUID()));
  await request(undefined,403,randomUUID(),path.replace(org,randomUUID()));
  await assert.rejects(control.query('SELECT * FROM harniqo.retention_history'),{code:'42501'});
  await assert.rejects(control.query('SELECT harniqo.retention_rule($1,NULL)',[org]),{code:'42501'});
  const grantId=randomUUID();
  await grant('grant',pid,grantId);
  await grant('grant',pid,grantId);
  await request({...body,scope:'organization'},403);
  await request({...body,days:{...days,history:0}},400);
  await request({...body,reason:'  '},400);
  const key=randomUUID();
  const first=await request(body,200,key);
  assert.equal(first.project.revision,0);
  assert.equal(first.preview.effective.days.history,7);
  const impact=first.preview.impact;
  assert.equal(impact.projects,1);
  assert.equal(impact.active_runs,1);
  assert.equal(impact.unsettled_runs,1);
  assert.deepEqual(impact.categories.history,{total:2,protected:1,due:1});
  assert.deepEqual(impact.categories.traces,{total:1,protected:1,due:0});
  const old={...body,confirmation:first.preview.confirmation};
  await request(old,409);
  await request({...old,hold:true},409,key);
  assert.equal((await request()).project.revision,0);
  await owner.query("SELECT harniqo.runner_status(id,'reconciling') FROM harniqo.runs WHERE ended_at IS NULL");
  await request(old,409,key);
  const again=await request(body,200,key);
  assert.equal(again.preview.impact.uncertain_runs,1);
  assert.equal(again.preview.impact.active_runs,0);
  const confirmed={...body,confirmation:again.preview.confirmation};
  const saved=await request(confirmed,200,key);
  assert.equal(saved.committed_revision,1);
  assert.equal(saved.project.revision,1);
  assert.equal(saved.preview,null);
  assert.deepEqual(saved.effective.days,days);
  await request({...confirmed,reason:'other'},409,key);
  await request(body,409);
  await grant('grant','organization');
  const floor={...body,scope:'organization',project_revision:1,hold:true,days:{...days,history:90,inputs:10}};
  const orgKey=randomUUID(),review=await request(floor,200,orgKey);
  assert.equal(review.preview.impact.projects,2);
  assert.deepEqual(review.preview.impact.categories.history,{total:2,protected:2,due:0});
  assert.equal(review.preview.effective.days.inputs,null);
  assert.equal(review.preview.effective.days.history,90);
  assert.equal(review.preview.effective.hold,true);
  const committed=await request({...floor,confirmation:review.preview.confirmation},200,orgKey);
  assert.deepEqual(committed.effective,review.preview.effective);
  assert.equal(committed.organization.revision,1);
  assert.equal((await request(confirmed,200,key)).effective.hold,true);
  await grant('revoke','organization');
  await request({...floor,confirmation:review.preview.confirmation},403,orgKey);
  const next={...body,organization_revision:1,project_revision:1};
  const pendingKey=randomUUID(),pending=await request(next,200,pendingKey);
  assert.equal(pending.preview.effective.hold,true);
  await grant('revoke',pid);
  await grant('grant',pid,grantId);
  await request({...next,confirmation:pending.preview.confirmation},403,pendingKey);
  await request(confirmed,403,key);
  assert.equal((await request()).can_manage_project,false);
  assert.equal((await owner.query('SELECT * FROM harniqo.retention_history')).rowCount,2);
  await assert.rejects(owner.query('DELETE FROM harniqo.retention_history'),/immutable_spend_record/);
  await owner.query('UPDATE harniqo.project_memberships SET can_read=false,can_submit=false,can_approve=false');
  await request(undefined,403);
  console.log('PG17 + control role: scoped grants, live and uncertain work, impact conflicts, replay, floors, hold and revocation passed');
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
            execute(server,SEED+STARTED+OLDER)
            subprocess.run(['node','--input-type=module','-e',TEST,root/'config'],cwd=ROOT/'apps/control-plane',
                           check=True,timeout=60)
        exercise(root,IMAGES['postgres'],capture=True,coordinated=suite)
