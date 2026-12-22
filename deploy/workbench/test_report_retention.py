"""Report projection retention on PG17 using synthetic comparison and experiment jobs."""
import os
from pathlib import Path
import subprocess
import tempfile
from test_retention import ROOT, IMAGES, PRELUDE, SEED, STARTED, OLDER, exercise, execute

TEST=PRELUDE.replace('db,platform,authenticate:', 'db,platform,assets:{},authenticate:')+r"""
  const past=(await owner.query("SELECT * FROM harniqo.runs WHERE state='failed'")).rows[0];
  const rid=past.id,base=path.replace('/retention',''),url=base+'/runs/'+rid+'/disposition';
  const preview=(key=randomUUID())=>request({action:'preview',scope:'run',confirmation:null},200,key,url);
  const expire=async apply=>(await owner.query('SELECT harniqo.expire_reports($1) AS n',[apply])).rows[0].n;
  const remove=(key,confirmation,status=200)=>request({action:'delete_reports',scope:'run',confirmation},status,key,url);
  const policy=async(revision,hold=false)=>{
    const key=randomUUID(),body={scope:'project',project_revision:revision,organization_revision:0,hold,
      days:{inputs:null,history:1,traces:1,artifacts:null,reports:7,audit:7},reason:'report retention',confirmation:null};
    const proposal=await request(body,200,key);
    await request({...body,confirmation:proposal.preview.confirmation},200,key);
  };
  await owner.query(`    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
      SELECT organization_id,project_id,principal_id,gen_random_uuid(),id,1,ended_at,
        '{"type":"run.status_changed","payload":{"state":"accepted","run_revision":1}}' FROM harniqo.runs WHERE state='failed';
    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
      SELECT organization_id,project_id,principal_id,gen_random_uuid(),id,2,ended_at,
        '{"type":"run.status_changed","payload":{"previous_state":"accepted","state":"failed","run_revision":2}}' FROM harniqo.runs WHERE state='failed';
`);
  const cid=randomUUID(),eid=randomUUID();
  await owner.query(`INSERT INTO harniqo.comparisons(id,organization_id,project_id,principal_id,request_key,plan,created_at)
    VALUES($1,$2,$3,$4,'comparison-fixture',$5,now()-interval '20 days')`,[cid,org,pid,actor,
    {organization_id:org,project_id:pid,candidates:[{},{}],draft:{},blockers:[],snapshot_sha256:'a'.repeat(64)}]);
  await owner.query(`INSERT INTO harniqo.comparison_jobs(comparison_id,root_id,ordinal,organization_id,project_id,
      principal_id,snapshot_id,session_id,run_id,queued_at)
    SELECT $1,session_id,CASE WHEN state='failed' THEN 1 ELSE 2 END,organization_id,project_id,principal_id,input_snapshot_id,
      CASE WHEN state='failed' THEN session_id END,CASE WHEN state='failed' THEN id END,now()-interval '11 days'
    FROM harniqo.runs`,[cid]);
  const review=()=>owner.query(`INSERT INTO harniqo.comparison_reviews(organization_id,project_id,author_id,
      comparison_id,request_key,review)
    VALUES($1,$2,$3,$4,$5,$6)`,[org,pid,actor,cid,randomUUID(),{kind:'note',root_id:past.session_id,
      reason:'private review',task_scope:'fixture'}]);
  await grant('grant',pid);
  await policy(0);
  const waiting=await preview();
  assert.equal(waiting.categories.history.linked,1);
  assert.equal(waiting.categories.reports.linked,1);
  assert.equal(waiting.reports_confirmation,undefined);
  assert.equal(await expire(true),0);
  await owner.query("UPDATE harniqo.comparison_jobs SET issue='CANCELLED' WHERE ordinal=2");
  assert.equal((await preview()).categories.reports.within_retention,1);
  await owner.query("UPDATE harniqo.comparison_jobs SET closed_at=now()-interval '9 days' WHERE ordinal=2");
  const stale=randomUUID(),before=await preview(stale);
  assert.ok(before.reports_confirmation);
  await review();
  await remove(stale,before.reports_confirmation,409);
  assert.equal(await expire(true),0);
  await owner.query("UPDATE harniqo.comparison_reviews SET created_at=now()-interval '8 days'");
  await policy(1,true);
  assert.equal(await expire(true),0);
  assert.equal((await preview()).reports_confirmation,undefined);
  await policy(2);
  const key=randomUUID(),view=await preview(key);
  assert.deepEqual(view.report_selection,[{kind:'comparison',id:cid,runs:1,reviews:1}]);
  assert.equal(await expire(false),1);
  await remove(key,view.confirmation,409);
  await request({action:'delete_reports',scope:'run',confirmation:view.reports_confirmation},403,key,url.replace(pid,randomUUID()));
  await grant('revoke',pid);
  await remove(key,view.reports_confirmation,403);
  await grant('grant',pid);
  const clear=()=>remove(key,view.reports_confirmation);
  for(const receipt of await Promise.all([clear(),clear()])) {
    assert.deepEqual(receipt.committed,{action:'delete_reports',changed:1});
    assert.equal(receipt.categories.reports.total,0);
    assert.equal(receipt.categories.history.linked,0);
  }
  await assert.rejects(review(),{code:'HQ062'});
  await assert.rejects(control.query("SELECT harniqo.expire_reports(true)"),{code:'42501'});
  await assert.rejects(control.query("SELECT harniqo.retained_comparison_metrics($1,$2)",[pid,cid]),{code:'42501'});
  assert.equal((await owner.query('SELECT 1 FROM harniqo.comparison_reviews')).rowCount,0);
  assert.equal((await owner.query('SELECT 1 FROM harniqo.comparisons')).rowCount,1);
  await request(undefined,404,randomUUID(),base+'/comparisons/'+cid+'/reviews');
  await request(undefined,404,randomUUID(),base+'/comparisons/'+cid+'/report');
  const dataset=randomUUID();
  await owner.query(`INSERT INTO harniqo.dataset_versions(id,organization_id,project_id,author_id,name,license,
    confidential,version,sha256,task_count) VALUES($1,$2,$3,$4,'fixture','MIT',true,1,repeat('a',64),1)`,
    [dataset,org,pid,actor]);
  await owner.query(`INSERT INTO harniqo.experiment_manifests(organization_id,project_id,author_id,id,dataset_id,
    request_key,created_at,manifest) VALUES($1,$2,$3,$4,$5,'fixture',now()-interval '20 days',$6)`,
    [org,pid,actor,eid,dataset,{draft:{experiment_id:eid},dataset:{id:dataset},tasks:[{}],
      trials:[{ordinal:1,task:1,candidate:1,repetition:1,issues:[]},
        {ordinal:2,task:1,candidate:2,repetition:1,issues:['UNSUPPORTED']}]}]);
  await owner.query(`INSERT INTO harniqo.trial_jobs(organization_id,project_id,principal_id,experiment_id,ordinal,
    session_id,snapshot_id,run_id,queued_at)
    SELECT organization_id,project_id,principal_id,$1,1,session_id,input_snapshot_id,id,now()-interval '11 days'
    FROM harniqo.runs WHERE state='failed'`,[eid]);
  assert.equal(await expire(true),0); // outstanding Harbor receipt
  await owner.query("UPDATE harniqo.harbor_exchanges SET disposition='no_attempt',finished_at=now()-interval '9 days'");
  assert.deepEqual((await preview()).report_selection,[{kind:'experiment',id:eid,runs:1,reviews:0}]);
  assert.equal(await expire(false),1);
  assert.equal(await expire(true),1);
  assert.equal(await expire(true),0);
  await request(undefined,404,randomUUID(),base+'/experiments/'+eid+'/report');
  const connection=await control.connect();
  try {
    await connection.query('BEGIN');
    await connection.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true)",[org,actor]);
    const row=(await connection.query('SELECT harniqo.experiment_usage($1,$2,0) AS usage,harniqo.trial_review_summary($1,$2) AS reviews',[pid,eid])).rows[0];
    assert.equal(row.usage.report_removed,true);
    assert.equal(row.usage.experiment_id,eid);
    assert.equal(row.reviews.can_review,false);
  } finally {await connection.query('ROLLBACK');connection.release();}
  await assert.rejects(owner.query('INSERT INTO harniqo.trial_reviews(experiment_id) VALUES($1)',[eid]),{code:'HQ062'});
  const exportKey=randomUUID(),after=await preview(exportKey);
  assert.equal(after.categories.reports.total,0);
  const result=await app.inject({method:'POST',url:base+'/runs/'+rid+'/export',
    headers:{'x-forwarded-proto':'https','idempotency-key':exportKey},payload:{scope:'run',confirmation:after.confirmation}});
  assert.equal(result.statusCode,200,result.rawPayload.subarray(0,190).toString());
  for(const token of [cid,eid,'private review']) assert.ok(!result.rawPayload.includes(token));
  assert.equal((await owner.query('SELECT 1 FROM harniqo.report_removals')).rowCount,2);
  assert.equal((await owner.query('SELECT 1 FROM harniqo.workbench_budget_reservations')).rowCount,1);
  console.log('PG17: whole comparison/experiment, active sibling, incompatible trial, Harbor, stale review, hold, revocation, replay, exports and scheduled removal passed');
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
