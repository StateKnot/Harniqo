import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { NativeFault } from '../hermes/adapter.ts';

type Json=Record<string,unknown>;
export type Expert={
  port:number; userId:number; username:string; password:string;
  agentId:string; provider:string; model:string;
};
type TurnObserver={
  sending:(cancel:()=>void)=>void;
  confirmed:()=>void;
};
type SocketFactory=(url:string)=>WebSocket;
const identifier=/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/u;
const invalid=()=>Error('octop_invalid_response');
function record(value:unknown):Json {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw invalid();
  return value as Json;
}
function list(value:unknown) {
  if (!Array.isArray(value)) throw invalid();
  return value.map(record);
}
function modelMismatch():never {
  throw new NativeFault('model_mismatch','octop_model_mismatch');
}
function denied():never {
  throw new NativeFault('native_authorization','octop_authorization_failed');
}
function requireId(value:unknown):string {
  if (typeof value!=='string' || !identifier.test(value)) throw invalid();
  return value;
}
function text(message:Json) {
  const blocks=list(message.content);
  for (const b of blocks) {
    if (message.role==='assistant' && b.type==='thinking') continue;
    if (b.type!=='text' || typeof b.text!=='string') throw Error('octop_unsupported_content');
  }
  return blocks.filter(b=>b.type==='text').map(b=>b.text).join('');
}
type Line={role:'user'|'assistant';text:string};
function cursor(lines:Line[]) {
  return createHash('sha256').update(JSON.stringify(lines)).digest('hex');
}
export const emptyThread=cursor([]);
export const promptDigest=(input:string)=>createHash('sha256').update(input.trim()).digest('hex');
function answerFor(after:Line[],expected:string,prompt:string,model:string) {
  const request=after.at(-2),answer=after.at(-1);
  if (cursor(after.slice(0,-2))!==expected || request?.role!=='user' || promptDigest(request.text)!==prompt
      || answer?.role!=='assistant' || !answer.text.trim() || !answer.text.isWellFormed()
      || answer.text.includes('\0') || Buffer.byteLength(answer.text)>262144) throw Error('octop_reply_unconfirmed');
  return {output:answer.text,model,cursor:cursor(after)};
}

