import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:https';
import {once} from 'node:events';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,realpath,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openState} from './state.mjs';
import {advanceGrading} from './grading.mjs';

const sha=x=>createHash('sha256').update(x).digest('hex');
const builtin='548e1286f8b0f6655289577804c78301739befc6c105ed51ec3bb0f5b43bee44';
const id=randomUUID;
const guest=fileURLToPath(new URL('../evaluation',import.meta.url));

async function fixture(t,{file=false,badKey=false,truncate=false,rows=0,code=false,browser=false,judge=false}={}) {
  const filename=judge?'judge_verifier.py':browser?'browser_verifier.py':code?'code_verifier.py':rows?'document_verifier.py':'verifier.py';
  const program=judge||browser||code||rows?sha(await readFile(join(guest,filename))):builtin;
  const dir=await realpath(await mkdtemp(join(tmpdir(),'harniqo-grading-')));
  let state=await openState(dir,'verification');
  const children=[];
  t.after(async()=>{
    for (const child of children) if (child.exitCode===null) child.kill();
    state.close();await rm(dir,{recursive:true,force:true});
  });
  const config={organizationId:id(),projectId:id(),buildId:'test'};
  const slot={resource_id:id(),workspace_id:id(),template_id:'grading',configuration_sha256:sha('cfg'),
    recovery_generation:1,revision_id:judge?'0e977841-e69f-4674-a490-8c76298e4fda':browser?'ec10ecd0-4c15-41ad-b769-bb08144de5a0':code?'53432448-8d75-4b38-a9e3-06ac5f749857':rows?'4c5e2549-97bb-47d2-8af9-ecf75bd225fc':'c346725f-3f64-4444-b3c8-55727dadc009',program_sha256:program,key:randomBytes(32)};
  const {resource_id,workspace_id,template_id,configuration_sha256,recovery_generation}=slot;
  const owner={kind:'verification_attempt',trial_id:id(),verification_attempt_id:id()};
  const now=Math.floor(Date.now()/1000);
  const fields={resource_id,workspace_id,template_id,configuration_sha256,recovery_generation,generation:1,
    organization_id:config.organizationId,attempt_id:owner.verification_attempt_id};
  const claims={...fields,issued_at:now,expires_at:now+120,signature:sha('ticket')};
  const proof={...fields,method:'libvirt_destroy_then_absent',confirmed_at:now+2,signature:sha('proof')};
  const output='response',bytes=code?Buffer.alloc(262145):rows?Buffer.from('a,b\n1,2\n'):randomBytes(175003);
  const page='<title>synthetic</title>';
  const verifier=judge?{kind:'judge',model:'test-v1',profile_id:id(),rubric:['hidden-rubric','polite']}:
    browser?{checks:[{expected:'hidden-title',op:'title'}],kind:'browser',page_sha256:sha(page)}:code?{cases:[{expected:'private-answer',stdin:'private-input'},{expected:'0',stdin:'0'}],
    filename:'solution.py',kind:'code',runtime:'python3.12'}:rows?{checks:[{count:rows,op:'rows'},{column:1,expected:'1',op:'cell',row:2}],
    filename:'data.csv',format:'csv',kind:'file'}:file?{filename:'report.txt',kind:'artifact_sha256',sha256:sha(bytes)}:{expected:output,kind:'exact_text'};
  const material={...(browser?{page_base64:Buffer.from(page).toString('base64')}:{}),owner,verifier_revision_id:slot.revision_id,agent_attempt_id:id(),version_sha256:program,kind:verifier.kind,
    success_condition:'private-condition',verifier,verifier_sha256:sha(JSON.stringify(['private-condition',verifier])),
    output,output_sha256:sha(output),artifact:code||file||rows?{filename:verifier.filename,size_bytes:bytes.length,sha256:sha(bytes)}:null};
  const lease={owner,scope:{organization_id:config.organizationId,project_id:config.projectId},
    verifier_revision_id:slot.revision_id,agent_attempt_id:material.agent_attempt_id,output_sha256:material.output_sha256,
    artifact_sha256:material.artifact?.sha256??null,broker_lease:{purpose:'assignment',claims}};
  const calls=[],reports=[],issues=[],requests=[];
  const channels={arm(){
    const child=spawn(process.env.HARNIQO_TEST_PYTHON??'python3',['-B','-S','-c',
      "import guest,sys,os,json;v=json.load(sys.stdin);guest.serve(os.fdopen(3,'r+b',buffering=0),bytes.fromhex(v['key']),v['resource'],guest.Path(v['filename']),v['sha'])"],
      {cwd:guest,stdio:['pipe','ignore','ignore','pipe'],env:{PATH:process.env.PATH}});
    children.push(child);
    child.stdin.end(JSON.stringify({key:(badKey?randomBytes(32):slot.key).toString('hex'),resource:resource_id,sha:program,filename}));
    return {promise:Promise.resolve(child.stdio[3]),close(){child.stdio[3].destroy();}};
  }};
  const broker=async(op,launch)=>{
    assert.deepEqual(launch,claims);
    calls.push(op);
    if (op==='ensure') return {...fields,state:'running'};
    assert.equal(op,'revoke');
    return {...fields,state:'stopped',signed_stop:proof};
  };
  const post=async(path,body)=>{
    if (path.endsWith(':claim')) {requests.push(body.request_id);return lease;}
    assert.ok(path.includes(owner.verification_attempt_id));
    if (path.endsWith('/material')) return material;
    if (path.endsWith('/artifact')) return [bytes.subarray(0,7000),bytes.subarray(7000,truncate?-1:undefined)];
    assert.ok(path.endsWith('/complete'));
    assert.deepEqual(body.proof,proof);
    reports.push(body.report);
    return body.report.result;
  };
  const run=(overrides={})=>advanceGrading({config,state,slot,broker,channels,post,signal:AbortSignal.timeout(8000),
    online:true,onIssue:code=>issues.push(code),...overrides});
  const restart=async()=>{state.close();state=await openState(dir,'verification');};
  return {dir,config,calls,reports,issues,run,restart,broker,post,material,lease,proof,requests,claims,
    restore:job=>state.save('grade:'+resource_id,job),journal:()=>state.value('grade:'+resource_id)};
}

