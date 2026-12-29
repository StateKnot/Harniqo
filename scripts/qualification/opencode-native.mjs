// Run only inside the disposable networkless container from opencode_native.py.
// The OpenCode server, session database and tool execution are real. Only the
// model responses and the loss of a successful POST response are controlled.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { OpenCodeServer, workspace, hash } from '../../packages/adapters/opencode/server.ts';
import { OpenCodeAdapter } from '../../packages/adapters/opencode/adapter.ts';

const host='127.0.0.1';
const model='local-qualification';
const signal=AbortSignal.timeout(105000);
setTimeout(()=>{console.error('native probe deadline exceeded');process.exit(1);},130000).unref();
const password=randomUUID(), apiKey=randomUUID();
const binding=Object.fromEntries(['organizationId','projectId','principalId','workspaceId','executionTargetId',
  'deploymentRevisionId','configurationRevisionId','budgetPolicyId','runtimeInstanceId','harnessReleaseId',
  'platformEpoch'].map(field=>[field,randomUUID()]));
binding.instanceGeneration=1;
const options={origin:'http://127.0.0.1:10075',password,model,binding,outputApproval:true};
const api=new OpenCodeServer(options);
const stateDirectory='/data/ledger';
const firstText='remember '+randomUUID();
const firstReply='accepted '+randomUUID();
const secondText='continue '+randomUUID();
const secondReply='continued '+randomUUID();
const requests=[];
let hold=false,closed=false,requestedWrite;
const provider=createServer(async(req,res)=>{
  assert.equal(req.url,'/v1/chat/completions');
  assert.equal(req.headers.authorization,'Bearer '+apiKey);
  const chunks=[];
  for await(const chunk of req) chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks));
  assert.equal(body.model,model);
  assert.equal(body.stream,true);
  requests.push(body);
  if(hold) {
    res.once('close',()=>{closed=true;});
    return;
  }
  res.writeHead(200,{'content-type':'text/event-stream'});
  const id='chatcmpl-'+randomUUID();
  function chunk(delta,finish_reason=null) {
    res.write('data: '+JSON.stringify({id,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),
      model,choices:[{index:0,delta,finish_reason}],
      ...(finish_reason?{usage:{prompt_tokens:23,completion_tokens:4,total_tokens:27,
        ...(requests.length>1?{prompt_tokens_details:{cached_tokens:11},completion_tokens_details:{reasoning_tokens:2}}:{})}}:{})})+'\n\n');
  }
  if(requestedWrite) {
    assert.ok(body.tools.some(t=>t.function.name==='write'));
    chunk({role:'assistant',tool_calls:[{index:0,id:'call_'+randomUUID(),type:'function',
      function:{name:'write',arguments:JSON.stringify(requestedWrite)}}]});
    chunk({},'tool_calls');
    requestedWrite=undefined;
  } else {
    chunk({role:'assistant',content:requests.length===1?firstReply:secondReply});
    chunk({},'stop');
  }
  res.end('data: [DONE]\n\n');
});
let posts=0,dropped=0,omitReply=false,omitEarlier=false,shortPages=false,pages=0;
const proxy=createServer((req,res)=>{
  const page=shortPages && req.url.includes('/message?limit=100');
  const path=page?req.url.replace('limit=100','limit=1'):req.url;
  const upstream=request({host,port:10076,path,method:req.method,headers:req.headers},reply=>{
    if(page) {
      pages++;
      console.log('native page '+pages+' cursor '+!!reply.headers['x-next-cursor']+' link '+!!reply.headers.link);
    }
    if(req.url.endsWith('/prompt_async') && ++posts===1 && reply.statusCode===204) {
      dropped++;
      reply.resume();
      res.destroy();
      return;
    }
    if((omitReply || omitEarlier) && req.url.endsWith('/message?limit=100') && reply.statusCode===200) {
      const chunks=[];
      reply.on('data',chunk=>chunks.push(chunk));
      reply.on('end',()=>{
        const messages=JSON.parse(Buffer.concat(chunks));
        assert.equal(messages.at(-1).info.role,'assistant');
        res.writeHead(200,{'content-type':'application/json'});
        if(omitEarlier) assert.equal(messages[1].info.role,'assistant');
        res.end(JSON.stringify(omitEarlier?messages.filter((_,i)=>i!==1):messages.slice(0,-1)));
      });
      return;
    }
    res.writeHead(reply.statusCode,reply.headers);
    reply.pipe(res);
  });
  upstream.once('error',()=>res.destroy());
  req.pipe(upstream);
});

let child,adapter,session;
async function waitFor(description,read) {
  for(let n=0;n<180;n++) {
    signal.throwIfAborted();
    if(child.exitCode!==null || child.signalCode) throw Error('native server exited: '+(child.signalCode??child.exitCode));
    const value=await read();
    if(value) return value;
    await sleep(150,undefined,{signal});
  }
  throw Error('timed out: '+description);
}
async function terminal(id) {
  return waitFor('native outcome',async()=>{
    const value=await adapter.inspect(id,session,signal);
    return ['unknown','running'].includes(value.status)?undefined:value;
  });
}
function reopen() {
  adapter?.close();
  adapter=new OpenCodeAdapter({...options,nativeSessionId:session,stateDirectory,workspaceDirectory:workspace});
}
function command(text) {return {nativeSessionId:session,idempotencyKey:randomUUID(),text};}

