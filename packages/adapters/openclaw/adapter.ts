import { createPublicKey, createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { decideOutput, pendingOutput, prepareApprovals } from './approvals.ts';
import { HermesAdapterError } from '../hermes/adapter.ts';
import type { HermesApproval, HermesCompletedRun, HermesNativeEvent, HermesRun, HermesStartInput } from '../hermes/adapter.ts';
import { digest, Gateway, object, OPENCLAW_ATTACH_MS, type Json, type SocketFactory } from './gateway.ts';

type Binding = {
  organizationId:string; projectId:string; principalId:string; workspaceId:string;
  deploymentRevisionId:string; configurationRevisionId:string; executionTargetId:string;
  runtimeInstanceId:string; harnessReleaseId:string; platformEpoch:string; instanceGeneration:number;
};
type Options = { sensitive?:(text:string)=>boolean; binding:Binding; stateDirectory:string; origin:string; token:string; model:string;
  evidenceDirectory?:string; timeoutMs:number; outputApproval?:true; socket?:SocketFactory };
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function state(options:Options) {
  const dir=options.stateDirectory;
  const info=lstatSync(dir);
  if (realpathSync(dir)!==dir || !info.isDirectory() || info.uid!==process.getuid?.() || (info.mode & 0o077)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(options.model)
    || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs<1000 || options.timeoutMs>120000) throw Error('invalid_runtime');
  const b=options.binding;
  const scope=[b.organizationId,b.projectId,b.principalId,b.workspaceId,b.deploymentRevisionId,b.configurationRevisionId,
    b.executionTargetId,b.runtimeInstanceId,b.harnessReleaseId,b.platformEpoch];
  if (!scope.every(id=>typeof id==='string' && uuid.test(id)) || !Number.isSafeInteger(b.instanceGeneration)
    || b.instanceGeneration<1) throw Error('invalid_binding');
  const owner=digest(JSON.stringify([...scope,b.instanceGeneration,options.model,options.origin,...(options.outputApproval?['output-v1']:[])]));
  const path=join(dir,'openclaw.sqlite');
  const fresh=!existsSync(path);
  if (fresh) closeSync(openSync(path,'wx',0o600));
  const file=lstatSync(path);
  if (!file.isFile() || file.uid!==process.getuid?.() || file.nlink!==1 || (file.mode & 0o077)) throw Error('unsafe_gateway_state');
  const db=new DatabaseSync(path);
  try {
    db.exec('PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
    if (fresh) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE device(singleton INTEGER PRIMARY KEY CHECK(singleton=1),owner TEXT NOT NULL,key TEXT NOT NULL,
          session TEXT,upstream TEXT);
        CREATE TABLE turns(id TEXT PRIMARY KEY, prompt_sha TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0,
          terminal TEXT, outcome TEXT, last_seq INTEGER NOT NULL DEFAULT -1,
          preview TEXT NOT NULL DEFAULT '', truncated INTEGER NOT NULL DEFAULT 0);
        CREATE UNIQUE INDEX active ON turns((1)) WHERE outcome IS NULL;
        CREATE TABLE deltas(turn TEXT NOT NULL REFERENCES turns(id), seq INTEGER NOT NULL, delta TEXT NOT NULL, PRIMARY KEY(turn,seq));`);
      const key=generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'});
      db.prepare('INSERT INTO device(singleton,owner,key) VALUES(1,?,?)').run(owner,key);
      db.exec('COMMIT');
    }
    const row=db.prepare('SELECT owner,key FROM device WHERE singleton=1').get();
    if (row?.owner!==owner || typeof row.key!=='string') throw Error('gateway_binding_mismatch');
    // Older ledgers submitted plain text. Keep replay keyed by the caller's
    // prompt and verify history against the exact bytes sent for this turn.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name='wire_sha'").get()) {
      db.exec('ALTER TABLE turns ADD COLUMN wire_sha TEXT');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS tool_events(
      turn TEXT NOT NULL, seq INTEGER NOT NULL, call TEXT NOT NULL, name TEXT NOT NULL,
      phase TEXT NOT NULL, ts INTEGER NOT NULL, upstream INTEGER NOT NULL, error INTEGER, elapsed INTEGER,
      PRIMARY KEY(turn,seq), UNIQUE(turn,call,phase), FOREIGN KEY(turn,seq) REFERENCES deltas(turn,seq));`);
    if (options.outputApproval) prepareApprovals(db);
    return {db,key:createPrivateKey(row.key)};
  } catch (error) { db.close(); throw error; }
}

function keyFor(session:string) {
  const prefix='agent:main:harniqo-';
  if (!session.startsWith(prefix) || !uuid.test(session.slice(prefix.length))) throw Error('invalid_session');
  return session;
}
function matchesSession(value:Json,key:string,id:string) {
  return (!('sessionId' in value) || value.sessionId===id)
    && (!('sessionKey' in value) || value.sessionKey===key)
    && (!('agentId' in value) || value.agentId==='main');
}
function idle(info:Json) {
  if ('hasActiveRun' in info && info.hasActiveRun!==false) return false;
  if ('activeRunIds' in info && (!Array.isArray(info.activeRunIds) || info.activeRunIds.length)) return false;
  return info.hasActiveRun===false || Array.isArray(info.activeRunIds);
}
function text(message:Json) {
  if (typeof message.content==='string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content.map(object).map(part=>part.type==='text' && typeof part.text==='string'?part.text:'').join('');
}

const guardRejected=(message:unknown)=>typeof message==='string' && message.includes('harniqo_model_mismatch');

function matchingTurn({messages,receipt}:History,id:string,prompt:string) {
  const last=messages.findLastIndex(m=>m.role==='user');
  if (last<0 || digest(text(messages[last]!))!==prompt) return;
  const turn=messages.slice(last);
  const meta=turn.map(m=>object(m.__openclaw??{}));
  if (meta.some(m=>m.runId!==undefined && m.runId!==id)) return;
  const user=meta[0]!;
  // OpenClaw buildRunUserTurnIdempotencyKey appends the role to the client Run ID.
  const key=id+':user';
  if ([user.idempotencyKey,turn[0]!.idempotencyKey].some(k=>k!==undefined && k!==key)) return;
  const conflict=receipt!==undefined && (!consumed(receipt) || (user.id!==undefined && user.id!==receipt?.consumedByEventId));
  const linked=user.runId===id || user.idempotencyKey===key || turn[0]!.idempotencyKey===key
    || (consumed(receipt) && user.id===receipt?.consumedByEventId);
  return {turn,linked,conflict,answerMeta:meta.at(-1)!};
}

// Live completion and later attachment must agree on every assistant step,
// including tool calls that preceded the visible answer.
function verifiedAnswer(turn:Json[],model:string) {
  const answer=turn.at(-1);
  if (answer?.role!=='assistant' || answer.stopReason==='toolUse' || answer.stopReason==='error'
    || answer.stopReason==='aborted' || turn.some(m=>m.role==='assistant' && (m.model!==model || m.provider!=='harniqo'))) return;
  return answer;
}

// Count only this turn and only complete native measurements. In particular,
// a missing intermediate tool-step receipt must not become zero usage.
function completed(history:History, model:string, promptHash:string,id:string,liveFinal:boolean) {
  const match=matchingTurn(history,id,promptHash);
  if (!match) throw Error('gateway_turn_mismatch');
  // A live final belongs to this Run, but the transcript may still end at
  // an earlier identical prompt. Do not freeze its reply or bill its usage.
  if (match.conflict || (liveFinal && !match.linked && match.answerMeta.runId!==id)) return;
  if (match.turn.at(-1)?.role!=='assistant') return;
  const answer=verifiedAnswer(match.turn,model);
  if (!answer) throw Error('gateway_model_or_answer_mismatch');
  const output=text(answer);
  if (!output.trim() || !output.isWellFormed() || output.includes('\0') || Buffer.byteLength(output)>256*1024) {
    throw Error('invalid_gateway_reply');
  }
  let total=0,input=0,generated=0;
  for (const reply of match.turn) {
    if (reply.role!=='assistant') continue;
    const {totalTokens:n,input:i,output:o,cacheRead,cacheWrite}=object(reply.usage??{});
    if (typeof n!=='number' || !Number.isSafeInteger(n) || n<=0 || !Number.isSafeInteger(total+n)) return {model,output};
    total+=n;
    // Gateway 2026.10.8 subtracts cache reads from prompt tokens but keeps
    // reasoning in output. Only restore a split that balances on this step.
    if (typeof i==='number' && Number.isSafeInteger(i) && i>0
      && typeof o==='number' && Number.isSafeInteger(o) && o>0
      && typeof cacheRead==='number' && Number.isSafeInteger(cacheRead) && cacheRead>=0
      && cacheWrite===0 && i+cacheRead+o===n) {
      input+=i+cacheRead;
      generated+=o;
    }
  }
  const tokens=input+generated===total ? {input,output:generated,total} : {total};
  return {model,output,tokens};
}

// An omitted optional receipt is different from a conflicting response.
// Only the former can fall back to a directly Run-tagged live transcript.
function inputReceipt(receipts:unknown,runId:string|undefined,key:string,sessionId:string) {
  if (!runId || receipts===undefined || (Array.isArray(receipts) && !receipts.length)) return undefined;
  if (!Array.isArray(receipts) || receipts.length!==1) return null;
  const receipt=object(receipts[0]);
  return receipt.runId===runId && matchesSession(receipt,key,sessionId) ? receipt : null;
}
type History = {id:string;key:string;info:Json;messages:Json[];receipt:Json|null|undefined};
function consumed(receipt:History['receipt']) {
  return receipt?.state==='consumed' && typeof receipt.consumedByEventId==='string'
    && !!receipt.consumedByEventId && !receipt.cancelled;
}

// A completed immediate turn can leave no pending-input receipt. Only use
// the exact user event AND a final assistant event tagged with the same Run.
// A present but invalid, cancelled or pending receipt never takes this path.
function recordedFinal(history:History,match:ReturnType<typeof matchingTurn>,id:string,model:string) {
  const answer=match?.turn.at(-1);
  return history.receipt===undefined && idle(history.info) && match?.linked && !match.conflict
    && match.answerMeta.runId===id && answer?.role==='assistant' && answer.stopReason==='stop'
    && answer.provider==='harniqo' && answer.model===model;
}

// An input receipt proves admission only. Require independent evidence of the
// terminal outcome and identify this turn even when prompts are repeated.
function reconcile(history:History,wait:Json|undefined,id:string,model:string,prompt:string) {
  const match=matchingTurn(history,id,prompt);
  if (!match || match.conflict || (!consumed(history.receipt) && !recordedFinal(history,match,id,model))) return;
  const {turn,linked,answerMeta}=match;
  const answer=turn.at(-1)!;
  if (wait && (wait.runId!==id || !matchesSession(wait,history.key,history.id) || wait.yielded || wait.pendingError || wait.providerStarted===false
    || (wait.stopReason!==undefined && wait.stopReason!=='stop' && wait.stopReason!=='error'))) return;
  const receipt=wait?.terminalReceipt===undefined?undefined:object(wait.terminalReceipt);
  if (receipt && (receipt.runId!==id || receipt.sessionId!==history.id || receipt.rerouted!==false
    || [object(receipt.requested),object(receipt.effective)].some(r=>r.provider!=='harniqo' || r.model!==model
      || (r.responseModel!==undefined && r.responseModel!==model)))) return;
  if (wait?.status==='error') {
    if (linked && Number.isSafeInteger(wait.endedAt) && Number(wait.endedAt)>0 && !wait.terminalReply
      && !receipt && (answer===turn[0] || answer.stopReason==='error')) return 'error';
    return;
  }
  if (answer.role!=='assistant' || answer.stopReason!=='stop' || wait?.error || wait?.stopReason==='error'
    || (receipt && receipt.terminalDisposition!=='visible')) return;
  const reply=wait?.terminalReply===undefined?undefined:object(wait.terminalReply);
  if (reply && (reply.disposition!=='visible' || reply.text!==text(answer))) return;
  if (receipt?.assistantTranscriptIdempotencyKey!==undefined
    && receipt.assistantTranscriptIdempotencyKey!==answerMeta.idempotencyKey) return;
  // After a Gateway restart the in-memory job may be gone. A visible,
  // explicitly Run-tagged durable final can still be recovered.
  if (!wait || wait.status==='timeout') {
    if (linked && answerMeta.runId===id && !reply && !receipt && !wait?.endedAt) return 'final';
    return;
  }
  if (wait.status!=='ok' || !Number.isSafeInteger(wait.endedAt) || Number(wait.endedAt)<=0) return;
  if (linked || answerMeta.runId===id || receipt?.assistantTranscriptIdempotencyKey) return 'final';
}

export class OpenClawAdapter {
  readonly #db:DatabaseSync;
  readonly #key:KeyObject;
  readonly #options:Options;
  #rpc:Gateway|undefined;
  #opening:Promise<Gateway>|undefined;
  #closed=false;
  #sendingSocket:Gateway|undefined;
  #probeAt=0;

  constructor(options:Options) {
    const {db,key}=state(options);
    this.#db=db;
    this.#key=key;
    this.#options={...options};
  }

  async #connect(signal:AbortSignal) {
    signal.throwIfAborted();
    if (this.#closed) throw Error('gateway_closed');
    if (this.#rpc?.connected) return this.#rpc;
    if (!this.#opening) {
      const o=this.#options;
      this.#opening=Gateway.open(o.origin,o.token,this.#key,(event,payload)=>this.#event(event,payload),signal,o.socket,o.outputApproval)
        .then(rpc=>{
          if (this.#closed) { rpc.close(); throw Error('gateway_closed'); }
          return this.#rpc=rpc;
        }).finally(()=>{this.#opening=undefined;});
    }
    return this.#opening;
  }

  async ready(signal:AbortSignal) { return (await this.#connect(signal)).connected; }

  #device() { return this.#db.prepare('SELECT session,upstream FROM device WHERE singleton=1').get()!; }

  async *#pages(session:string,signal:AbortSignal,runId?:string) {
    const key=keyFor(session);
    const current=this.#device();
    if (current.session!==session) throw Error('gateway_session_mismatch');
    let offset=0,upstream=current.upstream,total:unknown;
    let receipt:History['receipt'];
    for (;;) {
      signal.throwIfAborted();
      const response=await (await this.#connect(signal)).request('chat.history',
        {sessionKey:key,limit:100,maxBytes:1024*1024,maxChars:262144,
          ...(offset?{offset}:runId?{inputRunIds:[runId]}:{})},signal);
      const info=object(response.sessionInfo);
      const id=response.sessionId ?? info.sessionId;
      if (response.sessionKey!==key || typeof id!=='string' || !id || !Array.isArray(response.messages)
        || (upstream!==null && upstream!==id) || !matchesSession(info,key,id) || !matchesSession(response,key,id))
        throw Error('gateway_history_mismatch');
      if (!offset) {
        upstream=id;
        total=response.totalMessages;
        receipt=inputReceipt(response.inputReceipts,runId,key,id);
      }
      const {hasMore,nextOffset}=response;
      if (response.totalMessages!==total || (hasMore!==undefined && typeof hasMore!=='boolean')
        || (hasMore ? typeof nextOffset!=='number' || !Number.isSafeInteger(nextOffset) || nextOffset<=offset
          || !response.messages.length : nextOffset!==undefined)) throw Error('gateway_history_mismatch');
      yield {id,key,info,messages:response.messages.map(object),receipt};
      if (!hasMore) return;
      offset=Number(nextOffset);
    }
  }

  async #history(session:string,signal:AbortSignal,runId?:string):Promise<History> {
    // Poll only through the latest user message, even when its tools span pages.
    let tail:History|undefined;
    const messages:Json[]=[];
    for await (const page of this.#pages(session,signal,runId)) {
      tail??=page;
      for (const message of page.messages.reverse()) {
        messages.push(message);
        if (message.role==='user') return {...tail,messages:messages.reverse()};
      }
    }
    if (!tail) throw Error('gateway_history_mismatch');
    return {...tail,messages:messages.reverse()};
  }

  // A Gateway can keep the same physical session ID after losing earlier
  // context. Only the newest turn may use the requested input receipt.
  async #continuity(session:string,signal:AbortSignal,allowFresh:boolean) {
    const previous=this.#db.prepare('SELECT rowid AS seq,id,coalesce(wire_sha,prompt_sha) AS expected,outcome FROM turns WHERE rowid<? ORDER BY rowid DESC LIMIT 1');
    let row=previous.get(Number.MAX_SAFE_INTEGER);
    if (!row && !allowFresh) return false;
    const latest=row && String(row.id);
    const messages:Json[]=[];
    for await (const page of this.#pages(session,signal,latest)) {
      if (!idle(page.info)) throw Error('gateway_session_busy');
      for (const message of page.messages.reverse()) {
        if (!row || typeof row.outcome!=='string') return false;
        messages.push(message);
        if (message.role!=='user') continue;
        const prior=JSON.parse(row.outcome) as HermesRun;
        const history={...page,messages:messages.reverse(),receipt:row.id===latest?page.receipt:undefined};
        const match=matchingTurn(history,String(row.id),String(row.expected));
        if (!match || match.conflict || (!match.linked && match.answerMeta.runId!==row.id)) return false;
        if (prior.status==='completed') {
          const answer=verifiedAnswer(match.turn,this.model);
          if (!answer || prior.model!==this.model || text(answer)!==prior.output) return false;
        }
        messages.length=0;
        row=previous.get(Number(row.seq));
      }
    }
    return !row && !messages.length;
  }

  async hasNativeSession(session:string,signal:AbortSignal) {
    const current=this.#device();
    if (!current.session) return false;
    if (!current.upstream || current.session!==session) throw Error('gateway_session_mismatch');
    return this.#continuity(session,signal,false);
  }

  async attach(nativeSessionId:string,_title?:string,signal=AbortSignal.timeout(OPENCLAW_ATTACH_MS)) {
    const key=keyFor(nativeSessionId);
    const current=this.#device();
    if (current.session===null) {
      const rpc=await this.#connect(signal);
      if (this.#db.prepare('UPDATE device SET session=? WHERE singleton=1 AND session IS NULL').run(nativeSessionId).changes!==1) {
        throw Error('gateway_session_conflict');
      }
      const created=await rpc.request('sessions.create',{key,idempotencyKey:nativeSessionId,agentId:'main',
        displayName:'Harniqo',model:'harniqo/'+this.#options.model,thinkingLevel:'off',cwd:'/data/workspace'},signal);
      const history=await this.#history(nativeSessionId,signal);
      if (created.key!==key || (created.sessionId!==undefined && created.sessionId!==history.id)
        || history.messages.length || !idle(history.info)) throw Error('gateway_session_not_fresh');
      this.#db.prepare('UPDATE device SET upstream=? WHERE singleton=1').run(history.id);
    } else {
      if (current.session!==nativeSessionId || !current.upstream) throw Error('gateway_session_mismatch');
      if (!await this.#continuity(nativeSessionId,signal,true)) throw Error('gateway_continuation_missing');
    }
    return {nativeSessionId};
  }

  async start(input:HermesStartInput,signal=AbortSignal.timeout(8000)) {
    const {nativeSessionId:session,idempotencyKey,text:message}=input;
    const key=keyFor(session);
    const device=this.#device();
    if (!uuid.test(idempotencyKey) || !message.trim() || Buffer.byteLength(message)>65536 ||
      device.session!==session || typeof device.upstream!=='string' || !device.upstream) throw Error('gateway_start_rejected');
    const id='run_'+idempotencyKey.replaceAll('-','');
    const existing=this.#db.prepare('SELECT prompt_sha,acknowledged FROM turns WHERE id=?').get(id);
    if (existing) {
      if (existing.prompt_sha!==digest(message) || existing.acknowledged!==1) throw Error('gateway_start_unconfirmed');
      return {nativeRunId:id,replayed:true};
    }
    if (!await this.#continuity(session,signal,true)) throw Error('gateway_continuation_missing');
    const rpc=await this.#connect(signal);
    // Gateway command suppression requires administrator scope. Keep a
    // bare /stop or /new in the user message instead of executing a command.
    const wire='Harniqo task\n'+message;
    if (this.#options.evidenceDirectory) {
      const dir=this.#options.evidenceDirectory;
      if (realpathSync(dir)!==dir) throw Error('invalid_evidence_path');
      const tmp=join(dir,'pending-'+id);
      writeFileSync(tmp,id,{flag:'wx',mode:0o600,flush:true});
      renameSync(tmp,join(dir,'model-turn'));
    }
    // Commit before sending. A lost acknowledgement can never trigger a second chat.send.
    signal.throwIfAborted();
    this.#db.prepare('INSERT INTO turns(id,prompt_sha,wire_sha) VALUES(?,?,?)').run(id,digest(message),digest(wire));
    this.#sendingSocket=rpc;
    this.#probeAt=performance.now()+5000;
    const receipt=await rpc.request('chat.send',{sessionKey:key,sessionId:device.upstream,message:wire,idempotencyKey:id,
      thinking:'off',deliver:false,timeoutMs:this.#options.timeoutMs},signal);
    if (receipt.runId!==id || !matchesSession(receipt,key,device.upstream)) {
      // A contradictory receipt must never be treated as a lost one.
      this.#db.prepare('UPDATE turns SET acknowledged=-1 WHERE id=?').run(id);
      throw Error('gateway_run_mismatch');
    }
    this.#db.prepare('UPDATE turns SET acknowledged=1 WHERE id=?').run(id);
    return {nativeRunId:id,replayed:false};
  }

  async recoverStart(session:string,attempt:string,signal:AbortSignal) {
    if (!uuid.test(attempt) || this.#device().session!==session) return;
    const id='run_'+attempt.replaceAll('-','');
    const row=this.#db.prepare('SELECT acknowledged,coalesce(wire_sha,prompt_sha) AS expected FROM turns WHERE id=?').get(id);
    if (row?.acknowledged===1) return id;
    if (row?.acknowledged!==0) return;
    const history=await this.#history(session,signal,id);
    const {receipt,info}=history;
    if (!consumed(receipt) && !recordedFinal(history,matchingTurn(history,id,String(row.expected)),id,this.model)
      && !(receipt?.state==='pending' && !receipt.cancelled
      && Array.isArray(info.activeRunIds) && info.activeRunIds.includes(id))) return;
    signal.throwIfAborted();
    if (this.#db.prepare('UPDATE turns SET acknowledged=1,truncated=1 WHERE id=? AND acknowledged=0').run(id).changes===1) return id;
  }

  #event(event:string,payload:Json) {
    if (this.#closed || !['chat','agent'].includes(event) || typeof payload.runId!=='string') return;
    const {session,upstream}=this.#device();
    if (typeof session!=='string' || typeof upstream!=='string' || payload.sessionKey!==keyFor(session)
      || !matchesSession(payload,session,upstream)) return;
    const id=payload.runId;
    const turn=this.#db.prepare('SELECT last_seq,preview,truncated FROM turns WHERE id=? AND terminal IS NULL AND outcome IS NULL').get(id);
    if (!turn || typeof payload.seq!=='number' || !Number.isSafeInteger(payload.seq) || payload.seq<0) return;
    // Agent and chat sequence numbers belong to different streams. Persist
    // only the tool identity and timing in the shared replay order.
    if (event==='agent') {
      if (!turn.truncated && payload.stream==='tool') this.#tool(id,payload.seq,payload);
      return;
    }
    if (typeof payload.state!=='string' || payload.seq<=Number(turn.last_seq)) return;
    if (['aborted','final','error'].includes(payload.state) && payload.yielded!==true) {
      const terminal=payload.state==='error' && guardRejected(payload.errorMessage)?'model_mismatch':payload.state;
      this.#db.prepare('UPDATE turns SET terminal=?,last_seq=? WHERE id=?').run(terminal,payload.seq,id);
      return;
    }
    if (payload.state!=='delta' || turn.truncated || typeof payload.deltaText!=='string') return;
    const prior=String(turn.preview);
    const chunk=payload.deltaText;
    const delta=payload.replace===true ? chunk.slice(prior.length) : chunk;
    if ((payload.replace===true && !chunk.startsWith(prior)) || !delta.isWellFormed() || delta.includes('\0')
      || this.#options.sensitive?.(prior+delta) || Buffer.byteLength(prior+delta)>256*1024 || Buffer.byteLength(delta)>65536) {
      this.#db.prepare('UPDATE turns SET truncated=1 WHERE id=?').run(id);
      return;
    }
    if (!delta) return;
    this.#append(id,delta,()=>{
      this.#db.prepare('UPDATE turns SET preview=?,last_seq=? WHERE id=?').run(prior+delta,payload.seq as number,id);
    });
  }

  #tool(id:string,upstream:number,payload:Json) {
    const {ts,data}=payload;
    if (!data || typeof data!=='object' || Array.isArray(data) || typeof ts!=='number' || !Number.isSafeInteger(ts) || ts<=0) return;
    const {phase,toolCallId:call,name,isError,durationMs}=data as Json;
    if ((phase!=='start' && phase!=='result') || typeof call!=='string' || !/^[A-Za-z0-9_.:|-]{1,256}$/u.test(call)
      || typeof name!=='string' || !['read','write','harniqo_write_output'].includes(name)) return;
    if (this.#options.sensitive?.(call)) return;
    const prior=this.#db.prepare('SELECT name,ts,upstream FROM tool_events WHERE turn=? AND call=? AND phase=?').get(id,call,'start');
    let elapsed:number|null=null;
    let error:number|null=null;
    if (phase==='start') {
      if (prior) return;
    } else {
      if (!prior || prior.name!==name || upstream<=Number(prior.upstream) || typeof isError!=='boolean'
        || this.#db.prepare("SELECT 1 FROM tool_events WHERE turn=? AND call=? AND phase='result'").get(id,call)) return;
      error=Number(isError);
      elapsed=typeof durationMs==='number'?Math.round(durationMs):ts-Number(prior.ts);
      if (!Number.isSafeInteger(elapsed) || elapsed<0 || elapsed>604800000) return;
    }
    this.#append(id,'',seq=>{
      this.#db.prepare('INSERT INTO tool_events VALUES(?,?,?,?,?,?,?,?,?)').run(id,seq,call,name,phase,ts,upstream,error,elapsed);
    });
  }

  #append(id:string,delta:string,save:(seq:number)=>void) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const seq=this.#db.prepare('SELECT coalesce(max(seq)+1,0) AS n FROM deltas WHERE turn=?').get(id)!.n;
      if (typeof seq!=='number' || seq>=32768) {
        this.#db.prepare('UPDATE turns SET truncated=1 WHERE id=?').run(id);
      } else {
        this.#db.prepare('INSERT INTO deltas VALUES(?,?,?)').run(id,seq,delta);
        save(seq);
      }
      this.#db.exec('COMMIT');
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }

  #turn(id:string,session:string) {
    if (session!==this.#device().session) throw Error('gateway_session_mismatch');
    const row=this.#db.prepare('SELECT * FROM turns WHERE id=? AND acknowledged=1').get(id);
    if (!row) throw Error('unknown_gateway_turn');
    return row;
  }

  async inspect(nativeRunId:string,nativeSessionId:string,signal=AbortSignal.timeout(8000)):Promise<HermesRun> {
    const row=this.#turn(nativeRunId,nativeSessionId);
    if (typeof row.outcome==='string') return JSON.parse(row.outcome) as HermesRun;
    const identity={nativeRunId,nativeSessionId};
    if (!row.terminal && !this.#sendingSocket?.connected) {
      this.#db.prepare('UPDATE turns SET truncated=1 WHERE id=?').run(nativeRunId);
    }
    if (!row.terminal && this.#options.outputApproval) {
      const request=await pendingOutput(this.#db,await this.#connect(signal),nativeRunId,nativeSessionId,signal,this.#options.sensitive);
      const latest=this.#turn(nativeRunId,nativeSessionId);
      if (request && !latest.terminal && !latest.outcome) return {...identity,status:'waiting_for_approval',approval:request.prompt};
    }
    const connected=this.#sendingSocket?.connected;
    if (!row.terminal && connected && performance.now()<this.#probeAt) return {...identity,status:'running'};
    const probe=!row.terminal;
    const wait=probe?await (await this.#connect(signal)).lookup(nativeRunId,signal):undefined;
    const history=await this.#history(nativeSessionId,signal,nativeRunId);
    signal.throwIfAborted();
    // An event or the host's stop proof may have arrived during either read.
    const current=this.#turn(nativeRunId,nativeSessionId);
    if (typeof current.outcome==='string') return JSON.parse(current.outcome) as HermesRun;
    if (!idle(history.info)) {
      const active=history.info.activeRunIds;
      if (connected) this.#probeAt=performance.now()+5000;
      return {...identity,status:current.terminal || (Array.isArray(active) && active.includes(nativeRunId))?'running':'unknown'};
    }
    const expected=String(current.wire_sha??current.prompt_sha);
    const terminal=current.terminal??reconcile(history,wait,nativeRunId,this.model,expected);
    if (!terminal) return {...identity,status:'unknown'};
    let result:HermesRun;
    const dir=this.#options.evidenceDirectory;
    const marker=dir && lstatSync(join(dir,'rejected-'+nativeRunId),{throwIfNoEntry:false});
    if (terminal!=='aborted' && marker && marker.isFile() && marker.size===0 && marker.nlink===1 && marker.uid===process.getuid?.()) {
      result={...identity,status:'failed',diagnostic:'model_mismatch'};
    } else if (terminal==='final') {
      const reply=completed(history,this.model,expected,nativeRunId,current.terminal==='final');
      if (!reply) return {...identity,status:'unknown'};
      result={...identity,status:'completed',...reply};
    } else if (terminal==='aborted') result={...identity,status:'cancelled'};
    else {
      const match=matchingTurn(history,nativeRunId,expected);
      const answer=match?.turn.at(-1);
      const rejected=terminal==='model_mismatch' || (!match?.conflict && answer?.role==='assistant'
        && answer.stopReason==='error' && guardRejected(answer.errorMessage));
      result={...identity,status:'failed',...(rejected?{diagnostic:'model_mismatch'}:{})};
    }
    if (result.status==='completed' && this.#options.sensitive?.(result.output)) {
      const {output:_blocked,...rest}=result;
      result={...rest,status:'failed'};
    }
    this.#db.prepare(`UPDATE turns SET outcome=?,terminal=?,truncated=CASE WHEN terminal IS NULL THEN 1 ELSE truncated END
      WHERE id=? AND outcome IS NULL`).run(JSON.stringify(result),terminal,nativeRunId);
    return JSON.parse(String(this.#turn(nativeRunId,nativeSessionId).outcome)) as HermesRun;
  }

  get deviceId() {
    return digest(createPublicKey(this.#key).export({type:'spki',format:'der'}).subarray(-32));
  }

  get model() { return this.#options.model; }
  get outputApproval() { return this.#options.outputApproval===true; }

  async respondApproval(id:string,session:string,prompt:HermesApproval,decision:'allow'|'deny',deadline:number,
    signal=AbortSignal.timeout(8000)) {
    const turn=this.#turn(id,session);
    if (!this.outputApproval || turn.terminal || turn.outcome || !Number.isSafeInteger(deadline)
      || deadline<=Date.now() || deadline>Date.now()+45000) throw Error('gateway_approval_unavailable');
    return decideOutput(this.#db,await this.#connect(signal),id,session,prompt,decision,deadline,signal,this.#options.sensitive);
  }

  approvedFile(attempt:string,file:{filename:string;mediaType:string;byteSize:number;sha256:string}) {
    if (!this.outputApproval) return false;
    const row=this.#db.prepare(`SELECT decision,received,parameters FROM output_requests
      WHERE turn=? AND filename=? AND decision='allow' ORDER BY rowid DESC LIMIT 1`)
      .get('run_'+attempt.replaceAll('-',''),file.filename);
    return row?.decision==='allow' && row.received===1 &&
      row.parameters===digest(JSON.stringify([attempt,file.filename,file.mediaType,file.byteSize,file.sha256]));
  }

  async readReply(run:HermesCompletedRun,signal?:AbortSignal) {
    signal?.throwIfAborted();
    const row=this.#turn(run.nativeRunId,run.nativeSessionId);
    if (typeof row.outcome!=='string') return;
    const current=JSON.parse(row.outcome) as HermesRun;
    if (current.status==='completed' && current.output===run.output) return current.output;
  }

  async *followEvents(id:string,after:number|null,signal=AbortSignal.timeout(8000),onOpen?:()=>void):AsyncGenerator<HermesNativeEvent> {
    let from=after??-1;
    if (!Number.isSafeInteger(from) || from< -1) throw Error('invalid_gateway_cursor');
    const session=this.#device().session;
    if (typeof session!=='string') throw Error('gateway_session_mismatch');
    this.#turn(id,session);
    onOpen?.();
    while (true) {
      signal.throwIfAborted();
      const turn=this.#turn(id,session);
      const rows=this.#db.prepare(`SELECT d.seq,d.delta,t.call,t.name,t.phase,t.error,t.elapsed
        FROM deltas d LEFT JOIN tool_events t USING(turn,seq)
        WHERE d.turn=? AND d.seq>? ORDER BY d.seq LIMIT 32`).all(id,from);
      for (const row of rows) {
        from=Number(row.seq);
        if (row.phase) {
          const tool={run_id:id,seq:from,tool_call_id:String(row.call),tool:String(row.name)};
          yield row.phase==='start'?{...tool,event:'tool.started'}
            :{...tool,event:'tool.completed',duration:Number(row.elapsed)/1000,error:row.error===1};
        } else yield {run_id:id,seq:from,event:'message.delta',delta:String(row.delta)};
      }
      if (rows.length===32) continue;
      if (turn.truncated) throw new HermesAdapterError('event_gap');
      if (turn.outcome || turn.terminal) return;
      await sleep(50,undefined,{signal});
    }
  }

  async abort(id:string,session:string,signal:AbortSignal) {
    if (this.#turn(id,session).outcome) return false;
    const rpc=await this.#connect(signal);
    const result=await rpc.request('chat.abort',{sessionKey:keyFor(session),runId:id,preserveSideRuns:true},signal);
    if (result.aborted!==true || !Array.isArray(result.runIds) || !result.runIds.includes(id)) return false;
    while (!signal.aborted) {
      const observed=await this.inspect(id,session,signal);
      if (observed.status!=='running') return observed.status==='cancelled';
      await sleep(50,undefined,{signal});
    }
    return false;
  }

  // Only a dedicated container's authority can settle an uncertain turn after PID 0.
  writerExited(id:string,session:string) {
    const prior=this.#turn(id,session);
    this.#db.prepare('UPDATE turns SET outcome=? WHERE id=? AND outcome IS NULL')
      .run(JSON.stringify({nativeSessionId:session,nativeRunId:id,status:'cancelled'}),id);
    this.#rpc?.close();
    const observed=typeof prior.outcome==='string'?JSON.parse(prior.outcome) as HermesRun:undefined;
    return observed?.status==='completed' ? observed.model : undefined;
  }

  close() {
    if (this.#closed) return;
    this.#closed=true;
    this.#rpc?.close();
    this.#db.close();
  }
}
