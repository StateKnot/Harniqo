import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { messageKey, type OctopMeter } from './usage.ts';
import { writeParameters } from './approvals.ts';
import { NativeFault } from '../hermes/adapter.ts';

type Json=Record<string,unknown>;
export type Expert={
  port:number; userId:number; username:string; password:string;
  agentId:string; provider:string; model:string; outputApproval?:true;
};
type TurnObserver={
  sending:(cancel:()=>void)=>void;
  confirmed:()=>void;
  meter:OctopMeter;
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
export class Pause extends Error {
  readonly request:unknown;
  constructor(value:unknown) {super('octop_waiting');this.request=value;}
}
function text(message:Json) {
  const blocks=list(message.content);
  for (const b of blocks) {
    if (message.role==='assistant' && b.type==='thinking') continue;
    if (b.type!=='text' || typeof b.text!=='string') throw Error('octop_unsupported_content');
  }
  return blocks.filter(b=>b.type==='text').map(b=>b.text).join('');
}
type Line={role:'user'|'assistant'|'internal';text:string;writes?:string[];call?:string};
function line(message:Json,files:boolean):Line {
  const role=message.role;
  const identity=role==='assistant'?{call:messageKey(message.id)}:{};
  // Octop may project an additional reasoning-only row after the pending
  // tool call. Bind it to the history digest without treating it as a reply.
  const assistant=files && role==='assistant'?list(message.content):[];
  if (files && (role==='tool' || assistant.some(b=>b.type==='tool_use')
    || (assistant.length>0 && assistant.every(b=>b.type==='thinking')))) {
    const blocks=list(message.content);
    if (!blocks.length) throw invalid();
    for (const block of blocks) {
      if (role==='assistant' && (block.type==='text' || block.type==='thinking')) continue;
      if (block.type!==(role==='tool'?'tool_result':'tool_use') || !['read_file','write_file'].includes(String(block.name))) {
        throw new NativeFault('file_boundary','octop_unsupported_tool');
      }
    }
    const writes=blocks.filter(b=>b.type==='tool_use' && b.name==='write_file').map(b=>writeParameters(b.input));
    return {role:'internal',text:cursorHash(JSON.stringify([role,blocks])),writes,...identity};
  }
  if (role!=='assistant' && role!=='user') throw Error('octop_unsupported_role');
  return {role,text:text(message),...identity};
}
const cursorHash=(s:string)=>createHash('sha256').update(s).digest('hex');
function matchRequest(lines:Line[],expected:string,prompt:string) {
  const index=lines.findLastIndex(l=>l.role==='user');
  if (index<0 || cursor(lines.slice(0,index))!==expected || promptDigest(lines[index]!.text)!==prompt
    || lines.slice(index+1).some(l=>l.role!=='internal')) throw Error('octop_reply_unconfirmed');
  return index;
}
function cursor(lines:Line[]) {
  return createHash('sha256').update(JSON.stringify(lines,(key,value)=>key==='call'?undefined:value)).digest('hex');
}
export const emptyThread=cursor([]);
// Octop 1.0.3b1 _turn_plain_text uses Python str.strip() before building
// the user message. Preserve internal spacing and the original idempotency hash.
function dashboardText(input:string) {
  const space=/[\p{White_Space}\u001c-\u001f]/u;
  let start=0,end=input.length;
  while (start<end && space.test(input[start]!)) start++;
  while (end>start && space.test(input[end-1]!)) end--;
  return input.slice(start,end);
}
export const promptDigest=(input:string)=>cursorHash(dashboardText(input));
function answerFor(after:Line[],expected:string,prompt:string,model:string,token:string) {
  const answer=after.at(-1);
  const index=matchRequest(after.slice(0,-1),expected,prompt);
  if (answer?.role!=='assistant' || !answer.text.trim() || !answer.text.isWellFormed()
      || answer.text.includes('\0') || Buffer.byteLength(answer.text)>262144) throw Error('octop_reply_unconfirmed');
  if (answer.text.includes(token)) denied();
  const prior=new Set(after.slice(0,index).map(l=>l.call));
  const turn=after.slice(index);
  const writes=turn.flatMap(l=>l.writes??[]);
  const calls=turn.flatMap(l=>l.call===undefined?[]:[prior.has(l.call)?'':l.call]);
  return {output:answer.text,model,cursor:cursor(after),writes,calls};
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
    return {port,userId,username,agentId,provider,model,...(this.#expert.outputApproval?{outputApproval:true}:{})};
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
  async #authorize(signal:AbortSignal,existingToken?:string) {
    const {username,userId,agentId,provider,model}=this.#expert;
    const token=existingToken??await this.#access(signal);
    const me=await this.#api('/auth/me',signal,token);
    if (me.id!==userId || me.username!==username) denied();
    const agent=await this.#api(this.#prefix,signal,token);
    if (agent.agent_id!==agentId || agent.user_id!==userId || agent.is_owner!==true
      || agent.kind!=='expert' || agent.is_shared!==false) denied();
    if (agent.default_model!==provider+'/'+model) modelMismatch();
    if (agent.bootstrap_pending!==false || [agent.skill_package_ids,agent.knowledge_base_ids,agent.mcp_servers]
      .some(ids=>!Array.isArray(ids) || ids.length)) throw Error('octop_unsupported_profile');
    const settings=await this.#api(this.#prefix+'/tool-settings',signal,token);
    const tools=list(settings.tools);
    if (this.#expert.outputApproval) {
      const policy=await this.#api('/settings/hitl',signal,token);
      if (policy.enabled!==true || policy.show_approval_ui!==true
        || !['read_file','write_file'].every(name=>tools.some(t=>t.source==='builtin' && t.name===name && t.enabled===true))) {
        throw new NativeFault('file_boundary','octop_approval_unavailable');
      }
    }
    for (const tool of tools) {
      if (this.#expert.outputApproval && tool.source==='builtin' && tool.name==='write_file') continue;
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
  async #history(thread:string,token:string,signal:AbortSignal,afterLength?:number,paused?:(value:unknown)=>void):Promise<Line[]> {
    const path=this.#prefix+'/threads/'+requireId(thread)+'/history?limit=200';
    const lines:Line[]=[];
    const seen=new Set<string>();
    let suffix='',offset=0;
    for (;;) {
      const page=await this.#api(path+suffix,signal,token);
      if (page.thread_id!==thread || typeof page.has_more!=='boolean') throw invalid();
      // A done frame can precede the REST projection and idle flag. Only
      // observe the same thread again. Never retry the WS command.
      if (page.history_loading===true || ((paused || afterLength!==undefined) && !suffix && page.turn_active===true && (paused || page.hitl_pending==null))) {
        await delay(300,undefined,{signal});
        continue;
      }
      if (page.history_loading!==false || page.turn_active!==false || (paused?page.hitl_pending==null:page.hitl_pending!=null)) {
        throw Error('octop_thread_not_idle');
      }
      if (!suffix) paused?.(page.hitl_pending);
      const rows=list(page.messages).map(m=>line(m,!!this.#expert.outputApproval));
      if (rows.length>200 || (suffix && !rows.length) ||
        (offset && (page.offset!==offset || page.limit!==200 || page.next_cursor!==null))) throw invalid();
      lines.unshift(...rows);
      if (!page.has_more) {
        if (afterLength===undefined || lines.length>afterLength+1) {
          // Ownership, model or tool policy may have changed during paging or backfill.
          await this.#authorize(signal,token);
          return lines;
        }
        offset=0;
        lines.length=0;
        suffix='';
        seen.clear();
        await delay(300,undefined,{signal});
        continue;
      }
      if (seen.size>=49) throw invalid();
      const key=page.next_cursor;
      if (key===null) {
        // 1.0.3b1 projected history uses newest-first offsets. Archived
        // history uses opaque cursors. Never switch modes partway through.
        if ((suffix && !offset) || page.offset!==offset || page.limit!==200 || rows.length!==200) throw invalid();
        offset+=rows.length;
        suffix='&offset='+offset;
      } else {
        if (typeof key!=='string' || !key || key.length>2048) throw invalid();
        suffix='&cursor='+encodeURIComponent(key);
      }
      if (seen.has(suffix)) throw invalid();
      seen.add(suffix);
    }
  }
  async checkpoint(thread:string,signal:AbortSignal) {
    const token=await this.#authorize(signal);
    return cursor(await this.#history(thread,token,signal));
  }
  // Called only with a durable model-checked completion receipt. History alone
  // has no trustworthy model identity and must not establish success.
  async recoverReply(thread:string,expected:string,prompt:string,signal:AbortSignal) {
    const token=await this.#authorize(signal);
    const lines=await this.#history(thread,token,signal);
    return answerFor(lines,expected,prompt,this.#expert.model,token);
  }
  async command(thread:string,expected:string,input:string,signal:AbortSignal,observer?:TurnObserver) {
    if (!input.trim() || !input.isWellFormed() || input.includes('\0') || Buffer.byteLength(input)>65536) throw invalid();
    const text=dashboardText(input);
    if (!text) throw invalid();
    const token=await this.#authorize(signal);
    const before=await this.#history(thread,token,signal);
    if (cursor(before)!==expected) throw Error('octop_history_changed');
    const {provider,model}=this.#expert;
    await this.#exchange(token,thread,{type:'user_turn',thread_id:thread,text,
      default_model:provider+'/'+model,skills:[],mcp_servers:[],knowledge_base_ids:[],
      ...(this.#expert.outputApproval?{conversation_mode:'craft',hitl_policy:{mode:'ask',tools:[]}}:{conversation_mode:'ask'}),
      reasoning_mode:'disabled'},signal,before.filter(l=>l.role==='user').length+1,observer);
    const readback=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
    const after=await this.#history(thread,token,readback,before.length);
    return answerFor(after,expected,promptDigest(input),model,token);
  }
  async pending(thread:string,expected:string,prompt:string,signal:AbortSignal) {
    if (!this.#expert.outputApproval) throw invalid();
    const token=await this.#authorize(signal);
    let request:unknown;
    const lines=await this.#history(thread,token,signal,undefined,value=>{request=value;});
    const turn=lines.slice(matchRequest(lines,expected,prompt));
    return {request,writes:turn.flatMap(l=>l.writes??[])};
  }
  async resume(thread:string,id:string,decision:'allow'|'deny',signal:AbortSignal,meter:OctopMeter,accepted:()=>void,confirmed:()=>void) {
    if (!this.#expert.outputApproval || !this.#login) throw invalid();
    signal.throwIfAborted();
    const response=await fetch(this.#base+this.#prefix+'/chat/hitl/resume',{
      method:'POST',redirect:'error',signal,headers:{'Content-Type':'application/json',Authorization:'Bearer '+this.#login.token},
      body:JSON.stringify({thread_id:thread,pending_id:id,hitl_policy:{mode:'ask',tools:[]},
        decisions:[decision==='allow'?{type:'approve'}:{type:'reject',message:'User denied this write.'}]})
    });
    if (response.status!==200 || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel();
      throw invalid();
    }
    let observed=false;
    for await (const frame of frames(response.body)) {
      if (frame.type==='error' || !frame.type || frame.team_member_continuing
        || (frame.thread_id!==undefined && frame.thread_id!==thread)
        || (frame.agent_id!==undefined && frame.agent_id!==this.#expert.agentId)) throw invalid();
      if (observeModel(frame,this.#expert.model,meter) && !observed) {observed=true;accepted();}
      if (frame.type==='hitl_required' && observed) throw new Pause(frame.request);
      if (frame.type==='done') {
        if (!observed || frame.hitl_paused) throw invalid();
        confirmed();
        return;
      }
    }
    throw Error('octop_resume_unconfirmed');
  }
  async #exchange(token:string,thread:string,body:Json,signal:AbortSignal,turn:number,observer?:TurnObserver) {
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
            if (observeModel(frame,this.#expert.model,observer?.meter,{turn,text:body.text})) observed=true;
            if (frame.type==='hitl_required' && observed && this.#expert.outputApproval) throw new Pause(frame.request);
            if (frame.type==='done' || frame.type==='turn.ended') {
              if (frame.hitl_paused || !observed) throw Error('octop_missing_model');
              observer?.confirmed();
              cleanup.abort();
              resolve();
            }
          } catch (error) {
            cleanup.abort();
            reject(error instanceof NativeFault || error instanceof Pause?error:Error('octop_turn_unconfirmed'));
          }
        },options);
      });
    } finally {
      cleanup.abort();
      ws.close();
    }
  }
}

async function* frames(stream:ReadableStream<Uint8Array>) {
  const decoder=new TextDecoder('utf8',{fatal:true});
  let bytes=0,buffer='';
  for await (const chunk of stream) {
    if ((bytes+=chunk.length)>16*1024*1024) throw invalid();
    buffer+=decoder.decode(chunk,{stream:true});
    let end;
    while ((end=buffer.indexOf('\n\n'))!==-1) {
      const event=buffer.slice(0,end);
      buffer=buffer.slice(end+2);
      if (!event.startsWith('event: chunk\ndata: ')) throw invalid();
      yield record(JSON.parse(event.slice('event: chunk\ndata: '.length)));
    }
  }
}
// Only native assistant messages and direct update metadata can attest a model.
// Tool payloads and arbitrary nested data are not execution receipts.
function observeModel(frame:Json,expected:string,meter?:OctopMeter,request?:{turn:number;text:unknown}) {
  if (frame.type==='usage' && frame.model && frame.model!==expected) modelMismatch();
  const snapshot=frame.type==='state_snapshot';
  const update=frame.type==='state_update' || frame.type==='updates';
  if (!snapshot && !update) {
    meter?.observe(frame,expected,[]);
    return false;
  }
  const data=frame.data??frame.values;
  const body=data && typeof data==='object' && !Array.isArray(data)?data as Json:{};
  const raw=Array.isArray(data)?data:body.messages;
  const messages=raw!=null?list(Array.isArray(raw)?raw:[raw]):[];
  const human=(m:Json)=>['human','user'].includes(String(m.role??m.type));
  const last=messages.findLastIndex(human);
  const assistants=messages.slice(last+1).filter(m=>['ai','assistant'].includes(String(m.role??m.type)));
  // A snapshot can precede the new user message or replay the pre-approval
  // response. Resume requires fresh update metadata from the SSE stream.
  if (snapshot) {
    if (last<0) return false;
    const content=messages[last]!.content;
    const prompt=Array.isArray(content)?text({role:'user',content}):content;
    if (request && (messages.filter(human).length!==request.turn || prompt!==request.text)) return false;
  }
  meter?.observe(frame,expected,assistants);
  let found=false;
  for (const node of update?[frame,body,...assistants]:assistants) {
    if (node.response_metadata==null) continue;
    const meta=record(node.response_metadata);
    for (const model of [meta.model_name,meta.model]) {
      if (model==null || model==='') continue;
      if (model!==expected) modelMismatch();
      found=true;
    }
  }
  return found && (!snapshot || !!request);
}
