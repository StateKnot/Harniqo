import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { OctopService } from '../../../packages/adapters/octop/service.ts';

type Json=Record<string,unknown>;
export const expert={port:10078,userId:7,username:'dedicated',password:randomUUID(),agentId:'reviewer',provider:'primary',model:'test-model'};
export const thread=randomUUID();
const token=randomUUID();
const message=(role:string,text:string)=>({role,content:[{type:'text',text}]});
export async function openOctopFixture(workspace?:string,threadId=thread) {
  const thread=threadId;
  const content='审批通过后的文件';
  const args={file_path:'',content};
  const request={pending_id:'ab01',action_requests:[{name:'write_file',args}],
    review_configs:[{action_name:'write_file',allowed_decisions:['approve','reject']}]};
  const settings={
    snapshot:null as {prompt:string;model:string}|null,
    afterHistory:()=>{},paging:'offset',args,usage:'normal',evidence:'normal',decisions:[] as string[],approval:true,alterHistory:false,loseReceipt:false,pending:false,unsafe:false,owned:true,shared:false,wrongUser:false,tools:false,active:false,paused:false,changed:false,
    model:expert.model,served:expert.model,broken:false,unbound:false,err:false,omit:false,
    calls:[] as Json[],lines:[] as Json[],logins:0,revoked:false,creates:0,closed:0,delayed:false,hold:false,unreadable:false,cancels:0
  };
  function sample(id:string,input:number,output:number) {
    const usage={input_tokens:input,output_tokens:output,total_tokens:input+output};
    return {type:'usage',model:settings.served,call_id:id,usage};
  }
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
    const history='/api/agents/reviewer/threads/'+thread+'/history?limit=200';
    switch (req.url?.startsWith(history+'&')?history:req.url) {
      case '/api/auth/me':return send({id:settings.wrongUser?8:7,username:'dedicated'});
      case '/api/agents/reviewer':return send({agent_id:'reviewer',kind:'expert',is_owner:settings.owned,
        user_id:7,is_shared:settings.shared,default_model:'primary/'+settings.model,
        bootstrap_pending:false,skill_package_ids:[],knowledge_base_ids:[],mcp_servers:[]});
      case '/api/settings/hitl':return send({enabled:settings.approval,show_approval_ui:settings.approval});
      case '/api/agents/reviewer/tool-settings':return send({tools:[{source:'builtin',enabled:settings.tools,disableable:true},
        {name:'read_file',source:'builtin',enabled:true,disableable:false},
        {name:'write_file',source:'builtin',enabled:!!workspace,disableable:true}]});
      case '/api/agents/reviewer/chat/hitl/resume': {
        const chunks:Buffer[]=[];
        for await (const part of req) chunks.push(part);
        const body=JSON.parse(Buffer.concat(chunks).toString());
        if (!workspace || !settings.pending || body.thread_id!==thread || body.pending_id!==request.pending_id
          || body.decisions?.length!==1 || body.hitl_policy?.mode!=='ask' || req.method!=='POST') return send({},409);
        settings.pending=false;
        const decision=body.decisions[0].type;
        settings.decisions.push(decision);
        if (decision==='approve' && /^\/harniqo-run-[0-9a-f-]{36}\/outputs\/result\.txt$/u.test(args.file_path)) {
          await writeFile(join(workspace,args.file_path),args.content,{flag:'wx',mode:0o600});
        }
        if (settings.alterHistory) settings.lines[1]={role:'assistant',content:[
          {type:'tool_use',name:'write_file',id:'call',input:{...args,content:'changed'}}]};
        settings.lines.push({role:'tool',content:[{type:'tool_result',name:'write_file',id:'call',output:decision}]},
          {...message('assistant','reply-'+settings.calls.length),id:'after-'+settings.calls.length});
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        if (settings.loseReceipt) return res.end('event: chunk\ndata: {"type":"error"}\n\n');
        if (settings.usage!=='missing') res.write('event: chunk\ndata: '+JSON.stringify(sample('after-'+settings.calls.length,20,4))+'\n\n');
        res.write('event: chunk\ndata: '+JSON.stringify({type:'updates',response_metadata:{model:settings.served}})+'\n');
        return res.end('\nevent: chunk\ndata: {"type":"done"}\n\n');
      }
      case '/api/agents/reviewer/threads':
        if (req.method!=='POST') break;
        settings.creates++;
        return send({thread_id:thread},201);
      case history: {
        if (settings.unreadable && settings.calls.length) return send({},503);
        if (settings.delayed && settings.calls.length) {
          settings.delayed=false;
          return send({thread_id:thread,history_loading:false,turn_active:false,has_more:false,hitl_pending:null,messages:[]});
        }
        const params=new URLSearchParams(req.url!.slice(history.length));
        const archive=settings.paging==='cursor';
        if (params.has(archive?'offset':'cursor')) return send({},400);
        const offset=Number(archive?params.get('cursor')?.slice(1)??0:params.get('offset'));
        const end=settings.lines.length-offset;
        settings.afterHistory();
        return send({thread_id:thread,history_loading:false,turn_active:settings.active,
          has_more:end>200,limit:200,offset:settings.paging==='wrong' && offset?0:offset,
          next_cursor:archive && end>200?'p'+(offset+200):null,
          hitl_pending:settings.pending?request:settings.paused?{}:null,messages:settings.lines.slice(Math.max(0,end-200),end)});
      }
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
      if (settings.evidence==='shared') settings.shared=true;
      if (settings.evidence==='wrongUser') settings.wrongUser=true;
      if (settings.hold) return;
      if (settings.broken) {this.dispatchEvent(new Event('close'));return;}
      if (settings.err) this.frame({type:'error',message:'secret-body'});
      if (!settings.omit) this.frame({type:'updates',thread_id:settings.unbound?'another':thread,
        data:{response_metadata:{model_name:settings.served,...(settings.evidence==='mixed'?{model:'foreign'}:{})}}});
      if (settings.evidence==='tool') this.frame({type:'tool_result',messages:[{response_metadata:{model:settings.served}}]});
      if (settings.evidence==='stale') this.frame({type:'state_snapshot',data:{messages:[
        {type:'human',content:'old prompt'},{type:'ai',response_metadata:{model:settings.served}}]}});
      if (settings.evidence==='delta') this.frame({type:'state_update',data:{messages:[
        {type:'ai',response_metadata:{model_name:settings.served,model:settings.served}}]}});
      const id='call-'+settings.calls.length;
      if (settings.snapshot) this.frame({type:'state_snapshot',data:{messages:[
        {type:'human',content:settings.snapshot.prompt},{type:'ai',id,response_metadata:{model_name:settings.snapshot.model}}]}});
      const usage=sample(id,10*settings.calls.length,2);
      if (settings.usage!=='missing') {
        this.frame(usage);
        const metadata={prompt_tokens:usage.usage.input_tokens,completion_tokens:2};
        if (settings.usage==='sources') metadata.completion_tokens++;
        const alias=settings.usage==='alias'?{prompt_tokens:999}:{};
        this.frame({type:'state_snapshot',data:{messages:[
          ...settings.calls.slice(0,-1).map(c=>({type:'human',content:c.text})),
          {role:'assistant',id:'prior',usage_metadata:sample('prior',999,999).usage,
            ...(settings.evidence==='prior'?{response_metadata:{model:settings.served}}:{})},
          {type:'human',content:data.text}, {type:'ai',id,usage_metadata:{...usage.usage,...alias},response_metadata:{token_usage:metadata}}]}});
        if (settings.usage==='conflict') this.frame(sample(id,999,2));
        if (settings.usage==='unmatched') this.frame(sample('foreign',9,2));
      }
      if (workspace) {
        const attempt=/harniqo-run-[0-9a-f-]{36}/u.exec(data.text)?.[0];
        args.file_path='/'+attempt+'/outputs/'+(settings.unsafe?'../result.txt':'result.txt');
        settings.lines.push(message('user',data.text),{role:'assistant',id,content:[
          {type:'tool_use',name:'write_file',id:'call',input:{...args}}]});
        settings.pending=true;
        this.frame({type:'hitl_required',request});
        this.frame({type:'done',hitl_paused:true});
        return;
      }
      if (settings.changed) settings.lines[0]=message('user','other');
      settings.lines.push(message('user',settings.snapshot?.prompt??data.text),{role:'assistant',id,content:[
        {type:'thinking',thinking:'private'},{type:'text',text:'reply-'+settings.calls.length}]});
      this.frame({type:'done'});
    }
  }
  function connect(password:string=expert.password) {
    return new OctopService({...expert,password,...(workspace?{outputApproval:true}:{})},url=>{
      if (url!=='ws://127.0.0.1:10078/api/agents/reviewer/chat/ws?token='+token) throw Error('unexpected socket');
      const socket=new Socket();
      queueMicrotask(()=>socket.dispatchEvent(new Event('open')));
      return socket as unknown as WebSocket;
    });
  }
  return {settings,connect,close,signal:AbortSignal.timeout(6000)};
}
