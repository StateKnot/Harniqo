"""Use migrated PG roles and Fastify with a synthetic byte store. Verify with an independent TAR reader."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'private'))
from bundle import IMAGES
from control import ROOT
from test_recovery_plan import exercise
from test_recovery_authority import execute, SEED
from test_retention import OLDER

TEST=r"""
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {Kysely,PostgresDialect} from 'kysely';
import Fastify from 'fastify';
import {registerWorkbench} from './workbench-routes.ts';
const dir=process.argv[1],read=file=>readFileSync(dir+'/'+file,'utf8').trim();
const {organizationId:org,projectId:pid,principalId:actor}=JSON.parse(read('profile.json'));
const {platform}=JSON.parse(read('workbench.json'));
const pool=role=>new Pool({connectionString:read(role+'.database-url')});
const owner=pool('migrator'),db=new Kysely({dialect:new PostgresDialect({pool:pool('control')})});
const app=Fastify({trustProxy:true});
const bytes=Buffer.from('report data');
const sha=createHash('sha256').update(bytes).digest('hex');
const object=()=>['harniqo',org,pid,actor,randomUUID()].join('/');
const input=object(),output=object();
const assets={get:async key=>{
  assert.ok([input,output].includes(key));
  return [bytes.subarray(0,2),bytes.subarray(2)];
}};
const path='/v1/organizations/'+org+'/projects/'+pid+'/runs/';
const send=(url,key,payload)=>app.inject({method:'POST',url,payload,
  headers:{'x-forwarded-proto':'https','idempotency-key':key}});