// Octop 1.0.3b1 dashboard API. The private credential and WS token stay
// inside the dedicated runner. No as_user overrides, shared agents or teams.
export class OctopService {
  readonly #expert:Readonly<Expert>;
  readonly #base:string;
  readonly #prefix:string;
  readonly #socket:SocketFactory;
  #login:{token:string;expires:number}|undefined;
  constructor(expert:Expert,socket:SocketFactory=url=>new WebSocket(url)) {
    if (!Number.isSafeInteger(expert.port) || expert.port<10000 || expert.port>10100 || expert.port===10023
      || !Number.isSafeInteger(expert.userId) || expert.userId<1
      || typeof expert.password!=='string' || !expert.password || expert.password.length>4096
      || typeof expert.username!=='string' || !expert.username.trim() || expert.username.length>256) {
      throw Error('octop_invalid_binding');
    }
    requireId(expert.provider);
    requireId(expert.model);
    this.#expert=Object.freeze({...expert});
    this.#base='http://127.0.0.1:'+expert.port+'/api';
    this.#prefix='/agents/'+requireId(expert.agentId);
    this.#socket=socket;
  }
  get identity() {
    const {port,userId,username,agentId,provider,model}=this.#expert;
    return {port,userId,username,agentId,provider,model};
  }
  async healthy(signal:AbortSignal) {
    await this.#authorize(signal);
    return true;
  }
  async #api(path:string,signal:AbortSignal,token?:string,body?:Json,status=200) {
    const response=await fetch(this.#base+path,{method:body?'POST':'GET',redirect:'error',signal,
      headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
      ...(body?{body:JSON.stringify(body)}:{})}).catch(()=>{throw Error('octop_unavailable');});
    if (response.status!==status || !response.body) {
      await response.body?.cancel();
      if (response.status===401 || response.status===403) {
        if (this.#login?.token===token) this.#login=undefined;
        denied();
      }
      if (response.status===404 && path.includes('/threads/')) throw Error('octop_thread_missing');
      throw Error('octop_request_failed');
    }
    let size=0;
    const chunks:Uint8Array[]=[];
    for await (const bytes of response.body) {
      size+=bytes.length;
      if (size>4*1024*1024) throw invalid();
      chunks.push(bytes);
    }
    try {return record(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));}
    catch {throw invalid();}
  }
  async #access(signal:AbortSignal) {
    // Readiness polls should not repeatedly submit the native password.
    if (this.#login && Date.now()<this.#login.expires) return this.#login.token;
    const {username,password,userId}=this.#expert;
    const login=await this.#api('/auth/login',signal,undefined,{username,password});
    const token=login.access_token;
    if (typeof token!=='string' || !/^[A-Za-z0-9_.-]{1,8192}$/u.test(token)
      || record(login.user).id!==userId) denied();
    if (typeof login.expires_in==='number' && Number.isSafeInteger(login.expires_in) && login.expires_in>15) {
      this.#login={token,expires:Date.now()+Math.min(login.expires_in-15,60)*1000};
    }
    return token;
  }
  async #authorize(signal:AbortSignal) {
    const {username,userId,agentId,provider,model}=this.#expert;
    const token=await this.#access(signal);
    const me=await this.#api('/auth/me',signal,token);
    if (me.id!==userId || me.username!==username) denied();
    const agent=await this.#api(this.#prefix,signal,token);
    if (agent.agent_id!==agentId || agent.user_id!==userId || agent.is_owner!==true
      || agent.kind!=='expert' || agent.is_shared!==false) denied();
    if (agent.default_model!==provider+'/'+model) modelMismatch();
    if (agent.bootstrap_pending!==false || [agent.skill_package_ids,agent.knowledge_base_ids,agent.mcp_servers]
      .some(ids=>!Array.isArray(ids) || ids.length)) throw Error('octop_unsupported_profile');
    const settings=await this.#api(this.#prefix+'/tool-settings',signal,token);
    for (const tool of list(settings.tools)) {
      if (tool.enabled===false || (tool.source==='builtin' && tool.disableable===false)) continue;
      throw Error('octop_unsupported_tool');
    }
    return token;
  }
  // POST resets the dashboard's current thread. Only provisioning may call it.
  async provision(signal:AbortSignal) {
    const token=await this.#authorize(signal);
    const created=await this.#api(this.#prefix+'/threads',signal,token,{},201);
    const thread=requireId(created.thread_id);
    const lines=await this.#history(thread,token,signal);
    if (lines.length) throw Error('octop_nonempty_thread');
    return thread;
  }
  async #history(thread:string,token:string,signal:AbortSignal,afterLength?:number):Promise<Line[]> {
    const path=this.#prefix+'/threads/'+requireId(thread)+'/history?limit=200';
    const lines:Line[]=[];
    const seen=new Set<string>();
    let suffix='';
    for (;;) {
      const page=await this.#api(path+suffix,signal,token);
      if (page.thread_id!==thread || typeof page.has_more!=='boolean') throw invalid();
      // A done frame can precede the REST projection and idle flag. Only
      // observe the same thread again. Never retry the WS command.
      if (page.history_loading===true || (afterLength!==undefined && !suffix && page.turn_active===true && page.hitl_pending==null)) {
        await delay(300,undefined,{signal});
        continue;
      }
      if (page.history_loading!==false || page.turn_active!==false || page.hitl_pending!=null) {
        throw Error('octop_thread_not_idle');
      }
      const rows=list(page.messages).map((m):Line=>{
        if (m.role!=='assistant' && m.role!=='user') throw Error('octop_unsupported_role');
        return {role:m.role,text:text(m)};
      });
      lines.unshift(...rows);
      if (!page.has_more) {
        if (afterLength===undefined || lines.length>afterLength+1) return lines;
        lines.length=0;
        suffix='';
        seen.clear();
        await delay(300,undefined,{signal});
        continue;
      }
      const key=page.next_cursor;
      if (typeof key!=='string' || !key || key.length>2048 || seen.has(key) || seen.size>=49) throw invalid();
      seen.add(key);
      suffix='&cursor='+encodeURIComponent(key);
    }
  }
  async checkpoint(thread:string,signal:AbortSignal) {
    const token=await this.#authorize(signal);
    return cursor(await this.#history(thread,token,signal));
  }
  // Called only with a durable model-checked completion receipt. History alone
  // has no trustworthy model identity and must not establish success.
  async recoverReply(thread:string,expected:string,prompt:string,signal:AbortSignal) {
    const lines=await this.#history(thread,await this.#authorize(signal),signal);
    return answerFor(lines,expected,prompt,this.#expert.model);
  }
  async command(thread:string,expected:string,input:string,signal:AbortSignal,observer?:TurnObserver) {
    if (!input.trim() || !input.isWellFormed() || input.includes('\0') || Buffer.byteLength(input)>65536) throw invalid();
    const token=await this.#authorize(signal);
    const before=await this.#history(thread,token,signal);
    if (cursor(before)!==expected) throw Error('octop_history_changed');
    const {provider,model}=this.#expert;
    await this.#exchange(token,thread,{type:'user_turn',thread_id:thread,text:input,
      default_model:provider+'/'+model,skills:[],mcp_servers:[],knowledge_base_ids:[],
      conversation_mode:'ask',reasoning_mode:'disabled'},signal,observer);
    const after=await this.#history(thread,token,AbortSignal.any([signal,AbortSignal.timeout(8000)]),before.length);
    return answerFor(after,expected,promptDigest(input),model);
  }
  async #exchange(token:string,thread:string,body:Json,signal:AbortSignal,observer?:TurnObserver) {
    signal.throwIfAborted();
    const url=this.#base.replace(/^http:/u,'ws:')+this.#prefix+'/chat/ws?token='+encodeURIComponent(token);
    // The service requires a query token. Never surface the socket URL or a native error body.
    let ws:WebSocket;
    try {ws=this.#socket(url);} catch {throw Error('octop_socket_unavailable');}
    const cleanup=new AbortController();
    const options={signal:cleanup.signal};
    try {
      await new Promise<void>((resolve,reject)=>{
        let sent=false,observed=false,total=0;
        const lost=()=>{
          cleanup.abort();
          reject(Error(sent?'octop_turn_unconfirmed':'octop_socket_unavailable'));
        };
        signal.addEventListener('abort',lost,options);
        ws.addEventListener('error',lost,options);
        ws.addEventListener('close',lost,options);
        ws.addEventListener('open',()=>{
          try {ws.send(JSON.stringify({type:'subscribe',thread_id:thread}));}
          catch {lost();}
        },options);
        ws.addEventListener('message',event=>{
          try {
            if (typeof event.data!=='string' || (total+=Buffer.byteLength(event.data))>16*1024*1024) throw invalid();
            const frame=record(JSON.parse(event.data));
            if ((frame.thread_id!==undefined && frame.thread_id!==thread)
              || (frame.agent_id!==undefined && frame.agent_id!==this.#expert.agentId)) throw invalid();
            if (frame.type==='error') throw Error('octop_turn_failed');
            if (!sent) {
              if (frame.type!=='turn_status' || frame.thread_id!==thread || frame.active!==false) {
                throw Error('octop_thread_not_idle');
              }
              signal.throwIfAborted();
              observer?.sending(()=>ws.send(JSON.stringify({type:'cancel',thread_id:thread})));
              sent=true;
              ws.send(JSON.stringify(body));
              return;
            }
            if (verifyModel(frame,this.#expert.model)) observed=true;
            if (frame.type==='done' || frame.type==='turn.ended') {
              if (!observed) throw Error('octop_missing_model');
              observer?.confirmed();
              cleanup.abort();
              resolve();
            }
          } catch (error) {
            cleanup.abort();
            reject(error instanceof NativeFault?error:Error('octop_turn_unconfirmed'));
          }
        },options);
      });
    } finally {
      cleanup.abort();
      ws.close();
    }
  }
}

function verifyModel(frame:Json,expected:string) {
  let found=false;
  const queue:unknown[]=[frame];
  while (queue.length) {
    const node=queue.pop();
    if (!node || typeof node!=='object') continue;
    const meta=(node as Json).response_metadata;
    if (meta && typeof meta==='object') {
      const model=(meta as Json).model_name || (meta as Json).model;
      if (model) {
        if (model!==expected) modelMismatch();
        found=true;
      }
    }
    for (const child of Object.values(node)) if (child && typeof child==='object') queue.push(child);
  }
  return found;
}
