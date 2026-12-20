import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { OctopService } from '../../../packages/adapters/octop/service.ts';

type Json=Record<string,unknown>;
export const expert={port:10078,userId:7,username:'dedicated',password:randomUUID(),agentId:'reviewer',provider:'primary',model:'test-model'};
export const thread=randomUUID();
const token=randomUUID();
const message=(role:string,text:string)=>({role,content:[{type:'text',text}]});
export async function openOctopFixture() {
  const settings={
    owned:true,shared:false,wrongUser:false,tools:false,active:false,paused:false,changed:false,
    model:expert.model,served:expert.model,broken:false,unbound:false,err:false,omit:false,
    calls:[] as Json[],lines:[] as Json[],logins:0,revoked:false,creates:0,closed:0,delayed:false,hold:false,unreadable:false,cancels:0
  };
  const server=createServer(async (req,res)=>{
    const send=(value:Json,status=200)=>{res.writeHead(status,{'Content-Type':'application/json',Connection:'close'});res.end(JSON.stringify(value));};
    if (req.url==='/api/auth/login' && req.method==='POST') {
      const parts:Buffer[]=[];
      for await (const part of req) parts.push(part);
      const {username,password}=JSON.parse(Buffer.concat(parts).toString());
      if (username!==expert.username || password!==expert.password) return send({message:'secret-body'},401);
      settings.logins++;
      return send({user:{id:expert.userId},access_token:token,expires_in:3600});
    }
    if (settings.revoked || req.headers.authorization!=='Bearer '+token) return send({},403);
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
        if (settings.unreadable && settings.calls.length) return send({},503);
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
  const close=()=>{server.close();server.closeAllConnections();};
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
      if (data.type==='cancel' && data.thread_id===thread) {settings.cancels++;return;}
      settings.calls.push(data);
      if (settings.hold) return;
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
  return {settings,connect,close,signal:AbortSignal.timeout(6000)};
}