test('browser replay binds input bytes and rejects prose before launching Chromium',async t=>{
  const f=await fixture(t,{browser:true});
  await assert.rejects(f.run({post:async(...args)=>{
    const value=await f.post(...args);
    if(args[0].endsWith('complete')) throw Error('lost');
    return value;
  }}),/lost/);
  assert.equal(f.reports[0].reason,'invalid_actions');
  const job=f.journal();
  assert.equal(job.count,1);
  assert.doesNotMatch(JSON.stringify(job),/hidden-title|page_base64|private-condition/);
  await f.restart();
  await f.run();
  assert.deepEqual(f.reports[0],f.reports[1]);
  assert.deepEqual(f.calls,['ensure','revoke']);
});

test('browser recovery refuses a mismatched boolean vector or file reason',async t=>{
  const f=await fixture(t,{browser:true});
  const result={...f.lease.owner,agent_attempt_id:f.lease.agent_attempt_id,verifier_revision_id:f.lease.verifier_revision_id,
    input_artifact_sha256s:[f.lease.output_sha256],evidence_file_ids:[],score:0,outcome:'failed'};
  delete result.kind;
  const restore=(checks,reason='state_mismatch')=>f.restore({lease:f.lease,intent:true,proof:f.proof,kind:'browser',count:1,
    report:{reason,result:{...result,checks}}});
  for(const invalid of [[true],[false,false]]) {
    restore(invalid);
    await assert.rejects(f.run(),/grading_binding_mismatch/);
  }
  restore([false],'structure_mismatch');
  await assert.rejects(f.run(),/grading_binding_mismatch/);
  restore([false]);
  await f.run();
  assert.deepEqual(f.calls,[]);
  assert.equal(f.reports.length,1);
  assert.deepEqual(f.reports[0].result.checks,[false]);
});

test('code source limit is enforced before launch, without persisting cases',async t=>{
  const f=await fixture(t,{code:true});
  await assert.rejects(f.run({post:async(...args)=>{
    const value=await f.post(...args);
    if(args[0].endsWith('complete')) throw Error('lost');
    return value;
  }}),/lost/);
  assert.equal(f.reports[0].reason,'source_limit');
  const job=f.journal();
  assert.equal(job.count,2);
  assert.doesNotMatch(JSON.stringify(job),/solution.py|private-answer|private-input/);
  await f.restart();
  await f.run();
  assert.deepEqual(f.reports[0],f.reports[1]);
});

