import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {taskTarHeader,type DispositionImpact} from '@harniqo/client/runtime';
import {DesktopWorkbench} from '../src/main/workbench';
import {platformBuild} from './platform-fixture';

const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const org=randomUUID(),project=randomUUID(),session=randomUUID(),run=randomUUID(),key=randomUUID(),revision=randomUUID();
const empty={total:0,linked:0,within_retention:0,retain_until:null};
const impact:DispositionImpact={organization_id:org,project_id:project,session_id:session,run_id:run,scope:'session',
  runs:1,archived:0,branches:0,managed_instances:0,pending_writers:0,unsettled_runs:0,active_runs:0,uncertain_runs:0,
  confirmation:'a'.repeat(64),committed:null,effective:{hold:false,days:{inputs:null,history:null,artifacts:null,
    traces:null,reports:null,audit:null}},categories:{history:{...empty,total:1},inputs:empty,traces:empty,
    artifacts:empty,reports:empty,audit:empty}};
function entry(name:string,value:unknown) {
  const bytes=Buffer.from(JSON.stringify(value)+'\n');
  return Buffer.concat([taskTarHeader(name,bytes.length),bytes,Buffer.alloc((512-bytes.length%512)%512)]);
}
function archive(token=impact.confirmation) {
  const prefix=Buffer.concat([entry('manifest.json',{run_ids:[run]}),entry('runs/'+run+'/record.json',{text:'x'.repeat(1421)})]);
  return Buffer.concat([prefix,entry('receipt.json',{format:'harniqo.tasks.v1',run_id:run,session_id:session,scope:'session',
    confirmation:token,runs:1,pruned_runs:1,entries:2,sha256:digest(prefix)}),Buffer.alloc(1024)]);
}

test('task archives validate every block before replacing the exact chosen file',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'harniqo-task-export-'));
  const destination=join(folder,'tasks.tar');
  await writeFile(destination,'original');
  const good=archive();
  let data=good,denied=false,downloads=0,changed=false;
  const base='/v1/organizations/'+org+'/projects/'+project+'/runs/'+run;
  const client=new DesktopWorkbench('https://test.invalid','fixture',Date.now()+60_000,async(input,init)=>{
    const path=new URL(String(input)).pathname;
    if(path==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    if(path==='/v1/workbench/tasks') return Response.json({items:[{id:run,state:'failed',revision:3,
      accepted_at:'2026-12-19T22:11:11.100Z',prompt_preview:'private',unread:false,
      target:{id:revision,name:'sample',harness:'hermes',can_submit:false,organization_id:org,project_id:project,
        session_id:session,configuration_revision_id:revision,deployment_revision_id:revision,input_snapshot_id:revision,
        budget_policy_id:revision}}],unread_count:0,alerts:[]});
    assert.equal(new Headers(init?.headers).get('idempotency-key'),key);
    if(path===base+'/disposition') return denied?new Response(null,{status:403}):
      Response.json(changed?{...impact,confirmation:'b'.repeat(64)}:impact);
    assert.equal(path,base+'/export');
    assert.equal(init?.method,'POST');
    assert.deepEqual(JSON.parse(String(init?.body)),{scope:'session',confirmation:impact.confirmation});
    downloads++;
    return new Response(new ReadableStream({start(controller){
      for(let i=0;i<data.length;i+=337) controller.enqueue(data.subarray(i,i+337));
      controller.close();
    }}),{headers:{'content-type':'application/x-tar'}});
  },{sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
  t.after(async()=>{client.close();await rm(folder,{recursive:true,force:true});});
  const save=()=>client.exportTaskData(run,key,async name=>{
    assert.equal(name,'harniqo-session-'+session+'.tar');
    return destination;
  });
  assert.ok((await client.listTasks('all','')).ok);
  assert.equal((await save()).ok,false);
  const preview=async()=>assert.ok((await client.taskDisposition(run,key,{scope:'session',action:'preview',confirmation:null})).ok);
  await preview();
  assert.deepEqual(await client.exportTaskData(run,key,async()=>undefined),{ok:true,saved:false});
  changed=true;
  assert.deepEqual(await client.exportTaskData(run,key,async()=>undefined),{ok:false,error:'disposition_changed'});
  changed=false;
  assert.deepEqual(await save(),{ok:false,error:'disposition_changed'});
  await preview();
  assert.deepEqual(await client.exportTaskData(run,key,async()=>{denied=true;return undefined;}),
    {ok:false,error:'access_denied'});
  denied=false;
  assert.deepEqual(await client.markTaskRead(run,3),{ok:false,error:'task_changed'});
  assert.deepEqual(await save(),{ok:false,error:'disposition_changed'});
  assert.equal(downloads,0);
  assert.ok((await client.listTasks('all','')).ok);
  await preview();
  const corrupt=Buffer.from(good);
  corrupt[1801]=0;
  const pathTraversal=Buffer.from(good);
  pathTraversal.write('../x',0);
  for(data of [corrupt,pathTraversal,good.subarray(0,-1),Buffer.concat([good,Buffer.alloc(512)]),archive('b'.repeat(64))]) {
    assert.deepEqual(await save(),{ok:false,error:'download_integrity_failed'});
    assert.equal(await readFile(destination,'utf8'),'original');
    assert.deepEqual(await readdir(folder),['tasks.tar']);
  }
  data=good;
  denied=true;
  assert.deepEqual(await save(),{ok:false,error:'access_denied'});
  assert.equal(await readFile(destination,'utf8'),'original');
  denied=false;
  assert.deepEqual(await client.markTaskRead(run,3),{ok:false,error:'task_changed'});
  assert.deepEqual(await save(),{ok:false,error:'disposition_changed'});
  assert.ok((await client.listTasks('all','')).ok);
  await preview();
  assert.deepEqual(await save(),{ok:true,saved:true,prunedRuns:1,sha256:digest(good)});
  assert.deepEqual(await readFile(destination),good);
  assert.deepEqual(await readdir(folder),['tasks.tar']);
});