async function writeOutput(decision) {
  const input=command('write output '+randomUUID());
  const directory=workspace+'/harniqo-run-'+input.idempotencyKey+'/outputs';
  await mkdir(directory,{recursive:true});
  const filePath=directory+'/receipt.txt',content='输出 '+randomUUID()+'\n';
  requestedWrite={filePath,content};
  const {nativeRunId:id}=await adapter.start(input,signal);
  const pending=await terminal(id);
  assert.equal(pending.status,'waiting_for_approval',pending.diagnostic);
  const {approval}=pending;
  assert.equal(approval.filename,'receipt.txt');
  assert.equal(approval.attemptId,input.idempotencyKey);
  assert.equal(approval.contentSha256,hash(content));
  assert.equal(approval.byteSize,Buffer.byteLength(content));
  await assert.rejects(readFile(filePath),{code:'ENOENT'});
  reopen();
  await adapter.respondApproval(id,session,approval,decision,Date.now()+30000,signal);
  const outcome=await terminal(id);
  if(decision==='allow') {
    assert.equal(outcome.status,'completed',outcome.diagnostic);
    assert.deepEqual(outcome.tokens,{input:46,output:8,total:54});
    assert.equal(await readFile(filePath,'utf8'),content);
  } else {
    assert.equal(outcome.status,'failed');
    await assert.rejects(readFile(filePath),{code:'ENOENT'});
  }
  const file={...approval,sha256:hash(content)};
  assert.equal(adapter.approvedFile(input.idempotencyKey,file),decision==='allow');
  assert.equal(adapter.approvedFile(randomUUID(),file),false);
  const events=await Array.fromAsync(adapter.followEvents(id,null,signal));
  assert.deepEqual(events.filter(x=>x.event.startsWith('tool.')).map(x=>x.event),['tool.started','tool.completed']);
  assert.equal(events.find(x=>x.event==='tool.completed').error,decision==='deny');
  console.log('native write '+decision+' verified with file and tool events');
}

async function startServer() {
  const config=JSON.parse(await readFile('/opt/native.json','utf8'));
  config.provider.harniqo.options.baseURL='http://127.0.0.1:10077/v1';
  child=spawn('/usr/local/bin/opencode',['serve','--hostname',host,'--port','10076'],{cwd:workspace,
    env:{
        'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': '/data/opencode',
        'XDG_DATA_HOME': '/data/opencode/data', 'XDG_STATE_HOME': '/data/opencode/state',
        'XDG_CACHE_HOME': '/data/opencode/cache', 'XDG_CONFIG_HOME': '/opt/harniqo/config',
        'OPENCODE_DISABLE_AUTOUPDATE': '1', 'OPENCODE_DISABLE_MODELS_FETCH': '1',
        'OPENCODE_DISABLE_DEFAULT_PLUGINS': 'true', 'OPENCODE_DISABLE_EXTERNAL_SKILLS': 'true',
        'OPENCODE_DISABLE_LSP_DOWNLOAD': 'true', 'OPENCODE_DISABLE_CLAUDE_CODE': 'true',
        'OPENCODE_DISABLE_PROJECT_CONFIG': '1', 'OPENCODE_DISABLE_FFF': '1',
        'OPENCODE_DISABLE_EMBEDDED_WEB_UI': 'true', 'OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX': '1024',
      OPENCODE_CONFIG_CONTENT:JSON.stringify(config),OPENCODE_SERVER_USERNAME:'opencode',
      OPENCODE_SERVER_PASSWORD:password,HARNIQO_MODEL_API_KEY:apiKey},stdio:'ignore'});
  await waitFor('OpenCode 1.19.5',async()=>{
    try {return await api.ready(signal);}
    catch(error) {if(error.message!=='opencode_unavailable') throw error;}
  });
}

async function restart() {
  adapter.close();
  adapter=undefined;
  const exited=once(child,'exit');
  assert.ok(child.kill('SIGKILL'));
  await exited;
  await startServer();
  reopen();
  assert.equal(await adapter.hasNativeSession(session,signal),true);
}