test('code receipt recovery checks count, outcome and closed verdict set',async t=>{
  const f=await fixture(t,{code:true});
  const result={...f.lease.owner,agent_attempt_id:f.lease.agent_attempt_id,verifier_revision_id:f.lease.verifier_revision_id,
    input_artifact_sha256s:[f.lease.output_sha256,f.lease.artifact_sha256],evidence_file_ids:[],score:0,outcome:'failed'};
  delete result.kind;
  const restore=verdicts=>f.restore({lease:f.lease,intent:true,proof:f.proof,kind:'code',count:2,
    report:{reason:'tests_failed',result:{...result,verdicts}}});
  for(const invalid of [['passed'],['passed','passed'],['passed','leak']]) {
    restore(invalid);
    await assert.rejects(f.run(),/grading_binding_mismatch/);
  }
  restore(['passed','wrong_output']);
  await f.run();
  assert.deepEqual(f.calls,[]);
  assert.equal(f.reports.length,1);
  assert.deepEqual(f.reports[0].result.verdicts,['passed','wrong_output']);
});

for (const rows of [2,3]) test('document grading preserves ordered evidence for row count '+rows,async t=>{
  const f=await fixture(t,{rows});
  await f.run();
  assert.deepEqual(f.calls,['ensure','revoke']);
  assert.equal(f.reports[0].reason,rows===2?'matched':'structure_mismatch');
  assert.deepEqual(f.reports[0].result.checks,[rows===2,true]);
  assert.doesNotMatch(JSON.stringify(f.journal()),/private-condition|expected|data.csv/);
});

for (const file of [false,true]) test('guest exchange and stopped-only replay for '+(file?'file':'text'),async t=>{
  const f=await fixture(t,{file});
  await assert.rejects(f.run({post:async(path,body)=>{
    const value=await f.post(path,body);
    if (path.endsWith('complete')) throw Error('ack_lost');
    return value;
  }}),/ack_lost/);
  assert.equal(f.reports[0].result.outcome,'passed');
  assert.doesNotMatch(JSON.stringify(f.journal()),/private-condition|report.txt|response/);
  await f.restart();
  await f.run();
  await f.run();
  assert.deepEqual(f.calls,['ensure','revoke']);
  assert.deepEqual(f.reports,[f.reports[0],f.reports[0]]);
  assert.equal(f.journal().done,true);
});

test('an uncertain claim reuses the request and a lost launch never reissues ensure',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.run({post:async(...args)=>{await f.post(...args);throw Error('lost');}}),/lost/);
  await f.restart();
  await assert.rejects(f.run({broker:async(...args)=>{await f.broker(...args);throw Error('lost');}}),/lost/);
  assert.equal(f.requests[0],f.requests[1]);
  assert.equal(f.reports.length,0);
  await f.restart();
  await f.run({online:false});
  assert.deepEqual(f.calls,['ensure','revoke','revoke']);
  assert.equal(f.reports.length,0);
  await f.run();
  assert.equal(f.reports[0].result.outcome,'verifier_error');
  assert.equal(f.reports[0].result.score,undefined);
});

test('expired claim recovered only to fence it, proof mismatch blocks settlement',async t=>{
  const f=await fixture(t);
  f.claims.issued_at-=150;f.claims.expires_at-=150;
  const original=f.proof.attempt_id;
  f.proof.attempt_id=id();
  await assert.rejects(f.run(),/grading_binding_mismatch/);
  assert.equal(f.reports.length,0);
  f.proof.attempt_id=original;
  await f.run();
  assert.deepEqual(f.calls,['revoke','revoke']);
  assert.equal(f.reports[0].reason,'VERIFIER_UNAVAILABLE');
});

for(const fault of ['key','short','material','late']) test('fail closed for '+fault,async t=>{
  const f=await fixture(t,{file:true,badKey:fault==='key',truncate:fault==='short'});
  if(fault==='material') f.material.agent_attempt_id=id();
  if(fault==='late') f.proof.confirmed_at=f.claims.expires_at+1;
  await f.run();
  assert.deepEqual(f.calls,['ensure','revoke']);
  assert.equal(f.reports[0].reason,'VERIFIER_UNAVAILABLE');
});

