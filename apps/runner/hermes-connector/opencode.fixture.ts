import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { Json, Scope } from '../../../packages/adapters/opencode/server.ts';

export class OpenCodeFixture {
  readonly password=randomUUID();
  readonly id='ses_'+randomBytes(13).toString('hex');
  readonly model='fixture-model';
  readonly messages:{info:Json;parts:Json[]}[]=[];
  readonly prompts:Json[]=[];
  version='1.19.5';
  session?:Json;
  active=false;
  authDisabled=false;
  lose=false;
  creates=0;
  aborts=0;
  readonly server=createServer(async (req,res)=>{
    const reply=(data:unknown,code=200)=>{
      res.writeHead(code,{'Content-Type':'application/json'});
      res.end(JSON.stringify(data));
    };
    if (!this.authDisabled && req.headers.authorization!=='Basic '+Buffer.from('opencode:'+this.password).toString('base64')) {
      return reply({reason:'unauthorized'},401);
    }
    let raw='';
    for await (const chunk of req) raw+=chunk;
    const body=JSON.parse(raw || '{}');
    const path='/session/'+this.id;
    switch (req.method+' '+req.url) {
      case 'GET /global/health':return reply({healthy:true,version:this.version});
      case 'GET /project/current':return reply({id:'global',worktree:'/'});
      case 'POST /session':
        this.creates++;
        this.session={...body,id:this.id,projectID:'global',directory:'/data/workspace',time:{created:Date.now()}};
        return reply(this.session);
      case 'GET '+path:return this.session?reply(this.session):reply({},404);
      case 'GET /session/status':return reply(this.active?{[this.id]:{type:'busy'}}:{});
      case 'GET '+path+'/message?limit=100':return reply(this.messages);
      case 'POST '+path+'/prompt_async':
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
  finish(text:string,total:number,modelID=this.model) {
    const messageID='msg_'+randomBytes(13).toString('hex'),sessionID=this.id;
    this.messages.push({info:{id:messageID,sessionID,role:'assistant',parentID:this.prompts.at(-1)?.messageID,
      agent:'build',providerID:'harniqo',modelID,path:{cwd:'/data/workspace'},time:{completed:Date.now()},
      tokens:{total},finish:'stop'},parts:[{messageID,sessionID,type:'reasoning',text:'never-send'},
        {messageID,sessionID,type:'text',text}]});
    this.active=false;
  }
  close() {this.server.close();}
}
