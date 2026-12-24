"""Real migrated database and API with synthetic task content, actors and object endpoint."""
import os
from pathlib import Path
import subprocess
import tempfile
from test_retention import ROOT, IMAGES, PRELUDE, SEED, STARTED, OLDER, exercise, execute

TEST=PRELUDE.replace('db,platform,authenticate:', 'db,platform,assets:{},authenticate:')+r"""
  const past=(await owner.query("SELECT * FROM harniqo.runs WHERE state='failed'")).rows[0];
  const live=(await owner.query("SELECT * FROM harniqo.runs WHERE state='running'")).rows[0];
  const rid=past.id,base=path.replace('/retention','/runs/'+rid);
  const send=(action,confirmation,key,expected=200,scope='run',id=rid)=>request({action,confirmation,scope},expected,key,
    path.replace('/retention','/runs/'+id+'/disposition'));
  const preview=(key,scope,id)=>send('preview',null,key,200,scope,id);
  const expire=async(kind,apply)=>(await owner.query('SELECT harniqo.expire_content($1,$2) AS n',[kind,apply])).rows[0].n;
  const get=async(suffix='',status=200)=>request(undefined,status,randomUUID(),base+suffix);
  const snapshot=()=>get('?include_prompt=true&include_output=true');
  const policy=async(rev,traces,hold=false,history=7)=>{
    const key=randomUUID(),body={scope:'project',days:{inputs:null,artifacts:null,history,audit:history,traces,reports:null},
      hold,project_revision:rev,organization_revision:0,reason:'history retention',confirmation:null};
    const proposal=await request(body,200,key);
    await request({...body,confirmation:proposal.preview.confirmation},200,key);
  };
  const search=async()=>request({filter:'all',text:'sensitive-instruction'},200,randomUUID(),'/v1/workbench/tasks/search');
  await owner.query(`UPDATE harniqo.runs SET prompt='sensitive-instruction',output_text='sensitive-answer' WHERE state='failed';
    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
      SELECT organization_id,project_id,principal_id,gen_random_uuid(),id,1,ended_at,
        '{"type":"run.status_changed","payload":{"state":"accepted","run_revision":1}}' FROM harniqo.runs WHERE state='failed';
    INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,source)
      SELECT organization_id,project_id,principal_id,gen_random_uuid(),id,2,ended_at,
        '{"type":"text.delta","payload":{"text":"sensitive-answer"}}' FROM harniqo.runs WHERE state='failed';
    INSERT INTO harniqo.hermes_attempts(organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,execution_target_id,
      deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,
      native_session_id,native_run_id,start_authorized_at,released_at)
      SELECT r.organization_id,r.project_id,r.principal_id,r.id,gen_random_uuid(),r.workspace_id,r.execution_target_id,
        r.deployment_revision_id,h.runtime_instance_id,h.harness_release_id,h.platform_epoch,h.instance_generation,
        'past-session','run_'||repeat('b',32),r.accepted_at,r.ended_at
      FROM harniqo.runs r CROSS JOIN harniqo.hermes_attempts h WHERE r.state='failed';
    INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,
    deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,
    required_capabilities,prompt,state,revision,last_seq,events_pruned_through,accepted_at,ended_at,output_text)
    SELECT organization_id,project_id,principal_id,gen_random_uuid(),session_id,workspace_id,deployment_revision_id,
      configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,required_capabilities,
      'second-task','failed',2,2,2,now()-interval '9 days',now()-interval '2 days','second-reply'
      FROM harniqo.runs WHERE state='failed';
    INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,
    deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,
    required_capabilities,prompt,state,revision,last_seq,events_pruned_through,accepted_at,ended_at,output_text,rerun_of)
    SELECT organization_id,project_id,principal_id,gen_random_uuid(),session_id,workspace_id,deployment_revision_id,
      configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,required_capabilities,
      'second-task','failed',2,2,2,now()-interval '9 days',now()-interval '2 days','second-reply',id
      FROM harniqo.runs WHERE prompt='second-task';
    INSERT INTO harniqo.runner_registrations(organization_id,project_id,execution_target_id,pool_id,platform_epoch,max_capacity,token_hash)
      SELECT organization_id,project_id,execution_target_id,gen_random_uuid(),platform_epoch,1,repeat('c',64)
      FROM harniqo.hermes_attempts WHERE released_at IS NOT NULL;
    INSERT INTO harniqo.runner_routes(organization_id,project_id,session_id,execution_target_id,pool_id,platform_epoch,runtime_instance_id)
      SELECT r.organization_id,r.project_id,r.session_id,r.execution_target_id,g.pool_id,h.platform_epoch,h.runtime_instance_id
      FROM harniqo.runs r JOIN harniqo.hermes_attempts h ON h.run_id=r.id CROSS JOIN harniqo.runner_registrations g
      WHERE r.state='failed';
    INSERT INTO harniqo.runner_assignments(runner_id,route_id,request_id,offered_proofs,run_id,attempt_id,expires_at,terminal_result)
      SELECT g.runner_id,t.route_id,gen_random_uuid(),'[]',h.run_id,h.attempt_id,now()-interval '1 day',
        '{"state":"failed","output_text":"sensitive-answer"}'
      FROM harniqo.runner_routes t CROSS JOIN harniqo.runner_registrations g CROSS JOIN harniqo.hermes_attempts h
      WHERE h.released_at IS NOT NULL;
    INSERT INTO harniqo.input_requests(organization_id,project_id,principal_id,run_id,attempt_id,runtime_instance_id,
      instance_generation,native_run_id,platform_epoch,lease_generation,prompt,expires_at,state,response)
      SELECT organization_id,project_id,principal_id,run_id,attempt_id,runtime_instance_id,instance_generation,
        native_run_id,platform_epoch,lease_generation,'{"promptId":"sample","question":"private-question"}',now(),'answered',
        '{"answer":"private-value"}' FROM harniqo.hermes_attempts WHERE released_at IS NOT NULL;
    INSERT INTO harniqo.output_approvals(organization_id,project_id,principal_id,run_id,attempt_id,runtime_instance_id,
      instance_generation,platform_epoch,lease_generation,native_run_id,prompt_id,generation,parameters_sha256,summary,expires_at,state)
      SELECT organization_id,project_id,principal_id,run_id,attempt_id,runtime_instance_id,instance_generation,platform_epoch,
        lease_generation,native_run_id,repeat('c',32),1,repeat('b',64),'private-approval',now(),'denied'
        FROM harniqo.hermes_attempts WHERE released_at IS NOT NULL;
    UPDATE harniqo.input_audit SET recorded_at=now()-interval '9 days';
    UPDATE harniqo.output_approval_audit SET recorded_at=now()-interval '9 days';`);
  assert.equal((await search()).items.length,1);
  assert.equal((await snapshot()).output.text,'sensitive-answer');
  await grant('grant',pid);
  await policy(0,30);
  const protectedView=await preview(randomUUID());
  assert.equal(protectedView.history_confirmation,undefined);
  assert.ok(protectedView.audit_confirmation);
  assert.equal(await expire('history',true),0);
  await policy(1,1);
  const oldKey=randomUUID(),old=await preview(oldKey);
  assert.ok(old.history_confirmation);
  assert.notEqual(old.history_confirmation,old.trace_confirmation);
  await policy(2,1,true);
  await send('delete_history',old.history_confirmation,oldKey,409);
  assert.equal(await expire('audit',true),0);
  await policy(3,1);
  const key=randomUUID(),view=await preview(key);
  assert.equal((await preview(randomUUID(),'run',live.id)).history_confirmation,undefined);
  await send('delete_history',view.trace_confirmation,key,409);
  await send('delete_history',view.history_confirmation,key,409,'session');
  await send('delete_history',view.history_confirmation,key,403,'run',randomUUID());
  await grant('revoke',pid);
  await send('delete_history',view.history_confirmation,key,403);
  await grant('grant',pid);
  assert.equal(await expire('history',true),0); // no implicit trace job
  const remove=()=>send('delete_history',view.history_confirmation,key);
  for(const receipt of await Promise.all([remove(),remove()])) {
    assert.deepEqual(receipt.committed,{action:'delete_history',changed:1});
    assert.equal(receipt.categories.history.total,0);
    assert.equal(receipt.categories.traces.total,0);
    assert.equal(receipt.categories.audit.total,2);
  }
  const after=await snapshot();
  assert.equal(after.history_removed,true);
  assert.equal(after.output.text,'');
  assert.equal(after.events_pruned_through,after.last_seq);
  assert.equal(after.recovery?.can_rerun??false,false);
  assert.equal(JSON.stringify(after).includes('sensitive-'),false);
  assert.equal((await search()).items.length,0);
  await get('/events?after=0',410);
  await get('/branch-inputs',404);
  await request({expected_run_revision:2,acknowledge_side_effects:true},404,randomUUID(),base+'/rerun');
  for(const query of ['INSERT INTO harniqo.runs(rerun_of) VALUES($1)',
    'INSERT INTO harniqo.session_branches(source_run_id) VALUES($1)'])
    await assert.rejects(owner.query(query,[rid]),{code:'HQ062'});
  const runner=(await owner.query('SELECT terminal_result,removed_result_sha256 FROM harniqo.runner_assignments')).rows[0];
  assert.equal(runner.terminal_result.output_text,undefined);
  assert.equal(runner.removed_result_sha256.length,32);
  await assert.rejects(control.query("SELECT harniqo.expire_content('audit',true)"),{code:'42501'});
  const next=randomUUID(),audit=await preview(next,'session');
  assert.equal(audit.history_confirmation,undefined);
  assert.equal(await expire('audit',false),2);
  const cleared=await send('delete_audit',audit.audit_confirmation,next,200,'session');
  assert.deepEqual(cleared.committed,{action:'delete_audit',changed:2});
  assert.equal(cleared.categories.audit.total,0);
  assert.equal(await expire('audit',true),0);
  for(const table of ['input_audit','input_requests','output_approvals','output_approval_audit'])
    assert.equal((await owner.query('SELECT 1 FROM harniqo.'+table)).rowCount,0);
  for(const table of ['input_requests','output_approvals'])
    await assert.rejects(owner.query('INSERT INTO harniqo.'+table+'(run_id) VALUES($1)',[rid]),{code:'HQ062'});
  const exportKey=randomUUID(),review=await preview(exportKey);
  const result=await app.inject({method:'POST',url:base+'/export',headers:{'x-forwarded-proto':'https','idempotency-key':exportKey},
    payload:{scope:'run',confirmation:review.confirmation}});
  assert.equal(result.statusCode,200,result.rawPayload.subarray(0,180).toString());
  assert.ok(result.rawPayload.includes('"history_removed":true'));
  assert.ok(!result.rawPayload.includes('sensitive-')&&!result.rawPayload.includes('private-'));
  assert.equal((await owner.query('SELECT 1 FROM harniqo.workbench_budget_reservations')).rowCount,1);
  await owner.query(`
    INSERT INTO harniqo.output_approvals(organization_id,project_id,principal_id,run_id,attempt_id,runtime_instance_id,
      instance_generation,platform_epoch,lease_generation,native_run_id,prompt_id,generation,parameters_sha256,summary,expires_at,state)
      SELECT organization_id,project_id,principal_id,
        (SELECT id FROM harniqo.runs WHERE rerun_of IS NOT NULL),gen_random_uuid(),runtime_instance_id,instance_generation,platform_epoch,
        lease_generation,native_run_id,repeat('d',32),1,repeat('b',64),'private-approval',now(),'denied'
        FROM harniqo.hermes_attempts WHERE released_at IS NOT NULL;
    UPDATE harniqo.output_approval_audit SET recorded_at=now()-interval '9 days'`);
  assert.equal(await expire('audit',true),0); // the run itself ended only two days ago
  await policy(4,1,false,1);
  assert.equal(await expire('audit',true),1);
  assert.equal(await expire('audit',true),0);
  assert.equal(await expire('history',false),2);
  assert.equal(await expire('history',true),2);
  assert.equal(await expire('history',true),0);
  assert.equal((await preview(randomUUID(),'session')).categories.history.total,0);
  assert.equal((await owner.query("SELECT 1 FROM harniqo.runs WHERE id=$1 AND prompt='synthetic'",[live.id])).rowCount,1);
  console.log('PG17: scoped history, separate audit, consent, retention, hold, revocation, retry, Runner copy, search, export, rerun and replay passed');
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
