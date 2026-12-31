"""Deletion and storage ACKs with actual control/migrator roles and synthetic file objects."""
import os
from pathlib import Path
import subprocess
import tempfile

from test_retention import ROOT, IMAGES, PRELUDE, SEED, STARTED, OLDER, exercise, execute

TEST=r"""
import {sweepSite} from './workbench-assets/lifecycle.ts';
import {readArtifact,createInputSnapshot} from './workbench-assets/store.ts';
import {createHash} from 'node:crypto';
"""+PRELUDE+r"""
  const ownerDb=new Kysely({dialect:new PostgresDialect({pool:owner})});
  const scope={organizationId:org,projectId:pid,principalId:actor};
  const past=(await owner.query("SELECT * FROM harniqo.runs WHERE state='failed'")).rows[0];
  const active=(await owner.query("SELECT * FROM harniqo.runs WHERE ended_at IS NULL")).rows[0];
  const object=()=>['harniqo',org,pid,actor,randomUUID()].join('/');
  const input=object(),output=object(),upload=randomUUID(),snap=randomUUID(),snapKey=randomUUID();
  const attempt=randomUUID(),artifact=randomUUID(),run=randomUUID();
  const hash=createHash('sha256').update(JSON.stringify([upload])).digest('hex');
  await owner.query(`INSERT INTO harniqo.workbench_uploads(organization_id,project_id,principal_id,id,
    request_key,request_hash,filename,media_type,size_bytes,sha256,state,expires_at)
    VALUES($1,$2,$3,$4,gen_random_uuid()::text,repeat('a',64),'example.txt','text/plain',11,repeat('b',64),
      'prepared',now()+interval '1 hour')`,[org,pid,actor,upload]);
  await owner.query(`INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,purpose,
    upload_id,filename,size_bytes,sha256,published_at,writer_until)
    VALUES($1,$2,$3,$4,'input',$5,'example.txt',11,repeat('b',64),now()-interval '15 days',now()-interval '14 days')`,
    [org,pid,actor,input,upload]);
  await owner.query("UPDATE harniqo.workbench_uploads SET verified_at=now()-interval '15 days',object_key=$1,state='ready' WHERE id=$2",[input,upload]);
  await owner.query("INSERT INTO harniqo.input_snapshots(organization_id,project_id,principal_id,id,request_key,request_hash) VALUES($1,$2,$3,$4,$5,$6)",
    [org,pid,actor,snap,snapKey,hash]);
  await owner.query("INSERT INTO harniqo.input_snapshot_files VALUES($1,$2,$3,$4,$5,0)",[org,pid,actor,snap,upload]);
  const addRun=id=>owner.query(`INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,
    deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,
    required_capabilities,prompt,state,revision,last_seq,accepted_at,ended_at,output_text)
    SELECT organization_id,project_id,principal_id,$1,session_id,workspace_id,deployment_revision_id,
      configuration_revision_id,$2,budget_policy_id,execution_target_id,required_capabilities,
      'file run','failed',2,2,now()-interval '10 days',now()-interval '9 days','saved result'
      FROM harniqo.runs WHERE id=$3`,[id,snap,past.id]);
  await addRun(run);
  async function attach(id,key,rid) {
    await owner.query(`INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,purpose,
      run_id,attempt_id,filename,size_bytes,sha256,published_at)
      VALUES($1,$2,$3,$4,'artifact',$5,$6,$7,11,repeat('b',64),now()-interval '9 days')`,[org,pid,actor,key,rid,attempt,id+'.txt']);
    await owner.query(`INSERT INTO harniqo.workbench_artifacts(organization_id,project_id,principal_id,id,run_id,attempt_id,
      filename,media_type,size_bytes,sha256,object_key,published_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,'text/plain',11,repeat('b',64),$8,now()-interval '9 days')`,
      [org,pid,actor,id,rid,attempt,id+'.txt',key]);
  }
  await attach(artifact,output,run);
  await attach(randomUUID(),object(),active.id);
  const url=id=>path.replace('/retention','/runs/'+id+'/disposition');
  const send=(action,confirmation,key,expected=200,kind='run',id=run)=>request({action,confirmation,scope:kind},expected,key,url(id));
  const preview=(key,kind,id)=>send('preview',null,key,200,kind,id);
  const expire=async apply=>(await owner.query('SELECT harniqo.expire_files($1) AS n',[apply])).rows[0].n;
  assert.equal(await expire(true),0);
  await grant('grant',pid);
  const policy=async (revision,hold,days)=>{
    const key=randomUUID();
    const proposal={scope:'project',days:{inputs:days,history:null,traces:null,artifacts:days,reports:null,audit:null},
      hold,project_revision:revision,organization_revision:0,reason:'file retention',confirmation:null};
    const review=await request(proposal,200,key);
    await request({...proposal,confirmation:review.preview.confirmation},200,key);
  };
  await policy(0,false,30);
  assert.equal(await expire(true),0);
  await policy(1,false,7);
  const blocked=await preview(randomUUID());
  assert.ok(blocked.inputs_confirmation);
  assert.equal(blocked.artifacts_confirmation,undefined);
  const release=()=>owner.query("UPDATE harniqo.workbench_objects SET writer_until=now()-interval '1 hour' WHERE state='registered'");
  await release();
  assert.equal((await preview(randomUUID(),'run',active.id)).artifacts_confirmation,undefined);
  assert.equal(await expire(false),2);
  const key=randomUUID(),one=await preview(key);
  assert.ok(one.artifacts_confirmation);
  assert.notEqual(one.artifacts_confirmation,one.inputs_confirmation);
  await send('delete_inputs',one.artifacts_confirmation,key,409);
  await send('delete_artifacts',one.artifacts_confirmation,key,403,'run',randomUUID());
  await addRun(randomUUID());
  await send('delete_inputs',one.inputs_confirmation,key,409);
  assert.equal((await preview(randomUUID())).categories.inputs.linked,1);
  assert.equal((await preview(randomUUID())).inputs_confirmation,undefined);
  await policy(2,true,7);
  assert.equal(await expire(true),0);
  await send('delete_artifacts',one.artifacts_confirmation,key,409);
  await policy(3,false,7);
  const allKey=randomUUID(),all=await preview(allKey,'session');
  assert.equal(all.categories.inputs.total,1);
  assert.ok(all.inputs_confirmation);
  await grant('revoke',pid);
  await send('delete_inputs',all.inputs_confirmation,allKey,403,'session');
  await grant('grant',pid);
  const purge=()=>send('delete_inputs',all.inputs_confirmation,allKey,200,'session');
  const receipts=await Promise.all([purge(),purge()]);
  for(const r of receipts) {
    assert.deepEqual(r.committed,{action:'delete_inputs',changed:1});
    assert.deepEqual(r.file_removals,{pending:1,deleted:0});
    assert.equal(r.categories.inputs.total,0);
    assert.equal(r.categories.artifacts.total,1);
  }
  await assert.rejects(addRun(randomUUID()),{code:'HQ062'});
  await assert.rejects(createInputSnapshot(db,scope,snapKey,[upload]),/NOT_FOUND/);
  assert.equal((await readArtifact(db,scope,artifact)).id,artifact);
  const outKey=randomUUID(),out=await preview(outKey);
  const detached=await send('delete_artifacts',out.artifacts_confirmation,outKey);
  assert.deepEqual(detached.file_removals,{pending:2,deleted:0});
  await assert.rejects(readArtifact(db,scope,artifact),/NOT_FOUND/);
  await assert.rejects(control.query('SELECT harniqo.expire_files(true)'),{code:'42501'});
  const used=async()=>Number((await owner.query('SELECT storage_used FROM harniqo.workbench_project_budgets WHERE project_id=$1',[pid])).rows[0].storage_used);
  assert.equal(await used(),33);
  const removed=[];
  let fail=true;
  const store={remove:async key=>{removed.push(key);if(fail) throw Error('lost ACK');}};
  assert.equal((await sweepSite(ownerDb,store,true)).failedDeletes,2);
  assert.equal(await used(),33);
  assert.deepEqual((await preview(randomUUID())).file_removals,{pending:2,deleted:0});
  fail=false;
  assert.equal((await sweepSite(ownerDb,store,true)).deletedObjects,2);
  assert.equal(await used(),11);
  assert.deepEqual(removed.sort(),[input,output,input,output].sort());
  assert.deepEqual((await purge()).file_removals,{pending:0,deleted:2});
  const extra=object();
  await attach(randomUUID(),extra,past.id);
  await release();
  assert.equal(await expire(false),1);
  assert.equal(await expire(true),1);
  assert.equal(await expire(true),0);
  assert.equal((await sweepSite(ownerDb,store,true)).deletedObjects,1);
  assert.equal(removed.at(-1),extra);
  assert.equal(await used(),11);
  console.log('PG17: separate file consent, scope, grants, hold, active writers, shared input, snapshot tombstone, retry and scheduled expiry passed');
  console.log('Removed references block downloads immediately. Exact object retries and quota release only on ACK passed.');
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
