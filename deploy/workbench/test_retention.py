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

PRELUDE=r"""
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {Kysely,PostgresDialect} from 'kysely';
import Fastify from 'fastify';
import {pruneRunEvents} from './workbench-retention.ts';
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

"""
TEST=PRELUDE+r"""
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
  // Use the older, retired session and the active one in the same project.
  const tasks='/v1/workbench/tasks';
  const all=await request(undefined,200,randomUUID(),tasks);
  const past=all.items.find(t=>t.state==='failed'),live=all.items.find(t=>t.state==='reconciling');
  const url=id=>path.replace('/retention','/runs/'+id+'/disposition');
  const preview={scope:'session',action:'preview',confirmation:null};
  await request(preview,403,randomUUID(),url(randomUUID()));
  await request(preview,403,randomUUID(),url(past.id).replace(pid,randomUUID()));
  await request({...preview,action:'delete'},400,randomUUID(),url(past.id));
  const pendingArchive=randomUUID();
  const blocked=await request(preview,200,pendingArchive,url(live.id));
  assert.equal(blocked.uncertain_runs,1);
  assert.equal(blocked.unsettled_runs,1);
  assert.equal(blocked.pending_writers,1);
  await request({...preview,action:'archive',confirmation:blocked.confirmation},409,pendingArchive,url(live.id));
  const archiveKey=randomUUID(),secondKey=randomUUID();
  const inspect=await request(preview,200,archiveKey,url(past.id));
  const parallel=await request(preview,200,secondKey,url(past.id));
  assert.equal(inspect.session_id,past.target.session_id);
  assert.equal(inspect.runs,1);
  assert.equal(inspect.categories.history.within_retention,0);
  assert.ok(Date.parse(inspect.categories.history.retain_until)<Date.now());
  assert.equal(inspect.archived,0);
  assert.ok(!('members' in inspect));
  const archive={...preview,action:'archive',confirmation:inspect.confirmation};
  await request(archive,409,secondKey,url(past.id));
  const archived=await request(archive,200,archiveKey,url(past.id));
  assert.deepEqual(archived.committed,{action:'archive',changed:1});
  assert.equal(archived.archived,1);
  assert.equal((await request(undefined,200,randomUUID(),tasks)).items.length,1);
  const search=await request({filter:'archived',text:'past'},200,randomUUID(),tasks+'/search');
  assert.deepEqual(search.items.map(t=>t.id),[past.id]);
  await request({...archive,confirmation:parallel.confirmation},409,secondKey,url(past.id));
  await request({...archive,action:'restore'},409,archiveKey,url(past.id));
  const restoreKey=randomUUID();
  const single=await request({...preview,scope:'run'},200,restoreKey,url(past.id));
  const restore={scope:'run',action:'restore',confirmation:single.confirmation};
  assert.equal((await request(restore,200,restoreKey,url(past.id))).archived,0);
  assert.equal((await request(archive,200,archiveKey,url(past.id))).archived,0);
  await request({...archive,confirmation:parallel.confirmation},409,secondKey,url(past.id));
  assert.equal((await request(undefined,200,randomUUID(),tasks+'?filter=archived')).items.length,0);
  assert.equal((await request(undefined,200,randomUUID(),tasks)).items.length,2);
  const multiKey=randomUUID();
  const beforeAppend=await request(preview,200,multiKey,url(past.id));
  // A new turn arriving after preview must not be silently swept into a batch.
  await owner.query(`INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,
    deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,
    required_capabilities,prompt,state,revision,last_seq,accepted_at,ended_at,output_text)
    SELECT organization_id,project_id,principal_id,gen_random_uuid(),session_id,workspace_id,deployment_revision_id,
      configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,required_capabilities,
      'new turn','failed',2,2,now()-interval '10 days',now()-interval '9 days','' FROM harniqo.runs WHERE id=$1`,[past.id]);
  await request({...archive,confirmation:beforeAppend.confirmation},409,multiKey,url(past.id));
  const both=await request(preview,200,multiKey,url(past.id));
  assert.equal(both.runs,2);
  const batch={...archive,confirmation:both.confirmation};
  const retries=await Promise.all([request(batch,200,multiKey,url(past.id)),request(batch,200,multiKey,url(past.id))]);
  assert.ok(retries.every(r=>r.committed.changed===2&&r.archived===2));
  const partialKey=randomUUID();
  const one=await request({...preview,scope:'run'},200,partialKey,url(past.id));
  await request({...restore,confirmation:one.confirmation},200,partialKey,url(past.id));
  const undoKey=randomUUID();
  const partial=await request(preview,200,undoKey,url(past.id));
  assert.equal(partial.archived,1);
  const undone=await request({...restore,scope:'session',confirmation:partial.confirmation},200,undoKey,url(past.id));
  assert.equal(undone.committed.changed,1);
  assert.equal(undone.archived,0);

  const ownerDb=new Kysely({dialect:new PostgresDialect({pool:owner})});
  const scope={organizationId:org,projectId:pid,principalId:actor};
  const prune=()=>pruneRunEvents(ownerDb,scope,{retentionDays:1,apply:true});
  const expire=async apply=>(await owner.query('SELECT harniqo.expire_traces($1) AS n',[apply])).rows[0].n;
  const seed=async(seq)=>owner.query(`INSERT INTO harniqo.run_events
    (organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
    SELECT organization_id,project_id,principal_id,gen_random_uuid(),id,$1::bigint,ended_at,
      CASE WHEN $1=1 THEN '{"type":"run.status_changed","payload":{"state":"accepted","run_revision":1}}'::jsonb
      ELSE '{"type":"run.status_changed","payload":{"state":"failed","run_revision":2}}'::jsonb END
    FROM harniqo.runs WHERE ended_at IS NOT NULL AND events_pruned_through=0 ON CONFLICT DO NOTHING`,[seq]);
  await seed(1);
  assert.equal(await expire(true),0);
  assert.equal((await request(preview,200,randomUUID(),url(past.id))).trace_confirmation,undefined);
  await seed(2);
  await assert.rejects(control.query('SELECT harniqo.expire_traces(true)'),{code:'42501'});
  await assert.rejects(control.query('SELECT harniqo.remove_trace_ranges(NULL)'),{code:'42501'});
  assert.equal(await expire(false),2);
  const purgeKey=randomUUID(),purgePreview=await request(preview,200,purgeKey,url(past.id));
  assert.equal(purgePreview.categories.traces.total,2);
  assert.ok(purgePreview.trace_confirmation);
  const purge={...preview,action:'delete_traces',confirmation:purgePreview.trace_confirmation};
  await request({...purge,confirmation:purgePreview.confirmation},409,purgeKey,url(past.id));
  await request({...purge,scope:'run'},409,purgeKey,url(past.id));
  await request(purge,409,randomUUID(),url(past.id));
  await grant('revoke',pid);
  await request(purge,403,purgeKey,url(past.id));
  assert.equal((await request(preview,200,randomUUID(),url(past.id))).trace_confirmation,undefined);
  await grant('grant',pid);
  const reviewOne=randomUUID();
  const oneRun=await request({...preview,scope:'run'},200,reviewOne,url(past.id));
  const deleteOne={...purge,scope:'run',confirmation:oneRun.trace_confirmation};
  const receipts=await Promise.all([1,2].map(()=>request(deleteOne,200,reviewOne,url(past.id))));
  for(const r of receipts) {
    assert.deepEqual(r.committed,{action:'delete_traces',changed:1});
    assert.equal(r.categories.traces.total,0);
  }
  await request(purge,409,purgeKey,url(past.id));
  await request({...deleteOne,scope:'session'},409,reviewOne,url(past.id));
  const afterPurge=(await owner.query('SELECT prompt,output_text,events_pruned_through FROM harniqo.runs WHERE id=$1',[past.id])).rows[0];
  assert.deepEqual(afterPurge,{prompt:'past',output_text:'',events_pruned_through:'2'});
  assert.equal(await expire(false),1);
  assert.equal((await owner.query('SELECT * FROM harniqo.trace_removals')).rowCount,1);
  const policyKey=randomUUID();
  const beforePolicy=await request(preview,200,policyKey,url(past.id));
  await grant('grant','organization');
  const floor={...body,scope:'organization',project_revision:1,hold:true,days:{...days,history:90,inputs:10}};
  const orgKey=randomUUID(),review=await request(floor,200,orgKey);
  assert.equal(review.preview.impact.projects,2);
  assert.deepEqual(review.preview.impact.categories.history,{total:3,protected:3,due:0});
  assert.equal(review.preview.effective.days.inputs,null);
  assert.equal(review.preview.effective.days.history,90);
  assert.equal(review.preview.effective.hold,true);
  const committed=await request({...floor,confirmation:review.preview.confirmation},200,orgKey);
  assert.deepEqual(committed.effective,review.preview.effective);
  await request({...archive,confirmation:beforePolicy.confirmation},409,policyKey,url(past.id));
  const held=await request(preview,200,randomUUID(),url(past.id));
  assert.equal(held.effective.hold,true);
  assert.equal(held.trace_confirmation,undefined);
  await request({...purge,confirmation:beforePolicy.trace_confirmation},409,policyKey,url(past.id));
  assert.equal(await expire(true),0);
  assert.equal((await prune()).prunedRuns,0);
  assert.equal(held.categories.history.within_retention,2);
  await assert.rejects(control.query('SELECT * FROM harniqo.task_archives'),{code:'42501'});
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
  await request(deleteOne,403,reviewOne,url(past.id));
  await grant('grant','organization');
  const resume={...floor,hold:false,organization_revision:1};
  const resumeKey=randomUUID(),resuming=await request(resume,200,resumeKey);
  await request({...resume,confirmation:resuming.preview.confirmation},200,resumeKey);
  assert.equal(await expire(true),1);
  assert.equal(await expire(true),0);
  assert.equal((await owner.query('SELECT * FROM harniqo.trace_removals')).rowCount,2);
  await owner.query(`INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,
    deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,
    required_capabilities,prompt,state,revision,last_seq,accepted_at,ended_at,output_text)
    SELECT organization_id,project_id,principal_id,gen_random_uuid(),session_id,workspace_id,deployment_revision_id,
      configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,required_capabilities,
      'expired','failed',2,2,now()-interval '8 days',now()-interval '7 days','retained'
      FROM harniqo.runs CROSS JOIN generate_series(1,2) WHERE id=$1`,[past.id]);
  await seed(1);
  await seed(2);
  const groupKey=randomUUID(),group=await request(preview,200,groupKey,url(past.id));
  assert.equal(group.categories.traces.total,2);
  const firstPage=await pruneRunEvents(ownerDb,scope,{retentionDays:1,maxEvents:1,apply:true});
  assert.equal(firstPage.prunedEvents,1);
  await request({...purge,confirmation:group.trace_confirmation},409,groupKey,url(past.id));
  const revised=await request(preview,200,groupKey,url(past.id));
  const receipt=await request({...purge,confirmation:revised.trace_confirmation},200,groupKey,url(past.id));
  assert.deepEqual(receipt.committed,{action:'delete_traces',changed:2});
  assert.equal(receipt.categories.traces.total,0);
  assert.equal((await owner.query("SELECT * FROM harniqo.runs WHERE output_text='retained' AND events_pruned_through=2")).rowCount,2);
  assert.equal((await owner.query('SELECT * FROM harniqo.run_events WHERE run_id=$1',[live.id])).rowCount>0,true);
  console.log('Trace purge: gap, distinct consent, scope, replay, revocation, hold, owner dry run and scheduled expiry passed');
  await assert.rejects(owner.query('DELETE FROM harniqo.retention_history'),/immutable_spend_record/);
  await owner.query('UPDATE harniqo.project_memberships SET can_read=false,can_submit=false,can_approve=false');
  await request(undefined,403);
  await request(archive,403,archiveKey,url(past.id));
  console.log('Archive and restore, forecast, task filters, stale and unauthorized commands passed');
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
