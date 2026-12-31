import {createHash} from 'node:crypto';
import {isPluginHarness,type PluginId} from '../../client/harness-id.ts';

// A manifest is data. It cannot name an executable, origin, credential or local file.
export type Manifest = {
  schema:1; id:PluginId; version:string; path:string; health:string;
  protocol:'json'|'process'|'ag-ui'|'dify-stream'|'oao'|'trueforge'|'langgraph'|'letta';
  agentVersionId?:string; wait?:true; assistant?:string; body?:unknown; result?:string; auth?:'bearer'|'x-api-key';
};
type RecordValue=Record<string,unknown>;
const record=(v:unknown):v is RecordValue=>!!v && typeof v==='object' && !Array.isArray(v);
const endpoint=(s:unknown)=>typeof s==='string' && s.length<=256 && s.startsWith('/') && !s.includes('//')
  && (s==='/' || s.slice(1).replace(/\/$/u,'').split('/').every(part=>/^[A-Za-z0-9_~-]+(?:\.[A-Za-z0-9_-]+)*$/u.test(part)));
const reserved=new Set(['__proto__','prototype','constructor']);
const invalid=():never=>{throw Error('invalid_plugin_manifest');};
function template(v:unknown,vars:RecordValue,depth=0):unknown {
  if (depth>12) invalid();
  if (typeof v==='string' && v.startsWith('$')) {
    if (!Object.hasOwn(vars,v)) invalid();
    return vars[v];
  }
  if (Array.isArray(v)) return v.map(x=>template(x,vars,depth+1));
  if (!record(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k,x])=>{
    if (reserved.has(k) || !/^[a-zA-Z0-9_-]{1,64}$/u.test(k)) invalid();
    return [k,template(x,vars,depth+1)];
  }));
}
export function parseManifest(v:unknown):Manifest {
  if (!record(v) || v.schema!==1 || !isPluginHarness(v.id) || typeof v.version!=='string'
    || !/^[0-9]+\.[0-9]+\.[0-9]+$/u.test(v.version) || !endpoint(v.path) || !endpoint(v.health)
    || !['json','process','ag-ui','dify-stream','oao','trueforge','langgraph','letta'].includes(String(v.protocol)) || typeof v.protocol!=='string'
    || (v.auth!==undefined && v.auth!=='bearer' && v.auth!=='x-api-key')
    || Buffer.byteLength(JSON.stringify(v))>8192) return invalid();
  const custom=v.protocol==='json';
  if (v.protocol==='process' && (v.path!=='/turns' || v.health!=='/health' || v.auth==='x-api-key')) invalid();
  if (v.protocol==='langgraph' && (typeof v.assistant!=='string' || !/^[a-zA-Z0-9_.-]{1,128}$/u.test(v.assistant))) invalid();
  if (v.wait!==undefined && (!custom || v.wait!==true)) invalid();
  if (v.protocol==='oao' && (typeof v.path!=='string' || !/^\/v1\/projects\/[a-zA-Z0-9-]+\/sessions$/u.test(v.path)
    || typeof v.agentVersionId!=='string' || !/^(?:REPLACE|[a-f0-9-]{36})$/u.test(v.agentVersionId))) invalid();
  const keys=[...(v.protocol==='oao'?['agentVersionId']:[]),'wait',...(v.protocol==='langgraph'?['assistant']:[]),'id','version','schema','health','path','protocol','auth',...(custom?['body','result']:[])];
  if (Object.keys(v).some(k=>!keys.includes(k))) invalid();
  if (custom) {
    if (!record(v.body) || !JSON.stringify(v.body).includes('"$prompt"') || typeof v.result!=='string'
      || !/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+){0,11}$/u.test(v.result)
      || v.result.split('.').some(k=>reserved.has(k))) invalid();
    template(v.body,{$prompt:'',$session:'',$run:''});
  }
  return structuredClone(v) as Manifest;
}

export function payload(m:Manifest,text:string,session:string,run:string) {
  switch(m.protocol) {
    case 'process': return {driver:m.id.slice('plugin-'.length),prompt:text,session,run};
    case 'json': return template(m.body,{$prompt:text,$session:session,$run:run});
    case 'ag-ui': return {threadId:session,runId:run,state:{},context:[],tools:[],forwardedProps:{},
      messages:[{id:run,role:'user',content:text}]};
    case 'oao': return {initialMessage:text,agentVersionId:m.agentVersionId};
    case 'trueforge': return {input:[{content:text,type:'user.message'}],stream:true};
    case 'dify-stream': return {inputs:{},query:text,user:session,response_mode:'streaming'};
    case 'letta': return {messages:[{role:'user',content:text}]};
    case 'langgraph': return {input:{messages:[{role:'user',content:text}]},assistant_id:m.assistant};
  }
}

const malformed=():never=>{throw Error('invalid_plugin_response');};

// Matches the existing SQLite idempotency check. No prompt is needed to
// verify a response after the connector has restarted.
export function turnDigest(session:string,text:string) {
  return createHash('sha256').update(JSON.stringify(['plugin:'+session,text])).digest('hex');
}

// Usage is optional. Never derive counts from reply text, or treat a
// missing component of a provider receipt as zero.
export function processTokens(value:unknown) {
  if(!record(value)||Object.keys(value).length!==3) return;
  const {input,output,total}=value;
  const positive=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0;
  if(positive(input)&&positive(output)&&positive(total)&&input+output===total) return {input,output,total};
}

export type ProcessResult={output:string|null;tokens?:NonNullable<ReturnType<typeof processTokens>>};