async function preview(run,scope) {
  const key=randomUUID();
  const view=await send(path+run+'/disposition',key,{scope,action:'preview',confirmation:null});
  assert.equal(view.statusCode,200,view.body);
  const payload={scope,confirmation:view.json().confirmation};
  return {key,payload,url:path+run+'/export',impact:view.json()};
}
try {
  await registerWorkbench(app,{db,platform,assets,authenticate:async()=>({organizationId:org,principalId:actor}),
    site:{organizationId:org,platformId:platform.platform_id,epoch:platform.platform_epoch}});
  const rows=(await owner.query('SELECT * FROM harniqo.runs')).rows;
  const run=rows.find(r=>r.state==='accepted'),past=rows.find(r=>r.state==='failed');
  const before=await preview(run.id,'run');
  await owner.query(`INSERT INTO harniqo.output_approvals(id,organization_id,project_id,principal_id,run_id,
    attempt_id,runtime_instance_id,instance_generation,platform_epoch,lease_generation,native_run_id,prompt_id,
    generation,parameters_sha256,summary,expires_at,state,actor,command_id)
    VALUES(gen_random_uuid(),$1,$2,$3,$4,gen_random_uuid(),gen_random_uuid(),1,gen_random_uuid(),1,'private-native-id',
    repeat('a',32),1,repeat('e',64),'private-summary',now(),'denied',$3,gen_random_uuid())`,[org,pid,actor,run.id]);
  const upload=randomUUID(),attempt=randomUUID();
  await owner.query(`INSERT INTO harniqo.workbench_uploads(organization_id,project_id,principal_id,id,
    request_key,request_hash,filename,media_type,size_bytes,sha256,state,expires_at)
    VALUES($1,$2,$3,$4,gen_random_uuid()::text,repeat('a',64),'input.txt','text/plain',11,$5,'prepared',now()+interval '1 hour')`,
    [org,pid,actor,upload,sha]);
  await owner.query(`INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,purpose,
    upload_id,run_id,attempt_id,filename,size_bytes,sha256,published_at)
    VALUES($1,$2,$3,$4,'input',$5,NULL,NULL,'input.txt',11,$6,now()),
    ($1,$2,$3,$7,'artifact',NULL,$8,$9,'result.txt',11,$6,now())`,[org,pid,actor,input,upload,sha,output,run.id,attempt]);
  await owner.query("UPDATE harniqo.workbench_uploads SET verified_at=now(),object_key=$1,state='ready' WHERE id=$2",[input,upload]);
  await owner.query("INSERT INTO harniqo.input_snapshot_files VALUES($1,$2,$3,$4,$5,0)",[org,pid,actor,run.input_snapshot_id,upload]);
  await owner.query(`INSERT INTO harniqo.workbench_artifacts(organization_id,project_id,principal_id,id,run_id,attempt_id,
    filename,media_type,size_bytes,sha256,object_key) VALUES($1,$2,$3,gen_random_uuid(),$4,$5,'result.txt','text/plain',11,$6,$7)`,
    [org,pid,actor,run.id,attempt,sha,output]);
  await owner.query('UPDATE harniqo.runs SET events_pruned_through=last_seq WHERE id=$1',[past.id]);
  assert.equal((await send(before.url,before.key,before.payload)).statusCode,409);
  for(const [row,scope] of [[run,'run'],[past,'session']]) {
    const {key,payload,url,impact}=await preview(row.id,scope);
    assert.equal((await send(url.replace(pid,randomUUID()),key,payload)).statusCode,403);
    assert.equal((await send(url,key,{...payload,object_key:input})).statusCode,400);
    assert.equal((await send(url,randomUUID(),payload)).statusCode,409);
    const result=await send(url,key,payload);
    assert.equal(result.statusCode,200,result.rawPayload.subarray(0,180).toString());
    assert.equal(result.headers['content-type'],'application/x-tar');
    assert.ok(!result.rawPayload.includes(input)&&!result.rawPayload.includes(output));
    assert.ok(!result.rawPayload.includes('private-native-id')&&!result.rawPayload.includes('private-summary'));
    if(process.env.HARNIQO_DESKTOP_EXPORT_CHECK==='1') {
      const {saveTaskArchive}=await import('../desktop/.test-build/src/main/task-export.js');
      const dest=dir+'/'+scope+'.tar';
      const saved=await saveTaskArchive(dest,impact,async()=>new Response(result.rawPayload,{headers:result.headers}),
        new AbortController().signal,async()=>{
          const latest=await send(path+row.id+'/disposition',key,{action:'preview',scope,confirmation:null});
          assert.deepEqual(latest.json(),impact);
        });
      assert.equal(saved.sha256,createHash('sha256').update(result.rawPayload).digest('hex'));
      console.log('Desktop verifier accepted PG archive for '+scope);
    } else writeFileSync(dir+'/'+scope+'.tar',result.rawPayload);
  }
  const last=await preview(run.id,'run');
  const revoke=()=>owner.query('UPDATE harniqo.project_memberships SET can_submit=false,can_approve=false,can_read=false');
  if(process.env.HARNIQO_DESKTOP_EXPORT_CHECK==='1') {
    const {DesktopWorkbench}=await import('../desktop/.test-build/src/main/workbench.js');
    const {platformBuild}=await import('../desktop/.test-build/tests/platform-fixture.js');
    const requests=[];
    const client=new DesktopWorkbench('https://test.invalid','fixture',Date.now()+60_000,async(input,init)=>{
      const url=new URL(String(input));
      if(url.pathname==='/v1/handshakes') return Response.json({...platformBuild,platform_id:platform.platform_id,
        platform_epoch:platform.platform_epoch,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
      requests.push(url.pathname);
      const result=await app.inject({url:url.pathname+url.search,method:init?.method??'GET',
        headers:{...Object.fromEntries(new Headers(init?.headers)),'x-forwarded-proto':'https'},payload:init?.body});
      return new Response(result.rawPayload,{status:result.statusCode,headers:result.headers});
    },{sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
    try {
      const page=await client.listTasks('all','');
      assert.ok(page.ok && page.items.some(item=>item.id===run.id),page.error??'missing run');
      const key=randomUUID();
      const preview=await client.taskDisposition(run.id,key,{action:'preview',scope:'session',confirmation:null});
      assert.ok(preview.ok,preview.error);
      requests.length=0;
      const revoked=await client.exportTaskData(run.id,key,async()=>{await revoke();return undefined;});
      assert.deepEqual(revoked,{ok:false,error:'access_denied'});
      let opened=false;
      assert.deepEqual(await client.exportTaskData(run.id,key,async()=>{opened=true;}),{ok:false,error:'disposition_changed'});
      assert.equal(opened,false);
      assert.deepEqual(requests,[path+run.id+'/disposition']);
      console.log('Desktop session export: revoked during cancellation, preview discarded, zero archive requests');
    } finally {client.close();}
  } else await revoke();
  assert.equal((await send(last.url,last.key,last.payload)).statusCode,403);
} finally {
  await app.close();
  await Promise.all([db.destroy(),owner.end()]);
}
"""

def verify(file,scope):
    with tarfile.open(file,'r:') as archive:
        assert all(item.isfile() and item.mode==0o600 for item in archive)
        names=archive.getnames()
        assert len(set(names))==len(names) and names[-1]=='receipt.json'
        receipt=json.load(archive.extractfile('receipt.json'))
        manifest=json.load(archive.extractfile('manifest.json'))
        assert receipt['confirmation']==manifest['confirmation'] and receipt['scope']==scope
        assert receipt['entries']==len(names)-1 and receipt['pruned_runs']==int(scope=='session')
        assert receipt['sha256']==hashlib.sha256(file.read_bytes()[:archive.getmember('receipt.json').offset]).hexdigest()
        record=json.load(archive.extractfile('runs/'+manifest['run_id']+'/record.json'))
        assert record['snapshot']['prompt']==('synthetic' if scope=='run' else 'past')
        assert len(record['files'])==(2 if scope=='run' else 1)
        assert [(e['kind'],e['action']) for e in record['audit']]==([('approval','denied')] if scope=='run' else [])
        for item in record['files']:
            assert archive.extractfile(item['path']).read()==b'report data'
        assert any('/events-' in name for name in names)==(scope=='run')

if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp).resolve()
        def suite(server):
            execute(server,SEED+OLDER)
            subprocess.run(['node','--input-type=module','-e',TEST,root/'config'],cwd=ROOT/'apps/control-plane',
                           check=True,timeout=60)
            for scope in ['run','session']:
                verify(root/'config'/(scope+'.tar'),scope)
        exercise(root,IMAGES['postgres'],capture=True,coordinated=suite)
    print('PG17 + Fastify export: input, output, history, retained/pruned events, scope, stale and revoked access, TAR digest passed')
