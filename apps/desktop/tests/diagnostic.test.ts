import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {DesktopWorkbench} from '../src/main/workbench';
import {platformBuild} from './platform-fixture';

function fixture() {
  const [org,project,deployment,revision,session,runId]=Array.from({length:6},()=>randomUUID()) as [string,string,string,string,string,string];
  const scope={organization_id:org,project_id:project};
  const service='https://internal.example.invalid';
  const secret='never-share-secret';
  const accepted='2026-12-19T22:11:11.100Z';
  const status={denied:false,rev:3,wrongProject:false,category:'model_rate_limit',prunedThrough:1,removed:false};
  const path='/v1/organizations/'+org+'/projects/'+project+'/runs/'+runId;
  const requests:string[]=[];
  const client=new DesktopWorkbench(service,secret,Date.now()+600_000,async(input,init)=>{
    const url=new URL(String(input));
    assert.equal(url.origin,service);
    requests.push((init?.method??'GET')+' '+url.pathname);
    if(url.pathname==='/v1/handshakes') return Response.json({platform_id:org,platform_epoch:revision,
      ...platformBuild,selected_contract_version:'0.1.0',supported_contract_versions:['0.1.0']});
    assert.equal(init?.body,undefined);
    if(url.pathname==='/v1/workbench/tasks') return Response.json({items:[{id:runId,revision:3,state:'failed',accepted_at:accepted,
      prompt_preview:secret,unread:true,target:{id:deployment,name:secret,harness:'hermes',can_submit:false,
        ...scope,session_id:session,configuration_revision_id:revision,deployment_revision_id:revision,
        input_snapshot_id:revision,budget_policy_id:revision}}],unread_count:1,alerts:[]});
    assert.equal(url.pathname,path);
    if(status.denied) return new Response(null,{status:403});
    return Response.json({run:{id:runId,revision:status.rev,state:'failed',session_id:session,
      scope:status.wrongProject?{...scope,project_id:randomUUID()}:scope,deployment_revision_id:revision},
      last_seq:8,events_pruned_through:status.prunedThrough,...(status.removed&&{history_removed:true}),
      prompt:secret,output:{text:secret},extension:{endpoint:service,key:secret},
      recovery:{category:status.category,can_rerun:true,last_event_at:accepted,reason:secret},
      activity:{state:'truncated',has_earlier:false,pruned:true,
        tools:[{tool_call_id:secret,elapsed_ms:531,outcome:'failed',args:secret}]}});
  },{sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
  const preview=async()=>{
    const result=await client.runDiagnostic({action:'preview',runId},async()=>assert.fail('unexpected picker'));
    assert.ok(result.ok && 'preview' in result,JSON.stringify(result));
    return result.preview;
  };
  return {client,preview,requests,status,runId,secrets:[service,secret,org,project,deployment,revision,session,runId]};
}

test('diagnostic exports only the exact preview after user confirmation and current authorization',async t=>{
  const {client,preview,requests,runId,secrets}=fixture();
  const folder=mkdtempSync(join(tmpdir(),'harniqo-diagnostic-'));
  t.after(()=>{client.close();rmSync(folder,{recursive:true,force:true});});
  const output=join(folder,'result.json');
  let dialogs=0;
  const choose=async(name:string)=>{
    dialogs++;assert.match(name,/^harniqo-diagnostic-[0-9a-f]{12}\.json$/);
    return output;
  };
  assert.equal((await client.runDiagnostic({action:'preview',runId},choose)).ok,false);
  assert.equal(requests.length,0);
  assert.ok((await client.listTasks('all','')).ok);
  const doc=await preview();
  for(const marker of [...secrets,doc.ticket]) assert.ok(!doc.json.includes(marker));
  const data=JSON.parse(doc.json);
  assert.equal(data.format,'harniqo.diagnostic.v1');
  assert.equal(data.execution.failure,'model_rate_limit');
  assert.equal(data.execution.harness,'hermes');
  assert.equal(data.activity.recent_tools.failed,1);
  assert.equal(data.activity.slowest_recent_ms,531);
  assert.equal(data.activity.pruned,true);
  assert.deepEqual(data.telemetry,{automaticUsageReports:false,automaticCrashUploads:false,diagnosticsDelivery:'local_file_only'});
  assert.equal(doc.sha256,createHash('sha256').update(doc.json).digest('hex'));
  const save={action:'save',runId,ticket:doc.ticket};
  for(const invalid of [{...save,runId:randomUUID()},{...save,ticket:randomUUID()},{...save,path:output},{...save,json:'bad'}])
    assert.equal((await client.runDiagnostic(invalid,choose)).ok,false);
  assert.equal(dialogs,0);
  assert.deepEqual(await client.runDiagnostic(save,async()=>undefined),{ok:true,saved:false});
  assert.deepEqual(readdirSync(folder),[]);
  assert.deepEqual(await client.runDiagnostic(save,choose),{ok:true,saved:true});
  assert.equal(readFileSync(output,'utf8'),doc.json);
  if(process.platform!=='win32') assert.equal(statSync(output).mode&0o077,0);
  assert.equal((await client.runDiagnostic(save,choose)).ok,false);
  assert.equal(dialogs,1);
  assert.deepEqual(requests.filter(r=>!r.startsWith('GET ')),['POST /v1/handshakes']);
});

test('discard, replacement, bad scope, expiry, revocation, revision change and logout invalidate diagnostic saves',async t=>{
  const {client,preview,runId,status,secrets}=fixture();
  const folder=mkdtempSync(join(tmpdir(),'harniqo-denied-'));
  t.after(()=>{client.close();rmSync(folder,{recursive:true,force:true});});
  const output=join(folder,'denied.json');
  const forbidden=async()=>assert.fail('no picker allowed');
  assert.ok((await client.listTasks('all','')).ok);
  const first={action:'save',runId,ticket:(await preview()).ticket};
  const second={action:'save',runId,ticket:(await preview()).ticket};
  assert.equal((await client.runDiagnostic(first,forbidden)).ok,false);
  await client.runDiagnostic({...second,action:'discard'},forbidden);
  assert.equal((await client.runDiagnostic(second,forbidden)).ok,false);
  status.category=secrets[1]!;
  assert.equal((await client.runDiagnostic({action:'preview',runId},forbidden)).ok,false);
  status.category='model';status.wrongProject=true;
  assert.equal((await client.runDiagnostic({action:'preview',runId},forbidden)).ok,false);
  status.wrongProject=false;
  const old={action:'save',runId,ticket:(await preview()).ticket};
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+301_000);
  assert.deepEqual(await client.runDiagnostic(old,forbidden),{ok:false,error:'diagnostic_expired'});
  t.mock.restoreAll();
  for(const error of ['access_denied','diagnostic_expired','sign_in_required']){
    const request={action:'save',runId,ticket:(await preview()).ticket};
    const result=await client.runDiagnostic(request,async()=>{
      if(error==='access_denied')status.denied=true;
      else if(error==='diagnostic_expired')status.rev++;
      else client.close();
      return output;
    });
    assert.deepEqual(result,{ok:false,error});
    status.denied=false;
    assert.equal((await client.runDiagnostic(request,forbidden)).ok,false);
    assert.deepEqual(readdirSync(folder),[]);
  }
});

test('cancelling a picker cannot retain a preview after access is revoked',async t=>{
  const {client,preview,runId,status}=fixture();
  t.after(()=>client.close());
  assert.ok((await client.listTasks('all','')).ok);
  const save={action:'save',runId,ticket:(await preview()).ticket};
  const result=await client.runDiagnostic(save,async()=>{
    status.denied=true;
    return undefined;
  });
  assert.deepEqual(result,{ok:false,error:'access_denied'});
  status.denied=false;
  assert.deepEqual(await client.runDiagnostic(save,async()=>assert.fail('revoked ticket reused')),
    {ok:false,error:'diagnostic_expired'});
});

for(const when of ['before picker','during picker'] as const) {
  for(const cleanup of ['trace','history'] as const) {
    test('diagnostic preview expires on same-revision '+cleanup+' cleanup '+when,async t=>{
      const {client,preview,runId,status}=fixture();
      const folder=mkdtempSync(join(tmpdir(),'harniqo-retained-'));
      t.after(()=>{client.close();rmSync(folder,{recursive:true,force:true});});
      assert.ok((await client.listTasks('all','')).ok);
      if(cleanup==='history') status.prunedThrough=8;
      const save={action:'save',runId,ticket:(await preview()).ticket};
      const remove=()=>{
        if(cleanup==='history') status.removed=true;
        else status.prunedThrough=8;
      };
      let picks=0;
      if(when==='before picker') remove();
      const result=await client.runDiagnostic(save,async()=>{
        picks++;
        remove();
        return join(folder,'stale.json');
      });
      assert.deepEqual(result,{ok:false,error:'diagnostic_expired'});
      assert.equal(picks,when==='before picker'?0:1);
      assert.deepEqual(readdirSync(folder),[]);
      assert.deepEqual(await client.runDiagnostic(save,async()=>assert.fail('expired ticket reused')),
        {ok:false,error:'diagnostic_expired'});
      if(cleanup==='history') {
        const fresh=JSON.parse((await preview()).json);
        assert.equal(fresh.activity,null);
        assert.equal(fresh.execution.failure,null);
        assert.equal(fresh.execution.state,'failed');
      }
    });
  }
}
