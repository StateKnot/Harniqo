// Runs only on the disposable peer VM. No host or provider credentials.
import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { openSync,fsyncSync,readFileSync,writeSync } from 'node:fs';
import { createServer } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHermesConnector } from '/opt/harniqo/apps/control-plane/workbench-connector/index.ts';
import { workspaceModelCredential } from '/opt/harniqo/apps/runner/hermes-connector/workspace-credential.ts';

const file = name=>readFileSync('/run/check/'+name);
const spec = JSON.parse(file('guest.json'));
const {profile,network,model} = spec;
const digest = value=>createHash('sha256').update(value).digest('hex');
assert.equal(readFileSync('/sys/class/block/vdb/size','utf8').trim(),'128');
assert.equal(process.cwd(),'/run/check');
const fd = openSync('/dev/vdb','r+');
const report = {finished:false,passed:false,requests:0,steps:0};
function progress(phase) {
  report.phase=phase;
  const buf=Buffer.alloc(65536);
  buf.write(JSON.stringify(report));
  assert.equal(writeSync(fd,buf,0,buf.length,0),buf.length);
  fsyncSync(fd);
}
const uuid=randomUUID;
const session='harniqo_'+uuid();
const assignment={...profile.binding,nativeSessionId:session,commandId:uuid(),attemptId:uuid(),
  runId:uuid(),leaseGeneration:1,inputSnapshotId:uuid(),configurationSha256:profile.configurationProfile.configurationSha256};
const credential=workspaceModelCredential(file('model.key'),assignment);
const uploadId=uuid(), marker='isolated-'+uuid(), text='Read the attached file and return its marker. Task '+uuid();