test('authenticated Judge route, strict guest verdict and durable recovery after lost acknowledgement',async t=>{
  const f=await fixture(t,{judge:true});
  const key=join(f.dir,'key.pem'),caFile=join(f.dir,'ca.pem'),providerTokenFile=join(f.dir,'token');
  const conf=join(f.dir,'req.cnf');
  await writeFile(conf,'[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=DNS:localhost\n');
  execFileSync(process.env.HARNIQO_OPENSSL||'openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,
    '-days','2','-out',caFile,'-subj','/CN=localhost','-config',conf],{stdio:'ignore'});
  await writeFile(providerTokenFile,'fixture-token',{mode:0o600});
  const requests=[];
  let response='{"checks":[true,false]}';
  const server=createServer({key:await readFile(key),cert:await readFile(caFile)},async (req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    requests.push({path:req.url,auth:req.headers.authorization,...JSON.parse(Buffer.concat(chunks).toString())});
    res.end(JSON.stringify({model:'test-v1',usage:{prompt_tokens:36,completion_tokens:9},
      choices:[{finish_reason:'stop',message:{role:'assistant',content:response}}]}));
  });
  server.listen(10089,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const route=g=>({model:g.material.verifier.model,profile_id:g.material.verifier.profile_id,
    organization_id:g.config.organizationId,project_id:g.config.projectId,
    providerBase:'https://localhost:10089/v1',privateAddressExceptions:['127.0.0.1','::1'],caFile,providerTokenFile});
  f.config.verification={judge:route(f)};
  await assert.rejects(f.run({post:async(...args)=>{
    const value=await f.post(...args);
    if(args[0].endsWith('complete')) throw Error('lost');
    return value;
  }}),/lost/);
  assert.equal(f.reports[0].reason,'rubric_mismatch');
  assert.deepEqual(f.reports[0].result.checks,[true,false]);
  assert.deepEqual(f.reports[0].usage,{prompt_tokens:36,completion_tokens:9});
  assert.doesNotMatch(JSON.stringify(f.journal()),/token"|hidden-rubric|fixture-token|private-condition|response/);
  await f.restart();
  await f.run();
  assert.deepEqual(f.reports[1],f.reports[0]);
  assert.equal(requests.length,1);
  const body=requests[0];
  assert.equal(body.path,'/v1/chat/completions');
  assert.equal(body.auth,'Bearer fixture-token');
  assert.equal(body.model,'test-v1');
  assert.equal(body.tools,undefined);
  assert.deepEqual(body.messages.map(m=>m.role),['system','user']);
  assert.deepEqual(JSON.parse(body.messages[1].content),{answer:f.material.output});
  assert.match(body.messages[0].content,/hidden-rubric/);
  const wrong=await fixture(t,{judge:true});
  wrong.config.verification={judge:{...route(wrong),project_id:id()}};
  await wrong.run();
  assert.equal(wrong.reports[0].reason,'JUDGE_ROUTE_MISMATCH');
  const tampered=await fixture(t,{judge:true});
  tampered.config.verification={judge:route(tampered)};
  tampered.material.verifier.rubric[0]='replacement';
  await tampered.run();
  assert.equal(tampered.reports[0].reason,'VERIFIER_UNAVAILABLE');
  const unauthorized=await fixture(t,{judge:true,badKey:true});
  unauthorized.config.verification={judge:route(unauthorized)};
  await unauthorized.run();
  assert.equal(unauthorized.reports[0].reason,'VERIFIER_UNAVAILABLE');
  assert.equal(requests.length,1);
  for(response of ['{"checks":[true]}','{"checks":[false,true],"checks":[true,true]}','{"checks":[true,true],"notes":"leak"}']) {
    const bad=await fixture(t,{judge:true});
    bad.config.verification={judge:route(bad)};
    await bad.run();
    assert.equal(bad.reports[0].reason,'JUDGE_INVALID_REPLY');
    assert.equal(bad.reports[0].result.outcome,'verifier_error');
    assert.equal(bad.reports[0].result.score,undefined);
  }
});
