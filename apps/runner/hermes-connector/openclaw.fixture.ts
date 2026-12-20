import assert from 'node:assert/strict';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { digest, type Json } from '../../../packages/adapters/openclaw/gateway.ts';

export const token='synthetic-'+randomUUID();
export const session='agent:main:harniqo-'+randomUUID();
export const model='fixture-model';
const key=session;


export class Transcript extends EventTarget {
  messages:Json[]=[];
  runId='';
  sessionId:string=randomUUID();
  active=false;
  calls:string[]=[];
  device='';
  scopes=['operator.read','operator.write'];
  version='2026.10.8';
  lose=false;
  mismatch=false;

  create=()=>{
    queueMicrotask(()=>this.frame({type:'event',event:'connect.challenge',payload:{nonce:'fixture-nonce',ts:Date.now()}}));
    return this as unknown as WebSocket;
  };
  frame(value:Json) {
    this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(value)}));
  }
  chat(state:string,seq:number,values:Json={}) {
    this.frame({type:'event',event:'chat',payload:{state,seq,sessionKey:key,runId:this.runId,...values}});
  }
  close() { this.dispatchEvent(new Event('close')); }
  send(bytes:string) {
    const {id,method,params:p}=JSON.parse(bytes);
    this.calls.push(method);
    const response=(payload:Json)=>this.frame({type:'res',id,ok:true,payload});
    switch (method) {
      case 'connect': {
        const d=p.device;
        const raw=Buffer.from(d.publicKey,'base64url');
        const pub=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),raw]),format:'der',type:'spki'});
        const fields=['v3',d.id,'cli','cli','operator','operator.read,operator.write',d.signedAt,token,'fixture-nonce','linux',''];
        assert.equal(d.id,digest(raw));
        assert.ok(verify(null,Buffer.from(fields.join('|')),pub,Buffer.from(d.signature,'base64url')));
        assert.equal(p.auth.token,token);
        assert.deepEqual(p.scopes,['operator.read','operator.write']);
        if (this.device) assert.equal(d.id,this.device);
        this.device=d.id;
        response({type:'hello-ok',protocol:4,server:{version:this.version},auth:{scopes:this.scopes},
          features:{methods:['sessions.create','chat.send','chat.history','chat.abort']}});
        break;
      }
      case 'sessions.create':
        assert.equal(p.key,key);
        assert.equal(p.model,'harniqo/'+model);
        response({key,sessionId:this.sessionId});
        break;
      case 'chat.history':
        assert.equal(p.sessionKey,key);
        response({sessionKey:key,sessionId:this.sessionId,messages:this.messages,
          sessionInfo:{hasActiveRun:this.active,activeRunIds:this.active?[this.runId]:[]}});
        break;
      case 'chat.send':
        assert.equal(p.sessionKey,key);
        assert.equal(p.sessionId,this.sessionId);
        assert.equal(p.suppressCommandInterpretation,true);
        assert.equal(p.deliver,false);
        this.runId=p.idempotencyKey;
        this.active=true;
        this.messages.push({role:'user',content:[{type:'text',text:p.message}]});
        if (this.lose) this.close();
        else response({runId:this.mismatch?randomUUID():this.runId});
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
