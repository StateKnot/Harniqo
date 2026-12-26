// Called with the real HTTPS server and its temporary PostgreSQL fixture.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {access,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DesktopWorkbench} from '../src/main/workbench';

export async function checkDiagnosticRetention(origin:string,bearer:string,dir:string,runId:string,
  excluded:string[],change:'prune'|'revoke',atPicker:()=>Promise<void>) {
  const calls:string[]=[];
  const taskValidators:(string|null)[]=[];
  const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,async(url,init)=>{
    const target=new URL(String(url));
    assert.equal(target.origin,origin);
    if(target.pathname==='/v1/workbench/tasks') taskValidators.push(new Headers(init?.headers).get('if-none-match'));
    if(init?.method && init.method!=='GET') calls.push(init.method+' '+new URL(String(url)).pathname);
    return fetch(url,init);
  },{sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
  try {
    const tasks=await client.listTasks('all','');
    assert.ok(tasks.ok&&tasks.items.some(t=>t.id===runId));
    const preview=async()=>{
      const result=await client.runDiagnostic({action:'preview',runId},async()=>assert.fail('unexpected dialog'));
      assert.ok(result.ok&&'preview' in result,result.ok?'preview':result.error);
      const doc=result.preview;
      assert.equal(createHash('sha256').update(doc.json).digest('hex'),doc.sha256);
      for(const value of [origin,bearer,runId,doc.ticket,...excluded]) assert.ok(!doc.json.includes(value),'private field in diagnostic');
      const data=JSON.parse(doc.json);
      assert.equal(data.execution.state,'succeeded');
      assert.equal(data.telemetry.diagnosticsDelivery,'local_file_only');
      return {doc,activity:data.activity,save:{action:'save',runId,ticket:doc.ticket}};
    };
    if(change==='revoke') {
      assert.ok((await client.listTasks('all','')).ok);
      assert.ok(taskValidators[1],'the page was cached before revocation');
    }
    const before=await preview();
    assert.equal(before.activity.pruned,change==='revoke');
    const rejected=join(dir,change+'-stale.json');
    let picks=0;
    const result=await client.runDiagnostic(before.save,async()=>{
      picks++;
      await atPicker();
      return rejected;
    });
    assert.equal(picks,1);
    assert.deepEqual(result,{ok:false,error:change==='prune'?'diagnostic_expired':'access_denied'});
    await assert.rejects(access(rejected),{code:'ENOENT'});
    if(change==='prune') {
      const after=await preview();
      assert.equal(after.activity.pruned,true);
      assert.equal(after.activity.slowest_recent_ms,null);
      assert.ok(before.activity.slowest_recent_ms!==null);
      const file=join(dir,'reviewed-diagnostic.json');
      assert.deepEqual(await client.runDiagnostic(after.save,async()=>file),{ok:true,saved:true});
      assert.equal(await readFile(file,'utf8'),after.doc.json);
    } else {
      const refresh=await client.listTasks('all','');
      assert.ok(refresh.ok&&refresh.items.length===0);
      assert.equal(taskValidators[2],null,'the revoked page was discarded before refresh');
    }
    assert.deepEqual(calls,['POST /v1/handshakes']);
    console.log(JSON.stringify({scope:'M7-07 diagnostic picker',change,staleFile:false,
      ...(change==='prune'&&{freshBytesMatched:true}),diagnosticUploads:0}));
  } finally {client.close();}
}
