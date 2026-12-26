"""Operator job against migrated PostgreSQL, real roles and a fault-injectable object store."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'private'))
from bundle import IMAGES
from control import ROOT, write
import services
import json
from test_recovery_plan import exercise
from test_recovery_authority import execute, SEED, STARTED

TEST=r"""
import {readFileSync,writeFileSync,mkdirSync,statSync} from 'node:fs';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {publish} from './main-operations.ts';
import {createHash,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {Kysely,PostgresDialect} from 'kysely';
import {guardConnection} from './release-schema.ts';
import {operate} from './workbench-assets/operations.ts';
import {ObjectStoreError} from './workbench-assets/object-store.ts';
import {prepareUpload,transferUpload,completeUpload,createInputSnapshot} from './workbench-assets/store.ts';
const dir=process.argv[1], read=file=>readFileSync(dir+'/'+file,'utf8').trim();
const who=JSON.parse(read('profile.json'));
const pool=role=>new Pool({connectionString:read(role+'.database-url'),onConnect:guardConnection});
const owner=pool('migrator'), control=pool('control');
const connect=pool=>new Kysely({dialect:new PostgresDialect({pool})});
const db=connect(owner), app=connect(control);
const content=Buffer.from('file-data');
const metadata={filename:'private.txt',media_type:'text/plain',size_bytes:content.length,
  sha256:createHash('sha256').update(content).digest('hex')};
const files=new Map(), removed=[];
let offline=false, lost=true;
const store={
  async put(key,body){files.set(key,Buffer.concat(await Array.fromAsync(body)))},
  async get(key){
    if (offline) throw new ObjectStoreError('unavailable');
    if (!files.has(key)) throw new ObjectStoreError('not_found');
    return [files.get(key)];
  },
  async remove(key){
    removed.push(key);files.delete(key);
    if (lost){lost=false;throw Error('lost receipt');}
  }
};
async function upload(){
  const {upload_id:id}=await prepareUpload(app,who,randomUUID(),metadata);
  const signal=AbortSignal.timeout(5000);
  await transferUpload(app,store,who,id,(async function*(){yield content})(),content.length,signal);
  await completeUpload(app,store,who,id,metadata,signal);
  return {id,key:Array.from(files.keys()).at(-1)};
}
try {
  await assert.rejects(operate(app,store,true),/asset_lifecycle_owner_required/);
  await assert.rejects(control.query('SELECT * FROM harniqo.object_inspections'),{code:'42501'});
  const held=await owner.connect();
  try {
    await held.query("SELECT pg_advisory_lock(hashtextextended('harniqo-site-maintenance',0))");
    await assert.rejects(operate(db,store,true),/maintenance_busy/);
  } finally { held.release(true); }
  const keep=await upload(), stale=await upload(), writing=await upload();
  await createInputSnapshot(app,who,randomUUID(),[keep.id]);
  await owner.query("UPDATE harniqo.workbench_uploads SET expires_at=now()-interval '1 minute'");
  await owner.query("UPDATE harniqo.workbench_objects SET writer_until=now()-interval '1 minute' WHERE upload_id<>$1",[writing.id]);
  files.set(keep.key,Buffer.from('same-size'));
  files.delete(writing.key);
  const preview=await operate(db,store,false,true,true);
  assert.equal(preview.reports_enabled,0);
  assert.equal(preview.history_enabled,0);
  assert.equal(preview.audit_enabled,0);
  assert.equal(preview.file_retention_enabled,0);
  assert.equal(preview.trace_enabled,0);
  assert.equal(preview.trace_deleted,0);
  assert.equal(preview.checked,3);
  assert.equal(preview.missing,1);
  assert.equal(preview.corrupt,1);
  assert.equal(preview.candidates,1);
  assert.equal(preview.expired,0);
  assert.equal(preview.reserved,1);
  assert.equal(preview.writers,1);
  assert.equal(preview.unmatched_writers,0);
  assert.deepEqual(removed,[]);
  const age=()=>owner.query("UPDATE harniqo.object_inspections SET checked_at=now()-interval '6 minutes'");
  await age();offline=true;
  const failed=await operate(db,store,true);
  assert.equal(failed.file_retention_enabled,0);
  assert.equal(failed.trace_enabled,0);
  assert.equal(failed.checked,2);
  assert.equal(failed.unavailable,2);
  assert.equal(failed.corrupt,1);
  assert.equal(failed.missing,1);
  assert.equal(failed.expired,1);
  assert.equal(failed.failed_deletes,1);
  assert.equal(failed.deletion_pending,1);
  assert.deepEqual(removed,[stale.key]);
  const output=dir+'/ops';
  mkdirSync(output,{mode:0o750});
  const alerts=await publish(output,{...failed,secret:'private.txt'});
  assert.ok(['corrupt','missing','failed_deletes','unavailable'].every(key=>alerts.includes(key)));
  for (const file of ['index.html','harniqo.prom']){
    const text=read('ops/'+file);
    for (const field of [keep.key,stale.id,who.organizationId,'private.txt','lost receipt','file-data']) assert.ok(!text.includes(field));
    assert.equal(statSync(output+'/'+file).mode & 0o027,0);
  }
  await age();offline=false;files.set(keep.key,content);files.set(writing.key,content);
  const recovered=await operate(db,store,true);
  assert.equal(recovered.corrupt+recovered.missing+recovered.unavailable,0);
  assert.equal(recovered.deleted,1);
  assert.equal(recovered.deletion_pending,0);
  const repeat=await operate(db,store,true,true,true,{history:true,audit:true,reports:true});
  assert.equal(repeat.reports_enabled,1);
  assert.equal(repeat.reports_deleted,0);
  assert.equal(repeat.history_enabled,1);
  assert.equal(repeat.audit_enabled,1);
  assert.equal(repeat.history_deleted,0);
  assert.equal(repeat.audit_deleted,0);
  assert.equal(repeat.file_retention_enabled,1);
  assert.equal(repeat.file_detached,0);
  assert.equal(repeat.trace_enabled,1);
  assert.equal(repeat.trace_deleted,0);
  assert.equal(repeat.checked+repeat.deleted,0);
  assert.equal(repeat.writers,1);
  assert.equal(repeat.reserved,1);
  assert.deepEqual(removed,[stale.key,stale.key]);
  await owner.query("UPDATE harniqo.object_inspections SET checked_at=now()-interval '26 hours'");
  const gets=[];
  const server=createServer((req,res)=>{
    gets.push([req.method,req.url.split('?')[0],!!req.headers.authorization]);
    res.writeHead(200,{'Content-Length':content.length});res.end(content);
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(10097,'127.0.0.1',resolve));
  try {
    const assets=dir+'/ops.json';
    writeFileSync(assets,JSON.stringify({endpoint:'http://127.0.0.1:10097',bucket:'test-assets',
      region:'us-east-1',accessKeyId:'test-access',secretAccessKey:'test-secret'}),{mode:0o600});
    const run=(folder,mode)=>promisify(execFile)(process.execPath,['main-operations.ts',dir+'/migrator.database-url',
      assets,folder,mode],{timeout:30000});
    await assert.rejects(run(output,'typo'));
    await assert.rejects(run(output+'/missing','apply'));
    assert.equal(gets.length,0);
    await run(output,'inspect');
    assert.deepEqual(gets.sort(),[keep,writing].map(x=>['GET','/test-assets/'+x.key,true]).sort());
    assert.match(read('ops/index.html'),/仅巡检/);
    assert.match(read('ops/harniqo.prom'),/^harniqo_ops_checked 2$/m);
    assert.match(read('ops/harniqo.prom'),/^harniqo_ops_corrupt 0$/m);
    assert.match(read('ops/harniqo.prom'),/^harniqo_ops_last_success_seconds [0-9]+$/m);
    await run(output,'apply');
    assert.match(read('ops/index.html'),/自动回收/);
    assert.equal(gets.length,2);
    console.log('CLI: private dashboard, alerts, redaction, signed HTTP GET and fail-closed options OK');
  } finally { server.close(); }
  // The direct Worker has no Runner assignment. An expired binding must still be visible.
  await owner.query("UPDATE harniqo.hermes_execution_bindings SET ready_until=clock_timestamp()-interval '1 second'");
  const offlineWorker=await operate(db,store,true);
  assert.equal(offlineWorker.direct_binding_unavailable,1,'missing direct Worker readiness alert');
  assert.equal(offlineWorker.lost_assignments,0);
  assert.equal(offlineWorker.writers,1);
  assert.equal(offlineWorker.reserved,1);
  assert.ok((await publish(output,offlineWorker)).includes('direct_binding_unavailable'));
  assert.match(read('ops/harniqo.prom'),/^harniqo_ops_direct_binding_unavailable 1$/m);
  assert.deepEqual((await owner.query('SELECT state FROM harniqo.run_spend_holds')).rows,[{state:'reserved'}]);
  await owner.query("UPDATE harniqo.hermes_execution_bindings SET ready_until=clock_timestamp()+interval '1 minute'");
  assert.equal((await operate(db,store,false)).direct_binding_unavailable,0);
  await owner.query('UPDATE harniqo.hermes_execution_bindings SET ready_until=NULL');
  // Simulate loss after launch authority, without supplying any host stop proof.
  await owner.query(`
    INSERT INTO harniqo.runner_registrations(organization_id,project_id,execution_target_id,pool_id,platform_epoch,max_capacity,token_hash)
      SELECT organization_id,project_id,execution_target_id,gen_random_uuid(),platform_epoch,1,repeat('c',64) FROM harniqo.hermes_attempts;
    INSERT INTO harniqo.runner_routes(organization_id,project_id,session_id,execution_target_id,pool_id,platform_epoch,runtime_instance_id)
      SELECT r.organization_id,r.project_id,r.session_id,r.execution_target_id,g.pool_id,h.platform_epoch,h.runtime_instance_id
      FROM harniqo.runs r CROSS JOIN harniqo.runner_registrations g CROSS JOIN harniqo.hermes_attempts h;
    UPDATE harniqo.runs SET runner_route_id=(SELECT route_id FROM harniqo.runner_routes);
    INSERT INTO harniqo.runner_vm_slots(route_id,runner_id,resource_id,workspace_id,template_id,configuration_sha256,issuer_id,recovery_generation)
      SELECT r.runner_route_id,g.runner_id,gen_random_uuid(),r.workspace_id,'fixture',repeat('a',64),repeat('b',64),1
      FROM harniqo.runs r CROSS JOIN harniqo.runner_registrations g;
    INSERT INTO harniqo.runner_assignments(runner_id,route_id,request_id,offered_proofs,run_id,attempt_id,expires_at)
      SELECT s.runner_id,s.route_id,gen_random_uuid(),'[]',r.id,r.active_attempt_id,clock_timestamp()+interval '2 seconds'
      FROM harniqo.runner_vm_slots s CROSS JOIN harniqo.runs r;
    INSERT INTO harniqo.workspace_model_gateways(resource_id,gateway_login)
      SELECT resource_id,'harniqo_model_gateway' FROM harniqo.runner_vm_slots;
    INSERT INTO harniqo.run_model_budgets(run_id,resource_id,max_requests,max_request_tokens,max_output_tokens,authorized_requests,reserved_output_tokens)
      SELECT r.id,s.resource_id,10,10,100,1,10 FROM harniqo.runner_vm_slots s CROSS JOIN harniqo.runs r;
    INSERT INTO harniqo.workspace_model_requests(request_id,run_id,attempt_id,output_tokens,authorized_at)
      SELECT gen_random_uuid(),run_id,attempt_id,10,now()-interval '10 minutes' FROM harniqo.hermes_attempts;
    SELECT pg_sleep(2.1);`);
  const reconcile=async()=> (await owner.query('SELECT harniqo.reconcile_runner_assignments(platform_epoch) AS n FROM harniqo.runner_registrations')).rows[0].n;
  assert.equal(await reconcile(),1);
  assert.equal(await reconcile(),0);
  const loss=await operate(db,store,true);
  for (const k of ['lost_assignments','reconciling','vm_open','vm_stop_pending','writers','model_pending','reserved'])
    assert.equal(loss[k],1,k);
  assert.equal(loss.retries,0);
  assert.equal(loss.direct_binding_unavailable,0,'Runner must not be counted as a direct Worker');
  const ledger=await owner.query('SELECT state,reserved_output_tokens FROM harniqo.run_spend_holds JOIN harniqo.run_model_budgets USING(run_id)');
  assert.deepEqual(ledger.rows,[{state:'reserved',reserved_output_tokens:10}]);
  console.log('Expired synthetic VM assignment: no stop proof, writer and funds retained, model response outstanding, no second attempt');
  console.log('PG17: owner gate, exclusion, preview, snapshot and writer protection, late ACK, corruption, unavailable, recovery and live reservation OK');
} finally { await Promise.all([db.destroy(),app.destroy()]); }
"""

if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp).resolve()
        services.prepare(root,{'objects':{'port':10097,'bucket':'test-assets'}},write)
        def credentials(name):
            return json.loads((root/(name+'.json')).read_bytes())['accessKeyId']
        assert credentials('maintenance') != credentials('assets')
        def suite(server):
            execute(server,SEED+STARTED)
            subprocess.run(['node','--input-type=module','-e',TEST,root/'config'],cwd=ROOT/'apps/control-plane',
                           check=True,timeout=75)
        exercise(root,IMAGES['postgres'],capture=True,coordinated=suite)
