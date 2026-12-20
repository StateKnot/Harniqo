import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { OctopService, emptyThread } from '../../../packages/adapters/octop/service.ts';

type Json=Record<string,unknown>;
const expert={port:10078,userId:7,username:'dedicated',password:randomUUID(),agentId:'reviewer',provider:'primary',model:'test-model'};
const thread=randomUUID();
const token=randomUUID();
const message=(role:string,text:string)=>({role,content:[{type:'text',text}]});
async function fixture(t:TestContext) {
  const settings={
    owned:true,shared:false,wrongUser:false,tools:false,active:false,paused:false,changed:false,
    model:expert.model,served:expert.model,broken:false,unbound:false,err:false,omit:false,
    calls:[] as Json[],lines:[] as Json[],creates:0,closed:0,delayed:false
  };
  const server=createServer(async (req,res)=>{
    const send=(value:Json,status=200)=>{res.writeHead(status,{'Content-Type':'application/json',Connection:'close'});res.end(JSON.stringify(value));};
    if (req.url==='/api/auth/login' && req.method==='POST') {
      const parts:Buffer[]=[];
      for await (const part of req) parts.push(part);
      const {username,password}=JSON.parse(Buffer.concat(parts).toString());
      if (username!==expert.username || password!==expert.password) return send({message:'secret-body'},401);
      return send({user:{id:expert.userId},access_token:token});
    }
    if (req.headers.authorization!=='Bearer '+token) return send({},403);
    switch (req.url) {
      case '/api/auth/me':return send({id:settings.wrongUser?8:7,username:'dedicated'});
      case '/api/agents/reviewer':return send({agent_id:'reviewer',kind:'expert',is_owner:settings.owned,
        user_id:7,is_shared:settings.shared,default_model:'primary/'+settings.model,
        bootstrap_pending:false,skill_package_ids:[],knowledge_base_ids:[],mcp_servers:[]});
      case '/api/agents/reviewer/tool-settings':return send({tools:[{source:'builtin',enabled:settings.tools,disableable:true}]});
      case '/api/agents/reviewer/threads':
        if (req.method!=='POST') break;
        settings.creates++;
        return send({thread_id:thread},201);
      case '/api/agents/reviewer/threads/'+thread+'/history?limit=200':
        if (settings.delayed && settings.calls.length) {
          settings.delayed=false;
          return send({thread_id:thread,history_loading:false,turn_active:false,has_more:false,hitl_pending:null,messages:[]});
        }
        return send({thread_id:thread,history_loading:false,turn_active:settings.active,
          has_more:false,hitl_pending:settings.paused?{}:null,messages:settings.lines});
    }
    return send({},404);
  });
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(expert.port,'127.0.0.1',resolve);
  });
  t.after(()=>{server.close();server.closeAllConnections();});
  class Socket extends EventTarget {
    close(){settings.closed++;}
    frame(data:Json) {
      queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(data)})));
    }
    send(raw:string) {
      const data=JSON.parse(raw);
      if (data.type==='subscribe') {
        this.frame({type:'turn_status',thread_id:data.thread_id,active:false});
        return;
      }
      settings.calls.push(data);
      if (settings.broken) {this.dispatchEvent(new Event('close'));return;}
      if (settings.err) this.frame({type:'error',message:'secret-body'});
      if (!settings.omit) this.frame({type:'updates',thread_id:settings.unbound?'another':thread,
        data:{response_metadata:{model_name:settings.served}}});
      if (settings.changed) settings.lines[0]=message('user','other');
      settings.lines.push(message('user',data.text),{role:'assistant',content:[
        {type:'thinking',thinking:'private'},{type:'text',text:'reply-'+settings.calls.length}]});
      this.frame({type:'done'});
    }
  }
  function connect(password:string=expert.password) {
    return new OctopService({...expert,password},url=>{
      if (url!=='ws://127.0.0.1:10078/api/agents/reviewer/chat/ws?token='+token) throw Error('unexpected socket');
      const socket=new Socket();
      queueMicrotask(()=>socket.dispatchEvent(new Event('open')));
      return socket as unknown as WebSocket;
    });
  }
  return {settings,connect,signal:AbortSignal.timeout(6000)};
}

test('owned expert uses a single native thread across two commands and reconnects',async t=>{
  const {settings:s,connect,signal}=await fixture(t);
  assert.equal(await connect().provision(signal),thread);
  s.delayed=true;
  const first=await connect().command(thread,emptyThread,'hello',signal);
  assert.equal(s.delayed,false);
  assert.equal(first.output,'reply-1');
  assert.equal(first.cursor,await connect().checkpoint(thread,signal));
  await assert.rejects(connect().command(thread,emptyThread,'hello',signal),/history_changed/u);
  const next=await connect().command(thread,first.cursor,'继续',signal);
  assert.equal(next.output,'reply-2');
  assert.equal(s.creates,1);
  assert.equal(s.closed,2);
  assert.deepEqual(s.calls,['hello','继续'].map(text=>({type:'user_turn',thread_id:thread,text,
    default_model:'primary/test-model',skills:[],mcp_servers:[],knowledge_base_ids:[],
    conversation_mode:'ask',reasoning_mode:'disabled'})));
});

test('changed user, expert, model, tool scope, pending approval or active thread cannot receive commands',async t=>{
  const {settings:s,connect,signal}=await fixture(t);
  await assert.rejects(connect('bad').provision(signal),/octop_authorization_failed/u);
  for (const change of [{wrongUser:true},{owned:false},{shared:true},{model:'changed'},{tools:true},{active:true},{paused:true}]) {
    const old={...s};
    Object.assign(s,change);
    const reason=change.model?/model_mismatch/u:change.tools?/unsupported_tool/u:
      change.active || change.paused?/thread_not_idle/u:/authorization_failed/u;
    await assert.rejects(connect().command(thread,emptyThread,'hello',signal),reason);
    Object.assign(s,old);
  }
  assert.equal(s.calls.length,0);
  assert.equal(s.creates,0);
});

for (const field of ['err','unbound','omit','broken','changed','served'] as const) {
  test('no reply or automatic resend when the native transcript is unsafe: '+field,async t=>{
    const {settings:s,connect,signal}=await fixture(t);
    if (field==='served') s.served='other';
    else s[field]=true;
    await assert.rejects(connect().command(thread,emptyThread,'hello',signal),(error:Error)=>{
      assert.doesNotMatch(error.message,/secret-body|token=|private/u);
      assert.match(error.message,field==='served'?/model_mismatch/u:/unconfirmed/u);
      return true;
    });
    assert.equal(s.calls.length,1);
    assert.equal(s.closed,1);
    assert.equal(s.creates,0);
  });
}