export function processResult(m:Manifest,body:string,run:string,session:string,digest:string):ProcessResult {
  const v:unknown=JSON.parse(body);
  if (m.protocol!=='process' || !record(v) || v.driver!==m.id.slice('plugin-'.length)
    || v.run!==run || v.session!==session || v.digest!==digest) return malformed();
  if (v.status==='failed' && !Object.hasOwn(v,'output')) return {output:null};
  if (v.status!=='completed' || typeof v.output!=='string' || !v.output.trim()) return malformed();
  const tokens=processTokens(v.tokens);
  return {output:v.output,...(tokens && {tokens})};
}

export function processReceipt(m:Manifest,body:string,run:string,session:string,digest:string):string|null {
  return processResult(m,body,run,session,digest).output;
}

export function streamsText(m:Manifest) {
  return m.protocol==='trueforge' || m.protocol==='ag-ui' || m.protocol==='dify-stream';
}

// Preserve SSE line and event boundaries independently of UTF-8 transport chunks.
// Only assistant text goes into previews. A stream is final only after the native
// completion markers have been checked and the response has ended.
export function answerStream(m:Manifest,run:string,session:string,onText?:(delta:string)=>void) {
  if (!streamsText(m)) return malformed();
  let text='',done=false,started=false,active:string|undefined;
  let workflow:string|undefined,finished=false;
  let tail='';
  const fields:string[]=[];
  function append(delta:string) {
    if (!delta) return;
    if (!delta.isWellFormed() || delta.includes('\0')) malformed();
    text+=delta;
    onText?.(delta);
  }
  function dispatch() {
    const data=fields.join('\n');
    fields.length=0;
    if (!data || data==='[DONE]') return;
    const e=JSON.parse(data);
    if (!record(e)) malformed();
    // Dify Chatflow can finish the workflow after closing the message.
    if (m.protocol==='dify-stream' && e.event==='workflow_finished') {
      if (!workflow || workflow!==e.workflow_run_id || finished || e.data?.status!=='succeeded') malformed();
      finished=true;
      return;
    }
    if (done) malformed();
    if (m.protocol==='trueforge') {
      if (e.type==='turn.created') {
        if (started) malformed();
        started=true;
      } else if (e.type==='model.message.delta' && e.thread_id==='main') {
        if (!started) malformed();
        // TrueForge also sends reasoning-only and metadata-only deltas.
        // Only the explicit content field can contribute to the answer.
        if (e.content != null) {
          if (typeof e.content!=='string') malformed();
          append(e.content);
        }
      } else if (e.type==='turn.done') {
        if (!started || e.state?.status!=='done') malformed();
        done=true;
      }
    } else if (m.protocol==='ag-ui') {
      if (e.type==='RUN_STARTED' || e.type==='RUN_FINISHED') {
        if (e.runId!==run || e.threadId!==session || (e.type==='RUN_STARTED')===started) malformed();
        started=true; done=e.type==='RUN_FINISHED';
      } else if (e.type==='TEXT_MESSAGE_START') {
        if (!started || active || typeof e.messageId!=='string' || (e.role!==undefined && e.role!=='assistant')) malformed();
        active=e.messageId;
      } else if (e.type==='TEXT_MESSAGE_CONTENT') {
        if (!active || e.messageId!==active || typeof e.delta!=='string') malformed();
        append(e.delta);
      } else if (e.type==='TEXT_MESSAGE_END') {
        if (!active || e.messageId!==active) malformed();
        active=undefined;
      } else if (e.type==='RUN_ERROR' || e.type==='INTERRUPT') malformed();
    } else if (e.event==='workflow_started') {
      if (workflow || typeof e.workflow_run_id!=='string' || !e.workflow_run_id) malformed();
      workflow=e.workflow_run_id;
    } else if (e.event==='message' || e.event==='agent_message') {
      if (typeof e.answer!=='string') malformed();
      append(e.answer);
    } else if (e.event==='message_end') done=true;
    else if (e.event==='error' || e.event==='message_replace') malformed();
  }
  function push(chunk:string) {
    let start=0;
    for(let end=chunk.indexOf('\n');end>=0;end=chunk.indexOf('\n',start)) {
      const line=(tail+chunk.slice(start,end)).replace(/\r$/u,'');
      start=end+1;
      tail='';
      if (!line) dispatch();
      else if (line.startsWith('data:')) fields.push(line.slice(5).trimStart());
    }
    tail+=chunk.slice(start);
  }
  function finish() {
    push('\n\n');
    if (!done || active || (workflow && !finished) || !text.trim()) return malformed();
    return text;
  }
  return {push,finish};
}

export function decode(m:Manifest,body:string,run:string,session:string):string {
  if (m.protocol==='process') return malformed(); // requires the stored input digest
  if (streamsText(m)) {
    const stream=answerStream(m,run,session);
    stream.push(body);
    return stream.finish();
  }
  if (m.protocol==='oao') return malformed(); // requires polling the specific run first
  let v:unknown=JSON.parse(body);
  if (m.protocol==='json') {
    for (const key of m.result!.split('.')) {
      if ((!record(v) && !Array.isArray(v)) || !Object.hasOwn(v,key)) return malformed();
      v=(v as RecordValue)[key];
    }
  } else {
    if (!record(v) || !Array.isArray(v.messages) || v.error || v.__interrupt__) return malformed();
    const message:unknown=m.protocol==='letta' ? v.messages.findLast(x=>x?.message_type==='assistant_message') : v.messages.at(-1);
    if (!record(message) || (m.protocol==='langgraph' && !['ai','assistant'].includes(String(message.type??message.role)))) return malformed();
    v=message.content;
  }
  return typeof v==='string' && v.trim() ? v : malformed();
}
