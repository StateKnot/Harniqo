import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NativeFault, type HermesCompletedRun, type HermesRun, type HermesStartInput } from '../hermes/adapter.ts';
import type { HermesApproval } from '../hermes/adapter.ts';
import { OctopMeter } from './usage.ts';
import { OctopApprovals } from './approvals.ts';
import { emptyThread, OctopService, Pause, promptDigest } from './service.ts';
import type { Scope } from '../opencode/server.ts';

type Options={sensitive?:(text:string)=>boolean;service:OctopService;thread:string;binding:Scope;stateDirectory:string;timeoutMs:number;workspaceDirectory?:string};
type Turn={
  id:string; input:string; prompt:string; previous:string; next:string|null;
  meter:string|null; sent:number; confirmed:number; stopping:number; exited:number; outcome:string|null;
};
type Active={id:string;controller:AbortController;cancel?:()=>void};
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
function runId(key:string) {
  if (!uuid.test(key)) throw Error('octop_invalid_attempt');
  return 'run_'+key.replaceAll('-','');
}
function openState(directory:string,owner:string) {
  const dir=lstatSync(directory);
  if (!dir.isDirectory() || realpathSync(directory)!==directory || dir.uid!==process.getuid?.() || dir.mode&0o077) {
    throw Error('octop_invalid_directory');
  }
  const path=join(directory,'octop.sqlite');
  const fresh=!existsSync(path);
  if (fresh) closeSync(openSync(path,'wx',0o600));
  const file=lstatSync(path);
  if (!file.isFile() || file.nlink!==1 || file.uid!==dir.uid || file.mode&0o077) throw Error('octop_invalid_state');
  const db=new DatabaseSync(path);
  try {
    db.exec('PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
    if (fresh) {
      db.exec(`CREATE TABLE scope(owner TEXT PRIMARY KEY);
        CREATE TABLE turns(id TEXT PRIMARY KEY, input TEXT NOT NULL, prompt TEXT NOT NULL,
          previous TEXT NOT NULL, next TEXT, sent INTEGER DEFAULT 0, confirmed INTEGER DEFAULT 0,
          stopping INTEGER DEFAULT 0, exited INTEGER DEFAULT 0, outcome TEXT);
        CREATE UNIQUE INDEX active_writer ON turns((1)) WHERE exited=0;`);
      db.prepare('INSERT INTO scope VALUES (?)').run(owner);
    }
    if (db.prepare('SELECT owner FROM scope').get()?.owner!==owner) throw Error('octop_binding_mismatch');
    if (!db.prepare('PRAGMA table_info(turns)').all().some(c=>c.name==='meter')) {
      db.exec('ALTER TABLE turns ADD COLUMN meter TEXT');
    }
    db.exec('COMMIT');
    return db;
  } catch (error) {db.close();throw error;}
}

// A WS turn has no server-side idempotency key. Persist the Attempt before
// dispatch and fence every retry, even on a crash during WebSocket.send.
export class OctopAdapter {
  readonly #db:DatabaseSync;
  readonly #service:OctopService;
  readonly #sensitive:Options['sensitive'];
  readonly #thread:string;
  readonly #approvals?:OctopApprovals;
  get outputApproval() {return !!this.#approvals;}
  readonly #timeout:number;
  readonly nativeSessionId:string;
  #active:Active|undefined;
  #closed=false;
  constructor(options:Options) {
    const {service,thread,binding:b,timeoutMs}=options;
    const scope=[b.organizationId,b.projectId,b.principalId,b.workspaceId,b.executionTargetId,b.deploymentRevisionId,
      b.configurationRevisionId,b.budgetPolicyId,b.runtimeInstanceId,b.harnessReleaseId,b.platformEpoch];
    if (!scope.every(id=>typeof id==='string' && uuid.test(id)) || !Number.isSafeInteger(b.instanceGeneration)
      || b.instanceGeneration<1 || !Number.isSafeInteger(timeoutMs) || timeoutMs<1000 || timeoutMs>120000
      || typeof thread!=='string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/u.test(thread)) throw Error('octop_invalid_binding');
    if (!!options.workspaceDirectory!==!!service.identity.outputApproval) throw Error('octop_invalid_profile');
    this.#thread=thread;
    this.#timeout=timeoutMs;
    this.#service=service;
    this.#sensitive=options.sensitive;
    this.nativeSessionId='octop:'+thread;
    this.#db=openState(options.stateDirectory,digest(JSON.stringify([...scope,b.instanceGeneration,service.identity,thread])));
    if (options.workspaceDirectory) this.#approvals=new OctopApprovals(this.#db,options.workspaceDirectory,options.sensitive);
  }
  get identity() {return this.#service.identity;}
  #check(session:string) {
    if (session!==this.nativeSessionId) throw Error('octop_session_mismatch');
  }
  #turn(id:string) {
    return this.#db.prepare('SELECT * FROM turns WHERE id=?').get(id) as Turn|undefined;
  }
  #require(id:string,session:string) {
    this.#check(session);
    const row=this.#turn(id);
    if (!row) throw Error('octop_unknown_turn');
    return row;
  }
  #cursor() {
    const last=this.#db.prepare('SELECT previous,next,exited FROM turns ORDER BY rowid DESC LIMIT 1').get();
    if (last && !last.exited) throw Error('octop_writer_not_stopped');
    return String(last?.next??last?.previous??emptyThread);
  }
  healthy(signal:AbortSignal) {return this.#service.healthy(signal);}
  async hasNativeSession(session:string,signal:AbortSignal) {
    this.#check(session);
    try {
      const previous=this.#cursor();
      return await this.#service.checkpoint(this.#thread,signal)===previous;
    } catch (error) {
      if (error instanceof Error && error.message==='octop_thread_missing') return false;
      throw error;
    }
  }
  async attach(nativeSessionId:string,_title?:string,signal=AbortSignal.timeout(8000)) {
    if (!await this.hasNativeSession(nativeSessionId,signal)) throw Error('octop_history_changed');
    return {nativeSessionId};
  }
  #save(result:HermesRun,next?:string) {
    if (result.status==='completed' && this.#sensitive?.(result.output)) {
      const {output:_blocked,...rest}=result;
      result={...rest,status:'failed'};
    }
    this.#db.prepare('UPDATE turns SET outcome=?, next=? WHERE id=? AND stopping=0 AND outcome IS NULL')
      .run(JSON.stringify(result),next??null,result.nativeRunId);
  }
  #confirm(id:string,meter:OctopMeter) {
    if (!this.#closed) this.#db.prepare('UPDATE turns SET confirmed=1,meter=? WHERE id=? AND stopping=0').run(meter.save(),id);
  }
  #failure(id:string,error:unknown,meter?:OctopMeter) {
    if (this.#closed || this.#turn(id)?.stopping) return;
    if (error instanceof Pause && this.#approvals) {
      try {
        if (meter) this.#db.prepare('UPDATE turns SET meter=? WHERE id=?').run(meter.save(),id);
        this.#approvals.pause(id,error.request);
        return;
      }
      catch (cause) {error=cause;}
    }
    if (error instanceof NativeFault || !this.#turn(id)?.sent) {
      this.#save({nativeRunId:id,nativeSessionId:this.nativeSessionId,status:'failed',
        ...(error instanceof NativeFault?{diagnostic:error.diagnostic}:{})});
    }
  }
  async start(input:HermesStartInput,signal=AbortSignal.timeout(8000)) {
    this.#check(input.nativeSessionId);
    const id=runId(input.idempotencyKey),hash=digest(input.text);
    const prior=this.#turn(id);
    if (prior) {
      if (prior.input!==hash) throw Error('octop_attempt_conflict');
      return {nativeRunId:id,replayed:true};
    }
    signal.throwIfAborted();
    const previous=this.#cursor();
    this.#db.prepare('INSERT INTO turns(id,input,prompt,previous) VALUES(?,?,?,?)')
      .run(id,hash,promptDigest(input.text),previous);
    const active:Active={id,controller:new AbortController()};
    this.#active=active;
    const live=AbortSignal.any([active.controller.signal,AbortSignal.timeout(this.#timeout)]);
    const identity={nativeRunId:id,nativeSessionId:this.nativeSessionId};
    // The start RPC deadline gates dispatch, not the rest of the native turn.
    const detach=()=>active.controller.abort();
    signal.addEventListener('abort',detach,{once:true});
    const meter=new OctopMeter();
    const started=Promise.withResolvers<void>();
    const run=async ()=>{
      try {
        const result=await this.#service.command(this.#thread,previous,input.text,live,{
          meter,sending:cancel=>{
            signal.throwIfAborted();
            if (this.#db.prepare('UPDATE turns SET sent=1 WHERE id=? AND sent=0 AND stopping=0').run(id).changes!==1) {
              throw Error('octop_dispatch_fenced');
            }
            active.cancel=cancel;
            signal.removeEventListener('abort',detach);
            started.resolve();
          },
          confirmed:()=>{
            delete active.cancel;
            this.#confirm(id,meter);
          },
        });
        if (this.#closed) return;
        this.#approvals?.verifyHistory(id,result.writes);
        this.#save({...identity,...meter.result(result.calls),status:'completed',output:result.output,model:result.model},result.cursor);
      } catch (error) {
        this.#failure(id,error,meter);
      } finally {
        signal.removeEventListener('abort',detach);
        if (this.#active===active) this.#active=undefined;
        started.resolve();
      }
    };
    // Persistence faults leave the existing attempt fenced for reconciliation.
    void run().catch(()=>{});
    await started.promise;
    return {nativeRunId:id,replayed:false};
  }
  async recoverStart(session:string,key:string,signal:AbortSignal) {
    signal.throwIfAborted();
    this.#check(session);
    return this.#turn(runId(key))?.id;
  }
  async inspect(nativeRunId:string,nativeSessionId:string,signal=AbortSignal.timeout(8000)):Promise<HermesRun> {
    const row=this.#require(nativeRunId,nativeSessionId);
    const identity={nativeRunId,nativeSessionId};
    if (row.outcome) return JSON.parse(row.outcome) as HermesRun;
    if (row.stopping) return {...identity,status:'stopping'};
    if (this.#active?.id===row.id) return {...identity,status:'running'};
    if (!row.sent) this.#save({...identity,status:'failed'});
    else if (this.#approvals?.waiting(row.id)) {
      try {
        const value=await this.#service.pending(this.#thread,row.previous,row.prompt,signal);
        const pending=await this.#approvals.check(row.id,value);
        return {...identity,status:'waiting_for_approval',approval:pending.prompt};
      } catch (error) {
        if (!(error instanceof NativeFault)) throw error;
        this.#failure(row.id,error);
      }
    } else if (row.confirmed) {
      try {
        const result=await this.#service.recoverReply(this.#thread,row.previous,row.prompt,signal);
        this.#approvals?.verifyHistory(row.id,result.writes);
        const meter=new OctopMeter(row.meter);
        this.#save({...identity,...meter.result(result.calls),status:'completed',output:result.output,model:result.model},result.cursor);
      } catch (error) {
        if (!(error instanceof NativeFault)) throw error;
        this.#failure(row.id,error);
      }
    }
    const saved=this.#turn(row.id)?.outcome;
    return saved?JSON.parse(saved) as HermesRun:{...identity,status:'unknown'};
  }
  approvedFile(attemptId:string,file:{filename:string;mediaType:string;byteSize:number;sha256:string}) {
    return this.#approvals?.approvedFile(attemptId,file)??false;
  }
  async respondApproval(id:string,session:string,expected:HermesApproval,decision:'allow'|'deny',
    deadline:number,signal=AbortSignal.timeout(8000)):Promise<{resolved:true}> {
    const row=this.#require(id,session),approvals=this.#approvals;
    const remaining=deadline-Date.now();
    if (!approvals || this.#active || !approvals.waiting(id) || !Number.isSafeInteger(remaining)
      || remaining<=0 || remaining>45000) throw Error('octop_approval_stale');
    const grant=AbortSignal.any([signal,AbortSignal.timeout(remaining)]);
    const value=await this.#service.pending(this.#thread,row.previous,row.prompt,grant);
    const pending=await approvals.check(id,value);
    grant.throwIfAborted();
    if (Date.now()>=deadline) throw Error('octop_approval_expired');
    // Persist before the single POST. A lost receipt cannot authorize a retry.
    approvals.claim(id,pending,expected,decision);
    const active:Active={id,controller:new AbortController()};
    this.#active=active;
    const live=AbortSignal.any([active.controller.signal,AbortSignal.timeout(this.#timeout)]);
    const meter=new OctopMeter(row.meter);
    const receipt=Promise.withResolvers<boolean>();
    const run=async ()=>{
      try {
        await this.#service.resume(this.#thread,pending.id,decision,live,meter,()=>{
          if (this.#closed || this.#turn(id)?.stopping) throw Error('octop_stopped');
          approvals.receipt(id,pending.id);
          receipt.resolve(true);
        },()=>this.#confirm(id,meter));
      } catch (error) {
        this.#failure(id,error,meter);
      } finally {
        if (this.#active===active) this.#active=undefined;
        receipt.resolve(false);
      }
    };
    void run().catch(()=>{});
    if (!await receipt.promise) throw Error('octop_approval_unconfirmed');
    return {resolved:true};
  }
  async readReply(run:HermesCompletedRun,signal?:AbortSignal) {
    signal?.throwIfAborted();
    const row=this.#require(run.nativeRunId,run.nativeSessionId);
    if (!row.outcome) return;
    const saved=JSON.parse(row.outcome) as HermesRun;
    return saved.status==='completed' && saved.output===run.output && saved.model===run.model ? saved.output : undefined;
  }
  async abort(id:string,session:string,signal:AbortSignal) {
    signal.throwIfAborted();
    const row=this.#require(id,session);
    if (row.outcome || row.stopping || row.exited) return false;
    this.#db.prepare('UPDATE turns SET stopping=1 WHERE id=?').run(id);
    // Octop cancels by thread. Only the socket that sent this live command
    // may issue native cancellation. A disconnected writer requires host stop.
    const active=this.#active;
    if (active?.id!==id) return false;
    try {
      if (!active.cancel) return false;
      active.cancel();
      return true;
    } finally {active.controller.abort();}
  }
  writerExited(id:string,session:string) {
    const row=this.#require(id,session);
    if (this.#active?.id===id) this.#active.controller.abort();
    const cancelled={nativeRunId:id,nativeSessionId:session,status:'cancelled'};
    this.#db.prepare('UPDATE turns SET exited=1,outcome=COALESCE(outcome,?) WHERE id=?').run(JSON.stringify(cancelled),id);
    const result=row.outcome?JSON.parse(row.outcome) as HermesRun:undefined;
    return result?.status==='completed'?result.model:undefined;
  }
  close() {
    if (this.#closed) return;
    this.#closed=true;
    this.#active?.controller.abort();
    this.#db.close();
  }
}