function completion(res,stream,message,reason) {
  const id='chatcmpl-'+uuid(), created=Math.floor(Date.now()/1000);
  const usage={prompt_tokens:50,completion_tokens:10,total_tokens:60};
  if (!stream) {
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({id,created,model,object:'chat.completion',usage,choices:[{index:0,message,finish_reason:reason}]}));
    return;
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  if (message.tool_calls) message.tool_calls[0].index=0;
  for (const [delta,finish_reason] of [[message,null],[{},reason]]) {
    res.write('data: '+JSON.stringify({id,created,model,object:'chat.completion.chunk',
      choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage}:{})})+'\n\n');
  }
  res.end('data: [DONE]\n\n');
}
// The pinned Hermes build probes local model metadata before inference.
// Refuse each known probe locally. Unexpected paths, credentials, bodies
// and retries still fail the run. Never return metadata or relay requests.
const probes = new Map([
  ['/api/v1/models',1],['/api/tags',1],['/v1/props',1],['/props',1],['/version',1],
  ['/v1/models',3],['/models',1],['/api/show',2],
].map(([path,limit])=>['/compatible-mode'+path,limit]));
const server=createServer({key:file('gateway.key'),cert:file('gateway.pem')},async(req,res)=>{
  try {
    let raw='';
    for await (const chunk of req) {raw+=chunk;assert.ok(raw.length<1024*1024);}
    if (probes.has(req.url)) {
      const show=req.url==='/compatible-mode/api/show';
      const authenticated=show || req.url===spec.modelPath+'/models' || req.url==='/compatible-mode/models';
      assert.equal(req.method,show?'POST':'GET');
      assert.ok(req.headers.authorization===(authenticated?'Bearer '+credential:undefined));
      assert.equal(raw,show?JSON.stringify({name:model}):'');
      const remaining=probes.get(req.url);
      assert.ok(remaining>0);
      probes.set(req.url,remaining-1);
      report.deniedDiscovery=(report.deniedDiscovery??0)+1;
      res.writeHead(403).end();
      return;
    }
    assert.equal(req.method,'POST');
    assert.ok(req.headers.authorization==='Bearer '+credential);
    const body=JSON.parse(raw);
    if (req.url==='/harniqo/v1/tool-steps') {
      assert.equal(typeof body.step_id,'string');
      report.steps++;
      res.writeHead(report.steps===1?204:403).end();
      return;
    }
    assert.equal(req.url,spec.modelPath+'/chat/completions');
    assert.equal(body.model,model);
    report.requests++;
    const messages=body.messages;
    assert.ok(messages.some(m=>m.role==='user' && JSON.stringify(m.content).includes(text)));
    if (report.requests===1) {
      assert.ok(body.tools.some(t=>t.function.name==='harniqo_read_input'));
      assert.ok(!raw.includes(marker));
      completion(res,body.stream,{role:'assistant',content:null,tool_calls:[{id:'call_read',type:'function',
        function:{name:'harniqo_read_input',arguments:JSON.stringify({attempt_id:assignment.attemptId,upload_id:uploadId})}}]},'tool_calls');
    } else {
      assert.equal(report.requests,2);
      assert.ok(messages.some(m=>m.role==='tool' && m.tool_call_id==='call_read' && JSON.stringify(m.content).includes(marker)));
      report.toolRead=true;
      completion(res,body.stream,{role:'assistant',content:marker},'stop');
    }
  } catch (err) {
    // Preserve the first error. A later inference retry cannot explain why
    // a request was rejected before the first chat completion.
    report.rejected??={};
    const route = req.url===spec.modelPath+'/chat/completions' ? 'chat'
      : req.url==='/harniqo/v1/tool-steps' ? 'step' : req.url===spec.modelPath+'/models' ? 'models' : 'other';
    const key=(req.method==='GET'?'get':req.method==='POST'?'post':'other')+'_'+route;
    report.rejected[key]=(report.rejected[key]??0)+1;
    report.providerFailure??=err.stack?.match(/peer\.mjs:\d+/u)?.[0]??'request';
    res.writeHead(400).end();
  }
});
async function check() {
  progress('gateway');
  await new Promise((ok,fail)=>server.once('error',fail).listen(network.model_port,network.gateway_ip,ok));
  const open=createHermesConnector({origin:'https://'+network.guest_ip+':'+network.connector_port,
    cert:file('controller.pem'),ca:file('controller-ca.pem'),key:file('controller.key'),timeoutMs:20000});
  const boot=AbortSignal.timeout(120000);
  progress('ready');
  let ready;
  for (let i=0;i<100 && !boot.aborted;i++) {
    try {ready=await open.ready(AbortSignal.any([boot,AbortSignal.timeout(1800)]));
      if (ready.ready) break;
      report.lastProbe='not_ready';}
    catch (err) {report.lastProbe=err.code??'unknown';}
    if (i%10===0) progress('ready');
    await sleep(750);
  }
  assert.ok(ready?.ready && ready.acceptsInputs);
  delete report.lastProbe;
  assert.deepEqual(ready.binding,profile.binding);
  assert.equal(ready.configurationSha256,assignment.configurationSha256);
  assert.equal(ready.components.adapter.build_id,spec.adapterSha256);
  const signal=AbortSignal.timeout(profile.runDeadlineMs);
  progress('foreign-workspace');
  assert.equal(await open({...assignment,workspaceId:uuid()},signal),null);
  report.foreignDenied=true;
  progress('open');
  let exec=await open(assignment,signal);
  for(let i=0;i<15 && !exec;i++) {await sleep(800);exec=await open(assignment,signal);}
  assert.ok(exec);
  progress('file');
  const input=Buffer.from(marker);
  const manifest={snapshotId:assignment.inputSnapshotId,files:[{
    uploadId,filename:'marker.txt',mediaType:'text/plain',byteSize:input.length,sha256:digest(input)}]};
  const prefix=input.subarray(0,17);
  assert.deepEqual(await exec.files.prepare(manifest,signal),{files:[{uploadId,offset:0}]});
  await exec.files.write(uploadId,0,prefix.toString('base64'),signal);
  progress('resume-file');
  // Keep the original Run, Attempt, file and controller certificate. Only the
  // owning identity may reopen the partially staged input.
  for (const field of ['organizationId','projectId','principalId','workspaceId']) {
    assert.equal(await open({...assignment,[field]:uuid()},signal),null);
  }
  report.foreignInputDenied=true;
  exec=await open(assignment,signal);
  assert.ok(exec);
  const resumed=await exec.files.prepare(manifest,signal);
  assert.deepEqual(resumed,{files:[{uploadId,offset:prefix.length}]});
  const offset=resumed.files[0].offset;
  await assert.rejects(exec.files.write(uploadId,0,Buffer.alloc(offset).toString('base64'),signal),
    {code:'identity_mismatch'});
  report.conflictingReplayDenied=true;
  await exec.files.write(uploadId,offset,input.subarray(offset).toString('base64'),signal);
  await exec.files.seal(signal);
  report.resumedAt=offset;
  progress('attach');
  await exec.hermes.attach(session,undefined,signal);
  progress('start');
  const payload={nativeSessionId:session,text,idempotencyKey:assignment.attemptId};
  const {nativeRunId}=await exec.hermes.start(payload,signal);
  const key=digest(JSON.stringify([session,text,assignment.attemptId]));
  assert.deepEqual(await open.lookupStart(assignment,key,signal),{nativeRunId});
  report.receiptRecovered=true;
  progress('inspect');
  let run;
  do {
    await sleep(400);
    run=await exec.hermes.inspect(nativeRunId,session,signal);
  } while(['running','queued'].includes(run.status));
  report.status=run.status;
  assert.equal(run.status,'completed');
  assert.equal((await exec.hermes.readReply(run,signal)).trim(),marker);
  report.replyMatched=true;
  progress('stop');
  const proof=await exec.confirmTerminal(nativeRunId,signal);
  assert.equal(proof?.nativeRunId,nativeRunId);
  assert.equal(proof.writerExited,true);
  for (const observed of [proof.servedModel,run.model]) {
    if (observed!==undefined) assert.equal(observed,model);
  }
  report.modelReported=(proof.servedModel??run.model)===model;
  assert.deepEqual(await exec.files.listArtifacts(signal),{files:[]});
  await exec.files.acknowledgeArtifacts([],signal);
  report.writerExited=true;
  assert.ok(!report.providerFailure && report.steps===1 && report.requests===2 && report.toolRead);
  report.passed=true;
}

try {await check();}
catch (err) {
  report.failure=err.code??err.name;
  report.location=err.stack?.match(/peer\.mjs:\d+/u)?.[0];
}
report.finished=true;
progress(report.passed?'done':report.phase);
server.close();
process.exit(report.passed?0:1);
