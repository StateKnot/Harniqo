import {createHash} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import type {HermesStartInput,HermesRun,HermesCompletedRun} from '../hermes/adapter.ts';
import {decode,parseManifest,payload,processReceipt,turnDigest,type Manifest} from './protocol.ts';

type Options={
  manifest:unknown; origin:string; sessionId:string; token:string; stateDirectory:string;
  sensitive:(value:string)=>boolean;
};
type Row={id:string;digest:string;status:'running'|'completed'|'failed'|'unknown';output:string|null};
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
function idFor(key:string) {
  if (!uuid.test(key)) throw Error('invalid_plugin_attempt');
  return 'run_'+key.replaceAll('-','');
}

async function boundedBody(response:Response) {
  const reader=response.body?.getReader();
  if (!reader) throw Error('missing_plugin_reply');
  let size=0;
  const data:Uint8Array[]=[];
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.byteLength;
      if (size>2*1024*1024) throw Error('oversized_plugin_reply');
      data.push(value);
    }
  } finally { await reader.cancel().catch(()=>{}); }
  return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(data));
}

export class PluginAdapter {
  readonly nativeSessionId:string;
  readonly manifest:Manifest;
  #opts:Options;
  #db:DatabaseSync;
  #shutdown=new AbortController();
  #active=new Set<Promise<void>>();
  constructor(options:Options) {
    this.manifest=parseManifest(options.manifest);
    const url=new URL(options.origin);
    const dir=lstatSync(options.stateDirectory);
    if (!uuid.test(options.sessionId) || options.origin!==url.origin || !/^[!-~]{1,1024}$/u.test(options.token)
      || !(url.protocol==='https:' || (url.protocol==='http:' && url.hostname==='127.0.0.1'))
      || !dir.isDirectory() || realpathSync(options.stateDirectory)!==options.stateDirectory
      || (dir.mode&0o077)!==0 || dir.uid!==process.getuid?.()) throw Error('invalid_plugin_deployment');
    this.nativeSessionId='plugin:'+options.sessionId;
    this.#opts={...options};
    this.#db=new DatabaseSync(join(options.stateDirectory,'plugin.sqlite'));
    this.#db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY,digest TEXT NOT NULL,status TEXT NOT NULL,output TEXT);`);
    const fp=digest([this.manifest,options.origin,options.sessionId]);
    this.#db.prepare('INSERT OR IGNORE INTO binding VALUES (1,?)').run(fp);
    if (this.#db.prepare('SELECT fingerprint FROM binding WHERE id=1').get()?.fingerprint!==fp) {
      this.#db.close(); throw Error('plugin_binding_changed');
    }
    // A lost reply cannot prove that an external service stopped. Never repeat the POST.
    this.#db.exec("UPDATE turns SET status='unknown' WHERE status='running'");
  }
  #headers() {
    const {token}=this.#opts;
    return this.manifest.auth==='x-api-key'?{'x-api-key':token}:{authorization:'Bearer '+token};
  }
  #occupied() {
    return this.#shutdown.signal.aborted ||
      !!this.#db.prepare("SELECT 1 FROM turns WHERE status IN ('running','unknown')").get();
  }
  async ready(signal:AbortSignal) {
    return !this.#occupied() && await this.#probe(signal) && !this.#occupied();
  }
  async #probe(signal:AbortSignal) {
    try {
      const r=await fetch(this.#opts.origin+this.manifest.health,{signal,redirect:'error',headers:this.#headers()});
      if (this.manifest.protocol==='process' && r.status===200) {
        const info=JSON.parse(await boundedBody(r));
        return info.protocol==='process-v1' && info.driver===this.manifest.id.slice('plugin-'.length);
      }
      await r.body?.cancel();
      return this.manifest.protocol!=='process' && r.ok;
    } catch { return false; }
  }
  #row(id:string,session:string) {
    if (session!==this.nativeSessionId) throw Error('plugin_session_mismatch');
    return this.#db.prepare('SELECT * FROM turns WHERE id=?').get(id) as Row|undefined;
  }
  async attach(nativeSessionId:string,_title?:string,signal?:AbortSignal) {
    signal?.throwIfAborted();
    if (nativeSessionId!==this.nativeSessionId) throw Error('plugin_session_mismatch');
    return {nativeSessionId};
  }
  async start(input:HermesStartInput,signal?:AbortSignal) {
    signal?.throwIfAborted();
    const nativeRunId=idFor(input.idempotencyKey);
    const row=this.#row(nativeRunId,input.nativeSessionId);
    const hash=turnDigest(this.#opts.sessionId,input.text);
    if (row) {
      if (row.digest!==hash) throw Error('plugin_start_conflict');
      return {nativeRunId,replayed:true};
    }
    if (this.#occupied() || !input.text.trim() || Buffer.byteLength(input.text)>65536) throw Error('plugin_unavailable');
    const body=JSON.stringify(payload(this.manifest,input.text,this.#opts.sessionId,nativeRunId));
    if (Buffer.byteLength(body)>131072) throw Error('plugin_input_too_large');
    this.#db.prepare("INSERT INTO turns VALUES (?,?,'running',NULL)").run(nativeRunId,hash);
    const job=this.#submit(nativeRunId,body,hash);
    this.#active.add(job);
    void job.catch(()=>this.#shutdown.abort()).finally(()=>this.#active.delete(job));
    return {nativeRunId,replayed:false};
  }
  async #oao(r:Response,signal:AbortSignal):Promise<string> {
    const created=JSON.parse(await boundedBody(r));
    const id=created.latestRunId??created.run?.id??created.session?.latestRunId;
    if (typeof id!=='string' || !uuid.test(id) || (created.run && id!==created.run.id)) throw Error('invalid_oao_receipt');
    const base=this.#opts.origin+this.manifest.path.slice(0,-'/sessions'.length)+'/runs/'+id;
    const get=async(path:string)=>{
      const response=await fetch(base+path,{headers:this.#headers(),redirect:'error',signal});
      if (!response.ok) {await response.body?.cancel();throw Error('invalid_oao_read');}
      return JSON.parse(await boundedBody(response));
    };
    for (;;) {
      const result=await get('');
      const run=result.run??result;
      if (run.id!==id) throw Error('oao_run_mismatch');
      if (run.state==='completed') break;
      if (['failed','timed_out','cancelled'].includes(run.state)) throw Error('oao_terminal_failure');
      await delay(1000,undefined,{signal});
    }
    let path='/messages',text='';
    for (let page=0;page<16;page++) {
      const data=await get(path);
      if (!Array.isArray(data.data)) throw Error('invalid_oao_page');
      for(const msg of data.data) {
        if (msg.runId!==undefined && msg.runId!==id) throw Error('oao_message_mismatch');
        if (msg.role==='assistant') text=msg.content??msg.text;
      }
      if (data.pageInfo?.hasMore===false) {
        if (typeof text!=='string'||!text.trim()) throw Error('missing_oao_reply');
        return text;
      }
      const cursor=data.pageInfo?.nextCursor;
      if (typeof cursor!=='string'||!cursor||cursor.length>2048) throw Error('invalid_oao_cursor');
      path='/messages?cursor='+encodeURIComponent(cursor);
    }
    throw Error('oao_page_limit');
  }
  #finish(id:string,answer:string|null) {
    const valid=answer!==null && Buffer.byteLength(answer)<=65536 && !this.#opts.sensitive(answer);
    this.#db.prepare("UPDATE turns SET status=?,output=? WHERE id=? AND status IN ('running','unknown')")
      .run(valid?'completed':'failed',valid?answer:null,id);
  }
  async #submit(id:string,body:string,hash:string) {
    let status='unknown';
    try {
      const signal=AbortSignal.any([this.#shutdown.signal,AbortSignal.timeout(120000)]);
      const processTurn=this.manifest.protocol==='process';
      // A changed port binding must not receive this deployment's prompt.
      if (processTurn && !await this.#probe(AbortSignal.any([signal,AbortSignal.timeout(5000)]))) {
        return this.#finish(id,null);
      }
      const r=await fetch(this.#opts.origin+this.manifest.path+(this.manifest.wait?'?wait=true':''),{
        method:'POST',body,redirect:'error',signal,
        headers:{...this.#headers(),'content-type':'application/json','idempotency-key':id,
          accept:['ag-ui','dify-stream','trueforge'].includes(this.manifest.protocol)?'text/event-stream':'application/json'},
      });
      if (processTurn) {
        if (r.status===200) return this.#finish(id,processReceipt(this.manifest,await boundedBody(r),id,this.#opts.sessionId,hash));
        await r.body?.cancel();
      } else if (!r.ok || (r.status===202 && this.manifest.protocol!=='oao')) {
        await r.body?.cancel();
        if ([400,401,403,404,405,413,415,422,429].includes(r.status)) status='failed';
      } else {
        const answer=this.manifest.protocol==='oao'?await this.#oao(r,signal):decode(this.manifest,await boundedBody(r),id,this.#opts.sessionId);
        return this.#finish(id,answer);
      }
    } catch(error) { if ((error as Error).message==='oao_terminal_failure') status='failed'; }
    this.#db.prepare("UPDATE turns SET status=? WHERE id=? AND status='running'").run(status,id);
  }
  async #recover(row:Row,signal?:AbortSignal) {
    const {sessionId,origin}=this.#opts;
    const deadline=AbortSignal.any([this.#shutdown.signal,AbortSignal.timeout(3000),...(signal?[signal]:[])]);
    let answer:string|null;
    try {
      const r=await fetch(origin+this.manifest.path,{redirect:'error',signal:deadline,cache:'no-store',
        headers:{...this.#headers(),'idempotency-key':row.id,'x-harniqo-session':sessionId,'x-harniqo-digest':row.digest}});
      if (r.status!==200) {await r.body?.cancel();return;}
      answer=processReceipt(this.manifest,await boundedBody(r),row.id,sessionId,row.digest);
    } catch { return; } // A failed lookup proves neither failure nor termination.
    deadline.throwIfAborted();
    this.#finish(row.id,answer);
  }
  async recoverStart(session:string,attempt:string,signal:AbortSignal) {
    signal.throwIfAborted();
    return this.#row(idFor(attempt),session)?.id;
  }
  async inspect(nativeRunId:string,nativeSessionId:string,signal?:AbortSignal):Promise<HermesRun> {
    signal?.throwIfAborted();
    let row=this.#row(nativeRunId,nativeSessionId);
    if (!row) throw Error('unknown_plugin_attempt');
    if (row.status==='unknown' && this.manifest.protocol==='process') {
      await this.#recover(row,signal);
      this.#shutdown.signal.throwIfAborted();
      signal?.throwIfAborted();
      row=this.#row(nativeRunId,nativeSessionId)!;
    }
    return row.status==='completed'?{nativeSessionId,nativeRunId,status:'completed',output:row.output!}
      :{nativeSessionId,nativeRunId,status:row.status};
  }
  async readReply(run:HermesCompletedRun,signal?:AbortSignal) {
    const stored=await this.inspect(run.nativeRunId,run.nativeSessionId,signal);
    if (stored.status!=='completed' || run.output!==stored.output) throw Error('unverified_plugin_reply');
    return stored.output;
  }
  async close() {
    this.#shutdown.abort();
    await Promise.allSettled(this.#active);
    this.#db.close();
  }
}