async function exercise() {
  session=await api.createSession(signal);
  await assert.rejects(new OpenCodeServer({...options,password:randomUUID()}).ready(signal),/auth_rejected/);
  reopen();
  await adapter.attach(session,undefined,signal);
  console.log('native session and authentication verified');
  const first=command(firstText);
  await assert.rejects(adapter.start(first,signal),/opencode_unavailable/);
  assert.equal(dropped,1);
  reopen();
  const id=await waitFor('lost receipt',()=>adapter.recoverStart(session,first.idempotencyKey,signal));
  assert.deepEqual(await adapter.start(first,signal),{nativeRunId:id,replayed:true});
  const initial=await terminal(id);
  assert.equal(initial.status,'completed',initial.diagnostic);
  assert.equal(initial.output,firstReply);
  assert.deepEqual(initial.tokens,{input:23,output:4,total:27});
  assert.equal(posts,1);
  assert.equal(requests.length,1);
  const events=await Array.fromAsync(adapter.followEvents(id,null,signal));
  assert.equal(events.map(x=>x.delta??'').join(''),firstReply);
  await restart();
  assert.deepEqual(await Array.fromAsync(adapter.followEvents(id,events.at(-1).seq,signal)),[]);
  assert.deepEqual(await adapter.inspect(id,session,signal),initial);
  console.log('lost receipt recovered, one native POST, no duplicate events');
  const follow=command(secondText);
  omitReply=true;
  assert.equal(await adapter.hasNativeSession(session,signal),false);
  await assert.rejects(adapter.start(follow,signal),/opencode_history_changed/);
  assert.equal(posts,1);
  assert.equal(requests.length,1);
  omitReply=false;
  console.log('server restart recovered the original turn; incomplete history blocked before POST');
  const next=await adapter.start(follow,signal);
  const result=await terminal(next.nativeRunId);
  assert.equal(result.status,'completed');
  assert.equal(result.output,secondReply);
  assert.deepEqual(result.tokens,{input:23,output:4,total:27});
  assert.equal(requests.length,2);
  const transcript=JSON.stringify(requests[1].messages);
  for(const part of [firstText,firstReply,secondText]) assert.ok(transcript.includes(part));
  console.log('native multi-turn history verified');
  reopen();
  shortPages=true;
  const complete=await adapter.hasNativeSession(session,signal);
  shortPages=false;
  omitEarlier=true;
  const missing=await adapter.hasNativeSession(session,signal);
  assert.equal(missing,false,'earlier assistant reply was removed');
  await assert.rejects(adapter.start(command('blocked'),signal),/opencode_history_changed/);
  assert.equal(posts,2);
  assert.equal(requests.length,2);
  omitEarlier=false;
  assert.ok(complete && pages>=4,'reconstruct all turns from short native pages');
  console.log('prior reply required even with an intact latest turn; paged history verified');
  await writeOutput('allow');
  await restart();
  console.log('approved write history verified after server restart');
  await writeOutput('deny');
  assert.equal(requests.length,5);
  const before=requests.length;
  hold=true;
  const active=await adapter.start(command('wait '+randomUUID()),signal);
  await waitFor('held model request',()=>requests.length===before+1);
  assert.equal(await adapter.abort(id,session,signal),false);
  assert.equal(closed,false);
  assert.equal(await adapter.abort(active.nativeRunId,session,AbortSignal.any([signal,AbortSignal.timeout(1500)])),true);
  // The dedicated host calls writerExited immediately after abort and
  // container exit, without another inspect while the service is online.
  const exited=once(child,'exit');
  assert.ok(child.kill('SIGKILL'));
  await exited;
  adapter.writerExited(active.nativeRunId,session);
  const stopped=await adapter.inspect(active.nativeRunId,session,signal);
  assert.equal(stopped.status,'cancelled');
  assert.ok(closed,'model transport closed after server exit');
  assert.equal(posts,5);
  assert.equal(requests.length,before+1);
  console.log('prior stop ignored, active request cancelled, upstream disconnected');
  await startServer();
  reopen();
  assert.equal(await adapter.hasNativeSession(session,signal),true,'verified native cancellation survived host stop');
  assert.deepEqual(await adapter.inspect(active.nativeRunId,session,signal),stopped);
  hold=false;
  omitReply=true;
  const continuation=command('resume after cancellation '+randomUUID());
  assert.equal(await adapter.hasNativeSession(session,signal),false,'cancelled response was removed');
  await assert.rejects(adapter.start(continuation,signal),/opencode_history_changed/);
  assert.equal(posts,5);
  assert.equal(requests.length,before+1);
  omitReply=false;
  const resumed=await adapter.start(continuation,signal);
  const answer=await terminal(resumed.nativeRunId);
  assert.equal(answer.status,'completed');
  assert.equal(answer.output,secondReply);
  assert.equal(posts,6);
  assert.equal(requests.length,before+2);
  console.log('cancelled turn verified after restart; missing record blocked, restored session continued once');
}

try {
  process.umask(0o077);
  assert.equal(process.getuid(),10001);
  assert.equal(process.version,'v24.22.1');
  for(const dir of [workspace,stateDirectory,'/data/opencode']) await mkdir(dir,{mode:0o700});
  for(const [server,port] of [[provider,10077],[proxy,10075]]) {
    server.listen(port,host);
    await once(server,'listening');
  }
  await startServer();
  await exercise();
} finally {
  adapter?.close();
  child?.kill('SIGKILL');
  for(const server of [proxy,provider]) {server.close();server.closeAllConnections();}
}
