import assert from 'node:assert/strict';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { digest, type Json } from '../../../packages/adapters/openclaw/gateway.ts';

export const token='synthetic-'+randomUUID();
export const session='agent:main:harniqo-'+randomUUID();
export const model='fixture-model';



export class Transcript extends EventTarget {
  expectedToken=token;
  key=session;
  messages:Json[]=[];
  pageSize=100;
  repeatOffset=false;
  readonly offsets:number[]=[];
  runId='';
  sessionId:string=randomUUID();
  active=false;
  calls:string[]=[];
  device='';
  scopes=['operator.read','operator.write'];
  version='2026.10.8';
  createDelayMs=0;
  approvals:Json[]=[];
  decisions:Json[]=[];
  loseDecision=false;
  approveOutputs=false;
  pluginId='harniqo-output';
  lose=false;
  wait:Json|undefined;
  inputs:Json[]=[];
  finish(text:string,totalTokens=10) {
    this.active=false;
    this.messages.push({role:'assistant',model,provider:'harniqo',content:text,stopReason:'stop',usage:{totalTokens}});
    this.wait={runId:this.runId,status:'ok',endedAt:Date.now(),terminalReply:{disposition:'visible',text}};
  }
  requireOutput(filename='result.txt',content='approved') {
    const attempt=this.runId.slice(4).replace(/^(.{8})(.{4})(.{4})(.{4})(.+)$/u,'$1-$2-$3-$4-$5');
    const encoded=Buffer.from(JSON.stringify([attempt,filename,'application/octet-stream',Buffer.byteLength(content),digest(content)])).toString('base64url');
    const item={id:'plugin:'+randomUUID(),approvalKind:'plugin',createdAtMs:Date.now(),expiresAtMs:Date.now()+44000,
      request:{pluginId:'harniqo-output',title:'Harniqo output',sessionKey:this.key,agentId:'main',
        description:'harniqo.output.v1 '+encoded,toolName:'harniqo_write_output',toolCallId:'call_write',allowedDecisions:['allow-once','deny']}};
    this.approvals.push(item);
    return item;
  }
  mismatch=false;
  startReceipt:Json={};

  create=()=>{
    queueMicrotask(()=>this.frame({type:'event',event:'connect.challenge',payload:{nonce:'fixture-nonce',ts:Date.now()}}));
    return this as unknown as WebSocket;
  };
  frame(value:Json) {
    this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(value)}));
  }
  chat(state:string,seq:number,values:Json={}) {
    this.frame({type:'event',event:'chat',payload:{state,seq,sessionKey:this.key,runId:this.runId,...values}});
  }
  tool(phase:string,seq:number,ts:number,data:Json={},extra:Json={}) {
    this.frame({type:'event',event:'agent',payload:{stream:'tool',sessionKey:this.key,agentId:'main',runId:this.runId,
      seq,ts,data:{phase,name:'read',toolCallId:'call_read',...data},...extra}});
  }
  close() { this.dispatchEvent(new Event('close')); }
  send(bytes:string) {
    const key=this.key;
    const {id,method,params:p}=JSON.parse(bytes);
    this.calls.push(method);
    const response=(payload:Json|Json[])=>this.frame({type:'res',id,ok:true,payload});
    switch (method) {
      case 'connect': {
        const d=p.device;
        const raw=Buffer.from(d.publicKey,'base64url');
        const pub=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),raw]),format:'der',type:'spki'});
        const scopes=['operator.read','operator.write',...(this.approveOutputs?['operator.approvals']:[])];
        const fields=['v3',d.id,'cli','cli','operator',scopes.join(','),d.signedAt,this.expectedToken,'fixture-nonce','linux',''];
        assert.equal(d.id,digest(raw));
        assert.ok(verify(null,Buffer.from(fields.join('|')),pub,Buffer.from(d.signature,'base64url')));
        assert.equal(p.auth.token,this.expectedToken);
        assert.deepEqual(p.scopes,scopes);
        assert.deepEqual(p.caps,this.approveOutputs?['tool-events','plugin-approvals']:['tool-events']);
        if (this.device) assert.equal(d.id,this.device);
        this.device=d.id;
        response({type:'hello-ok',protocol:4,server:{version:this.version},auth:{scopes:this.scopes},
          features:{methods:['sessions.create','chat.send','chat.history','chat.abort','agent.wait',...(this.approveOutputs?['tools.catalog','plugin.approval.list','plugin.approval.resolve']:[])]}});
        break;
      }
      case 'tools.catalog': {
        assert.deepEqual(p,{agentId:'main',includePlugins:true});
        const owner={source:'plugin',pluginId:this.pluginId};
        response({agentId:'main',groups:[{...owner,tools:[{...owner,id:'harniqo_write_output'}]}]});
        break;
      }
      case 'plugin.approval.list':
        assert.ok(this.approveOutputs);
        response(this.approvals);
        break;
      case 'plugin.approval.resolve':
        assert.ok(this.approveOutputs && this.approvals.some(a=>a.id===p.id));
        this.decisions.push(p);
        if (this.loseDecision) this.close();
        else {
          this.approvals=this.approvals.filter(a=>a.id!==p.id);
          response({ok:true});
        }
        break;
      case 'sessions.create':
        assert.equal(p.key,key);
        assert.equal(p.model,'harniqo/'+model);
        if (this.createDelayMs) setTimeout(()=>response({key,sessionId:this.sessionId}),this.createDelayMs);
        else response({key,sessionId:this.sessionId});
        break;
      case 'agent.wait':
        assert.deepEqual(p,{runId:this.runId,timeoutMs:0});
        response(this.wait??{runId:this.runId,status:'timeout'});
        break;
      case 'chat.history': {
        if (p.inputRunIds) assert.deepEqual(p.inputRunIds,[this.runId]);
        assert.equal(p.sessionKey,key);
        const offset=Number(p.offset??0);
        this.offsets.push(offset);
        const end=this.messages.length-offset,start=Math.max(0,end-this.pageSize);
        response({sessionKey:key,sessionId:this.sessionId,messages:this.messages.slice(start,end),hasMore:start>0,
          ...(start?{nextOffset:this.repeatOffset?1:this.messages.length-start}:{}),
          ...(p.inputRunIds?{inputReceipts:this.inputs}:{}),
          sessionInfo:{hasActiveRun:this.active,activeRunIds:this.active?[this.runId]:[]}});
        break;
      }
      case 'chat.send':
        assert.equal(p.sessionKey,key);
        assert.equal(p.sessionId,this.sessionId);
        assert.ok(!('suppressCommandInterpretation' in p));
        assert.ok(p.message.startsWith('Harniqo task\n'));
        assert.equal(p.deliver,false);
        this.runId=p.idempotencyKey;
        this.active=true;
        this.wait=undefined;
        const eventId=randomUUID();
        this.inputs=[{runId:this.runId,state:'consumed',consumedByEventId:eventId}];
        this.messages.push({role:'user',__openclaw:{idempotencyKey:this.runId+':user'},content:[{type:'text',text:p.message}]});
        if (this.lose) this.close();
        else response({runId:this.mismatch?randomUUID():this.runId,...this.startReceipt});
        break;
      case 'chat.abort':
        assert.equal(p.sessionKey,key);
        assert.equal(p.runId,this.runId);
        this.chat('aborted',8);
        this.active=false;
        response({aborted:true,runIds:[this.runId]});
        break;
      default: assert.fail(method);
    }
  }
}
