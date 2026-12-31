import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { Json, Scope } from '../../../packages/adapters/opencode/server.ts';

export class OpenCodeFixture {
  readonly password=randomUUID();
  readonly id='ses_'+randomBytes(13).toString('hex');
  readonly model='fixture-model';
  readonly messages:{info:Json;parts:Json[]}[]=[];
  readonly prompts:Json[]=[];
  pageSize=100;
  repeatCursor=false;
  readonly pages:number[]=[];
  guarded=true;
  version='1.19.5';
  session?:Json;
  pending?:Json;
  readonly decisions:string[]=[];
  loseApproval=false;
  active=false;
  authDisabled=false;
  rejectAuth=false;
  rejectPrompt=false;
  lose=false;
  creates=0;
  aborts=0;
  readonly server=createServer(async (req,res)=>{
    const reply=(data:unknown,code=200)=>{
      res.writeHead(code,{'Content-Type':'application/json'});
      res.end(JSON.stringify(data));
    };
    if (this.rejectAuth || !this.authDisabled && req.headers.authorization!=='Basic '+Buffer.from('opencode:'+this.password).toString('base64')) {
      return reply({reason:'unauthorized'},401);
    }
    let raw='';
    for await (const chunk of req) raw+=chunk;
    const body=JSON.parse(raw || '{}');
    const path='/session/'+this.id;
    if (this.pending && req.method==='POST' && req.url==='/permission/'+this.pending.id+'/reply') {
      this.decisions.push(body.reply);
      delete this.pending;
      if (this.loseApproval) {res.destroy();return;}
      return reply(true);
    }
    if(req.method==='GET' && req.url?.startsWith(path+'/message?limit=100')) {
      const before=new URL(req.url,'http://localhost').searchParams.get('before');
      const end=before===null?this.messages.length:Number(before);
      const start=Math.max(0,end-this.pageSize);
      this.pages.push(end);
      if(start) res.setHeader('x-next-cursor',this.repeatCursor?'2':String(start));
      return reply(this.messages.slice(start,end));
    }
    switch (req.method+' '+req.url) {
      case 'GET /permission':return reply(this.pending?[this.pending]:[]);
      case 'GET /global/health':return reply({healthy:true,version:this.version});
      case 'GET /config':return reply({model:'harniqo/'+this.model,provider:{harniqo:{name:this.guarded?'Harniqo guarded OpenCode v1':'unverified'}}});
      case 'GET /project/current':return reply({id:'global',worktree:'/'});
      case 'POST /session':
        this.creates++;
        this.session={...body,id:this.id,projectID:'global',directory:'/data/workspace',time:{created:Date.now()}};
        return reply(this.session);
      case 'GET '+path:return this.session?reply(this.session):reply({},404);
      case 'GET /session/status':return reply(this.active?{[this.id]:{type:'busy'}}:{});
      case 'POST '+path+'/prompt_async':
        if (this.rejectPrompt) return reply({message:'private-rejection'},403);
        this.prompts.push(body);
        this.active=true;
        this.messages.push({info:{id:body.messageID,sessionID:this.id,role:'user',model:body.model,agent:body.agent},
          parts:body.parts.map((p:Json)=>({...p,messageID:body.messageID,sessionID:this.id}))});
        if (this.lose) {res.destroy();return;}
        return reply(null,204);
      case 'POST '+path+'/abort':
        this.aborts++;
        return reply(true);
      default:return reply({},404);
    }
  });
  async listen(binding:Scope,port=10077) {
    await new Promise<void>((resolve,reject)=>{
      this.server.once('error',reject);
      this.server.listen(port,'127.0.0.1',resolve);
    });
    return {binding,password:this.password,model:this.model,origin:'http://127.0.0.1:'+port};
  }
  requestWrite(filePath:string,content:string) {
    const messageID='msg_'+randomBytes(13).toString('hex'),sessionID=this.id;
    const callID='call_'+randomBytes(6).toString('hex');
    const state={status:'running',time:{start:Date.now()},input:{filePath,content}};
    this.messages.push({info:{id:messageID,sessionID,role:'assistant',parentID:this.prompts.at(-1)?.messageID,
      agent:'build',providerID:'harniqo',modelID:this.model,path:{cwd:'/data/workspace'},time:{}},
      parts:[{id:'prt_'+randomBytes(13).toString('hex'),type:'tool',messageID,sessionID,callID,tool:'write',state}]});
    this.pending={id:'per_'+randomBytes(13).toString('hex'),sessionID,permission:'edit',patterns:['data/workspace/'+filePath],
      metadata:{filepath:'/data/workspace/'+filePath,diff:'never-send'},tool:{callID,messageID},always:['*']};
    return state;
  }
  finish(text:string,total:number,modelID=this.model) {
    const last=this.messages.at(-1);
    if (last?.info.role==='assistant' && !last.info.finish) {
      const state=last.parts[0]!.state as Json;
      state.status=this.decisions.at(-1)==='once'?'completed':'error';
      (state.time as Json).end=Date.now();
      Object.assign(last.info,{finish:'tool-calls',time:{completed:Date.now()},tokens:{total:1}});
      total--;
    }
    const messageID='msg_'+randomBytes(13).toString('hex'),sessionID=this.id;
    this.messages.push({info:{id:messageID,sessionID,role:'assistant',parentID:this.prompts.at(-1)?.messageID,
      agent:'build',providerID:'harniqo',modelID,path:{cwd:'/data/workspace'},time:{completed:Date.now()},
      tokens:{total},finish:'stop'},parts:[{messageID,sessionID,type:'reasoning',text:'never-send'},
        {id:'prt_'+randomBytes(13).toString('hex'),messageID,sessionID,type:'text',text}]});
    this.active=false;
  }
  close() {this.server.close();}
}
