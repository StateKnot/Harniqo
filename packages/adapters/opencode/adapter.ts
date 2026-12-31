import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NativeFault } from '../hermes/adapter.ts';
import { MessageEvents } from './events.ts';
import { OutputApprovals } from './approvals.ts';
import type { HermesApproval, HermesCompletedRun, HermesRun, HermesStartInput } from '../hermes/adapter.ts';
import { hash, list, object, OpenCodeServer, sessionId, uuid, workspace, type Json, type ServerOptions } from './server.ts';

type Options=ServerOptions & {sensitive?:(text:string)=>boolean;stateDirectory:string;nativeSessionId:string;workspaceDirectory?:string};
type Turn={id:string;message:string;prompt:string;accepted:number;outcome:string|null;reply_digest:string|null};
type Message={info:Json;parts:Json[]};
const attemptId=(key:string)=>{
  if (!uuid.test(key)) throw Error('opencode_invalid_attempt');
  return 'run_'+key.replaceAll('-','');
};

function ledger(dir:string,owner:string) {
  const stat=lstatSync(dir);
  if (!stat.isDirectory() || realpathSync(dir)!==dir || stat.uid!==process.getuid?.() || (stat.mode&0o077)) {
    throw Error('opencode_invalid_state');
  }
  const path=join(dir,'opencode.sqlite');
  const fresh=!existsSync(path);
  if (fresh) closeSync(openSync(path,'wx',0o600));
  const file=lstatSync(path);
  if (!file.isFile() || file.nlink!==1 || file.uid!==stat.uid || (file.mode&0o077)) throw Error('opencode_invalid_state');
  const db=new DatabaseSync(path);
  try {
    db.exec('PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
    if (fresh) {
      db.exec(`CREATE TABLE scope(owner TEXT NOT NULL PRIMARY KEY);
        CREATE TABLE turns(id TEXT PRIMARY KEY,message TEXT NOT NULL UNIQUE,prompt TEXT NOT NULL,
          accepted INTEGER NOT NULL DEFAULT 0,outcome TEXT);
        CREATE UNIQUE INDEX active_turn ON turns((1)) WHERE outcome IS NULL;`);
      db.prepare('INSERT INTO scope VALUES(?)').run(owner);
    }
    if (db.prepare('SELECT owner FROM scope').get()?.owner!==owner) throw Error('opencode_binding_mismatch');
    if (!db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name='reply_digest'").get()) {
      db.exec('ALTER TABLE turns ADD COLUMN reply_digest TEXT');
    }
    db.exec('COMMIT');
    return db;
  } catch (error) {db.close();throw error;}
}

// Check structured input before projecting any text or tool events. A native
// success alone is not proof that this Attempt was allowed to write.
function fileViolation(id:string,part:Json,approvals:OutputApprovals|undefined) {
  if (part.type!=='tool') return false;
  if (part.tool==='edit' || part.tool==='multiedit' || part.tool==='apply_patch') {
    return object(part.state).status==='completed';
  }
  if (part.tool!=='read' && part.tool!=='write') return false;
  const state=object(part.state);
  if (state.status==='pending') return false;
  if (part.tool==='write') {
    if (state.status==='completed') return !approvals?.confirmedWrite(id,part,'allow');
    // Pending writes go through the permission endpoint for explicit rejection.
    if (state.status==='running') return !approvals;
  }
  const path=object(state.input??{}).filePath;
  if (typeof path!=='string') return state.status==='completed';
  const resolved=posix.resolve(workspace,path);
  return resolved!==workspace && !resolved.startsWith(workspace+'/');
}
function visible(parts:Json[]) {
  return parts.filter(p=>p.type==='text' && !p.synthetic && !p.ignored).map(p=>{
    if (typeof p.text!=='string') throw Error('opencode_invalid_text');
    return p.text;
  }).join('');
}

// Bind visible text and file operations to the actual assistant messages.
// Do not retain tool arguments, tool results or a second copy of the transcript.
function replyDigest(replies:Message[]) {
  return hash(JSON.stringify(replies.map(({info,parts})=>[
    info.id,info.parentID,info.providerID,info.modelID,info.agent,info.finish,info.error?[object(info.error).name]:false,!!info.summary,
    object(info.path??{}).cwd,object(info.time??{}).completed,visible(parts),
    parts.filter(p=>p.type==='tool').map(p=>{
      const state=object(p.state),input=object(state.input??{});
      return [p.id,p.callID,p.tool,state.status,input.filePath,input.content,state.output];
    }),
  ])));
}

function metering(assistants:Json[]) {
  let total=0,input=0,output=0;
  for (const info of assistants) {
    const {total:count,input:i,output:o,reasoning,cache}=object(info.tokens??{});
    if (typeof count!=='number' || !Number.isSafeInteger(count) || count<=0 || !Number.isSafeInteger(total+count)) return {};
    total+=count;
    // OpenCode 1.19.5 splits cached prompt and reasoning tokens out of the
    // OpenAI-compatible counters. Require the four parts to balance per step.
    if (typeof i==='number' && Number.isSafeInteger(i) && i>0
      && typeof o==='number' && Number.isSafeInteger(o) && o>0
      && typeof reasoning==='number' && Number.isSafeInteger(reasoning) && reasoning>=0
      && cache && typeof cache==='object' && 'write' in cache && cache.write===0
      && 'read' in cache && typeof cache.read==='number' && Number.isSafeInteger(cache.read) && cache.read>=0
      && i+cache.read+o+reasoning===count) {
      input+=i+cache.read;
      output+=o+reasoning;
    }
  }
  return {tokens:total>0 && input+output===total ? {input,output,total} : {total}};
}

export class OpenCodeAdapter {
  readonly #server:OpenCodeServer;
  readonly #sensitive:Options['sensitive'];
  readonly #session:string;
  readonly #events:MessageEvents;
  readonly #approvals?:OutputApprovals;
  readonly #db:DatabaseSync;
  constructor(options:Options) {
    if (!sessionId.test(options.nativeSessionId)) throw Error('opencode_invalid_session');
    if (options.outputApproval && !options.workspaceDirectory) throw Error('opencode_missing_workspace');
    this.#server=new OpenCodeServer(options);
    this.#session=options.nativeSessionId;
    this.#db=ledger(options.stateDirectory,hash(this.#server.owner+this.#session));
    this.#sensitive=options.sensitive;
    this.#events=new MessageEvents(this.#db,options.sensitive);
    if (options.outputApproval) this.#approvals=new OutputApprovals(this.#db,this.#server,options.workspaceDirectory!,options.sensitive);
  }
  requireModelGuard(signal:AbortSignal) {return this.#server.requireModelGuard(signal);}
  get nativeSessionId() {return this.#session;}
  get model() {return this.#server.model;}
  #check(id:string) {
    if (id!==this.#session) throw Error('opencode_session_mismatch');
  }
  #turn(id:string) {
    return this.#db.prepare('SELECT * FROM turns WHERE id=?').get(id) as Turn|undefined;
  }
  #path(suffix='') {return '/session/'+this.#session+suffix;}
  async healthy(signal:AbortSignal) {
    // A missing Session must reach hasNativeSession and refuse native resume.
    const project=await this.#server.ready(signal);
    try {this.#server.checkSession(await this.#server.call(this.#path(),signal),project,this.#session);}
    catch (error) {
      if (!(error instanceof Error && error.message==='opencode_not_found')) throw error;
    }
    return true;
  }
  async ready(signal:AbortSignal) {
    const project=await this.#server.ready(signal);
    this.#server.checkSession(await this.#server.call(this.#path(),signal),project,this.#session);
    return true;
  }
  async #busy(signal:AbortSignal) {
    const states=object(await this.#server.call('/session/status',signal));
    const status=states[this.#session];
    if (status===undefined) return false;
    const type=object(status).type;
    if (type!=='busy' && type!=='retry' && type!=='idle') throw Error('opencode_unknown_state');
    return type!=='idle';
  }
  // Read backwards so that polling an active command stops at its user
  // message. Attachment checks walk the same stream all the way to the start.
  async *#messages(signal:AbortSignal) {
    const seen=new Set<string>();
    for await (const page of this.#server.messagePages(this.#session,signal)) {
      for (const row of page.reverse()) {
        const info=object(row.info),parts=list(row.parts);
        if (typeof info.id!=='string' || seen.has(info.id) || info.sessionID!==this.#session
          || (info.role!=='assistant' && info.role!=='user')
          || parts.some(p=>p.messageID!==info.id || p.sessionID!==this.#session)) throw Error('opencode_message_mismatch');
        seen.add(info.id);
        yield {info,parts};
      }
    }
  }
  async #matchesHistory(signal:AbortSignal,allowFresh:boolean) {
    const previous=this.#db.prepare('SELECT rowid AS seq,* FROM turns WHERE rowid<? AND (accepted=1 OR outcome IS NULL) ORDER BY rowid DESC LIMIT 1');
    const before=(seq:number)=>previous.get(seq) as (Turn & {seq:number})|undefined;
    let prior=before(Number.MAX_SAFE_INTEGER);
    if (!prior && !allowFresh) return false;
    const replies:Message[]=[];
    for await (const message of this.#messages(signal)) {
      if (!prior?.accepted || !prior.outcome) return false;
      if (message.info.role==='assistant') {replies.push(message);continue;}
      if (!this.#matchesTurn(prior,message,replies.reverse())) return false;
      replies.length=0;
      prior=before(prior.seq);
    }
    return !prior && !replies.length;
  }
  #matchesTurn(prior:Turn,user:Message,replies:Message[]) {
    if (user.info.id!==prior.message || hash(visible(user.parts))!==prior.prompt || user.info.agent!=='build') return false;
    const model=object(user.info.model);
    if (model.providerID!=='harniqo' || model.modelID!==this.model) return false;
    if (prior.reply_digest) return replyDigest(replies)===prior.reply_digest;
    // Pre-upgrade ledgers lack a digest. Check the stored reply and file grants
    // against native history before allowing an existing conversation to continue.
    const result=JSON.parse(prior.outcome!) as HermesRun;
    // Failed or cancelled turns without a verified transcript (including
    // legacy rows and rejected model/file observations) cannot prove continuity.
    if (result.status!=='completed') return false;
    const last=replies.at(-1);
    return !!last && last.info.finish==='stop' && visible(last.parts)===result.output
      && replies.every(({info,parts})=>info.role==='assistant' && info.parentID===prior.message && !info.summary
        && !info.error && info.agent==='build' && info.providerID==='harniqo' && info.modelID===result.model
        && object(info.path).cwd===workspace && !parts.some(p=>fileViolation(prior.id,p,this.#approvals)));
  }
  async hasNativeSession(id:string,signal:AbortSignal) {
    this.#check(id);
    try {await this.ready(signal);}
    catch(error) {if (error instanceof Error && error.message==='opencode_not_found') return false;throw error;}
    return this.#matchesHistory(signal,false);
  }
  async attach(id:string,_title?:string,signal=AbortSignal.timeout(8000)) {
    this.#check(id);
    await this.ready(signal);
    if (await this.#busy(signal)) throw Error('opencode_session_busy');
    if (!await this.#matchesHistory(signal,true)) throw Error('opencode_history_changed');
    return {nativeSessionId:id};
  }
  async start(input:HermesStartInput,signal=AbortSignal.timeout(8000)) {
    this.#check(input.nativeSessionId);
    const id=attemptId(input.idempotencyKey),prompt=hash(input.text);
    const previous=this.#turn(id);
    if (previous) {
      if (previous.prompt!==prompt || !previous.accepted) throw Error('opencode_start_unconfirmed');
      return {nativeRunId:id,replayed:true};
    }
    if (!input.text.trim() || !input.text.isWellFormed() || input.text.includes('\0') || Buffer.byteLength(input.text)>65536) {
      throw Error('opencode_invalid_input');
    }
    await this.attach(this.#session,undefined,signal);
    // Preserve OpenCode's ascending timestamp prefix. Persist the exact client
    // message ID before the POST, even when its 204 acknowledgement is lost.
    const message='msg_'+(BigInt(Date.now())*4096n+1n).toString(16).slice(-12)+randomBytes(7).toString('hex');
    signal.throwIfAborted();
    this.#db.prepare('INSERT INTO turns(id,message,prompt) VALUES(?,?,?)').run(id,message,prompt);
    try {
      await this.#server.call(this.#path('/prompt_async'),signal,{messageID:message,agent:'build',
        model:{providerID:'harniqo',modelID:this.model},parts:[{type:'text',text:input.text}]},204);
    } catch (error) {
      // Only a definitive HTTP refusal releases the local turn. A missing
      // receipt must still block reuse until native history confirms it.
      if (error instanceof NativeFault && error.diagnostic==='native_authorization') {
        this.#db.prepare('UPDATE turns SET outcome=? WHERE id=? AND accepted=0').run(
          JSON.stringify({status:'failed',diagnostic:error.diagnostic}),id);
      }
      throw error;
    }
    this.#db.prepare('UPDATE turns SET accepted=1 WHERE id=?').run(id);
    return {nativeRunId:id,replayed:false};
  }
  async #history(turn:Turn,signal:AbortSignal) {
    const replies:Message[]=[];
    let user:Message|undefined;
    for await (const message of this.#messages(signal)) {
      if (message.info.role==='user') {user=message;break;}
      replies.push(message);
    }
    if (!user || user.info.id!==turn.message) return;
    const model=object(user.info.model);
    if (model.providerID!=='harniqo' || model.modelID!==this.model) throw new NativeFault('model_mismatch','opencode_input_mismatch');
    if (hash(visible(user.parts))!==turn.prompt
      || user.info.agent!=='build') throw Error('opencode_input_mismatch');
    replies.reverse();
    if (replies.some(m=>m.info.role!=='assistant' || m.info.parentID!==turn.message || m.info.summary)) {
      throw Error('opencode_parent_mismatch');
    }
    return replies;
  }
  #checkFiles(id:string,replies:{info:Json;parts:Json[]}[]) {
    if (replies.some(({info,parts})=>object(info.path).cwd!==workspace
      || parts.some(part=>fileViolation(id,part,this.#approvals)))) {
      throw new NativeFault('file_boundary','opencode_workspace_mismatch');
    }
  }
  async recoverStart(session:string,key:string,signal:AbortSignal) {
    this.#check(session);
    const id=attemptId(key),turn=this.#turn(id);
    if (!turn || (!turn.accepted && turn.outcome)) return;
    if (turn.accepted) return id;
    await this.ready(signal);
    if (!await this.#history(turn,signal)) return;
    signal.throwIfAborted();
    this.#db.prepare('UPDATE turns SET accepted=1 WHERE id=?').run(id);
    return id;
  }
  #require(id:string,session:string) {
    this.#check(session);
    const turn=this.#turn(id);
    if (!turn?.accepted) throw Error('opencode_unknown_turn');
    return turn;
  }
  #save(result:HermesRun,replies?:Message[]) {
    this.#db.prepare('UPDATE turns SET outcome=?,reply_digest=? WHERE id=? AND outcome IS NULL')
      .run(JSON.stringify(result),replies?replyDigest(replies):null,result.nativeRunId);
    return JSON.parse(this.#turn(result.nativeRunId)!.outcome!) as HermesRun;
  }
  async inspect(id:string,session:string,signal=AbortSignal.timeout(8000)):Promise<HermesRun> {
    const turn=this.#require(id,session);
    if (turn.outcome) return JSON.parse(turn.outcome) as HermesRun;
    try {
      return await this.#observe(id,session,turn,signal);
    } catch (error) {
      if (!(error instanceof NativeFault)) throw error;
      return this.#save({nativeRunId:id,nativeSessionId:session,status:'failed',diagnostic:error.diagnostic});
    }
  }
  async #observe(id:string,session:string,turn:Turn,signal:AbortSignal,afterAbort=false):Promise<HermesRun> {
    const identity={nativeRunId:id,nativeSessionId:session};
    const replies=await this.#history(turn,signal);
    const busy=await this.#busy(signal);
    const last=replies?.at(-1);
    const cancelled=last?.info.error && object(last.info.error).name==='MessageAbortedError';
    if (afterAbort && (busy || !cancelled)) return {...identity,status:'unknown'};
    if (replies?.some(({info:m})=>m.providerID!=='harniqo' || m.modelID!==this.model)) {
      throw new NativeFault('model_mismatch','opencode_model_mismatch');
    }
    if (replies?.length) {
      await this.ready(signal);
      this.#checkFiles(id,replies);
    }
    if (replies?.some(({info:m})=>m.agent!=='build')) return this.#save({...identity,status:'failed'});
    const pending=busy && replies && await this.#approvals?.pending(id,session,replies,signal);
    if (replies) this.#events.observe(id,replies.filter(m=>!m.info.error));
    if (busy) {
      return pending?{...identity,status:'waiting_for_approval',approval:pending.prompt}:{...identity,status:'running'};
    }
    signal.throwIfAborted();
    if (!replies || !last) return {...identity,status:'unknown'};
    const assistants=replies.map(m=>m.info);
    if (assistants.some(m=>m.error)) {
      for (const item of assistants) {
        if (!item.error) continue;
        const error=object(item.error);
        if (error.name==='APIError' && object(error.data??{}).statusCode===422
          && JSON.stringify(error.data).includes('harniqo_model_mismatch')) {
          return this.#save({...identity,status:'failed',diagnostic:'model_mismatch'},replies);
        }
        if (error.name==='ProviderAuthError' || (error.name==='APIError' && [401,403].some(status=>status===object(error.data??{}).statusCode))) {
          throw new NativeFault('model_authorization','opencode_provider_auth_rejected');
        }
      }
      return this.#save({...identity,status:cancelled?'cancelled':'failed'},replies);
    }
    if (assistants.some(m=>{
      const completed=object(m.time).completed;
      return typeof completed!=='number' || !Number.isSafeInteger(completed) || completed<=0;
    })) return {...identity,status:'unknown'};
    if (last.info.finish==='tool-calls' && this.#approvals?.deniedWrite(id,last)) {
      return this.#save({...identity,status:'failed'},replies);
    }
    if (last.info.finish!=='stop') return {...identity,status:'unknown'};
    const output=visible(last.parts);
    if (!output.trim() || !output.isWellFormed() || output.includes('\0') || Buffer.byteLength(output)>262144) {
      return this.#save({...identity,status:'failed'});
    }
    if (this.#sensitive?.(output)) return this.#save({...identity,status:'failed',model:this.model,...metering(assistants)});
    return this.#save({...identity,status:'completed',output,model:this.model,...metering(assistants)},replies);
  }
  followEvents(id:string,after:number|null,signal=AbortSignal.timeout(8000),onOpen?:()=>void) {
    this.#require(id,this.#session);
    return this.#events.follow(id,after,signal,onOpen);
  }
  get outputApproval() {return !!this.#approvals;}
  async respondApproval(id:string,session:string,expected:HermesApproval,decision:'allow'|'deny',deadline:number,
    signal=AbortSignal.timeout(8000)) {
    const turn=this.#require(id,session);
    if (turn.outcome || !this.#approvals || !Number.isSafeInteger(deadline) || deadline<=Date.now()) {
      throw Error('opencode_approval_unavailable');
    }
    await this.ready(signal);
    const replies=await this.#history(turn,signal);
    if (!replies || !await this.#busy(signal) || replies.some(({info:m})=>m.providerID!=='harniqo'
      || m.modelID!==this.model || m.agent!=='build')) throw Error('opencode_approval_stale');
    this.#checkFiles(id,replies);
    const pending=await this.#approvals.pending(id,session,replies,signal);
    return this.#approvals.decide(id,pending,expected,decision,deadline,signal);
  }
  approvedFile(attempt:string,file:{filename:string;mediaType:string;byteSize:number;sha256:string}) {
    const outcome=this.#turn(attemptId(attempt))?.outcome;
    if (outcome && JSON.parse(outcome).diagnostic) return false;
    return this.#approvals?.approvedFile(attempt,file)??false;
  }
  async readReply(run:HermesCompletedRun,signal?:AbortSignal) {
    signal?.throwIfAborted();
    const stored=this.#require(run.nativeRunId,run.nativeSessionId).outcome;
    const receipt=stored && JSON.parse(stored);
    if (receipt?.status==='completed' && receipt.output===run.output) return run.output;
  }
  async abort(id:string,session:string,signal:AbortSignal) {
    const turn=this.#require(id,session);
    // Native abort is session-wide. Never send it for a previous turn.
    if (turn.outcome || !await this.#history(turn,signal) || !await this.#busy(signal)) return false;
    if (await this.#server.call(this.#path('/abort'),signal,{})!==true) return false;
    // The host fences the writer immediately after this call. Use the remaining
    // abort deadline to capture a verified native cancellation before shutdown.
    // Only a later host receipt proves writer exit, even if the API returns true.
    await this.#observe(id,session,turn,signal,true);
    return true;
  }
  // An external service stays alive. Only the matching logical turn may
  // finish, and an abort acknowledgement alone is not a terminal receipt.
  async finishExternalTurn(id:string,session:string,signal:AbortSignal,natural:boolean) {
    const turn=this.#require(id,session);
    await this.ready(signal);
    if (!natural && !turn.outcome) await this.abort(id,session,signal);
    const outcome=await this.inspect(id,session,signal);
    // If completion raced cancellation, let the next inspect publish it.
    if (natural ? outcome.status!=='completed' && outcome.status!=='failed' : outcome.status!=='cancelled') return;
    const replies=await this.#history(turn,signal);
    const digest=this.#require(id,session).reply_digest;
    if (!replies?.length || (digest ? replyDigest(replies)!==digest : outcome.status!=='failed')
      || await this.#busy(signal)) return;
    return outcome;
  }
  writerExited(id:string,session:string) {
    this.#require(id,session);
    const result=this.#save({nativeRunId:id,nativeSessionId:session,status:'cancelled'});
    return result.status==='completed'?result.model:undefined;
  }
  close() {this.#db.close();}
}
