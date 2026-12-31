import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { HermesAdapterError, type HermesNativeEvent } from '../hermes/adapter.ts';
import { hash, object, type Json } from './server.ts';

// Observe only the bound user message's children. The native message history
// remains readable after reconnect; the global SSE channel mixes Sessions.
export class MessageEvents {
  readonly #db:DatabaseSync;
  readonly #sensitive:((text:string)=>boolean)|undefined;
  constructor(db:DatabaseSync,sensitive?:(text:string)=>boolean) {
    this.#sensitive=sensitive;
    this.#db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS observations(
      turn TEXT NOT NULL REFERENCES turns(id), part TEXT NOT NULL, length INTEGER NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(turn,part));
      CREATE TABLE IF NOT EXISTS events(
      turn TEXT NOT NULL REFERENCES turns(id), seq INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(turn,seq));
      CREATE TABLE IF NOT EXISTS gaps(turn TEXT PRIMARY KEY REFERENCES turns(id));`);
  }
  observe(turn:string,replies:{info:Json;parts:Json[]}[]) {
    const db=this.#db;
    if (db.prepare('SELECT 1 FROM gaps WHERE turn=?').get(turn)) return;
    let seq=Number(db.prepare('SELECT coalesce(max(seq),-1)+1 AS next FROM events WHERE turn=?').get(turn)!.next);
    const append=(event:Json)=>{
      if (seq>=32768) throw new HermesAdapterError('event_gap');
      db.prepare('INSERT INTO events VALUES(?,?,?)').run(turn,seq++,JSON.stringify(event));
    };
    const lookup=db.prepare('SELECT length,digest FROM observations WHERE turn=? AND part=?');
    const save=db.prepare('INSERT OR REPLACE INTO observations VALUES(?,?,?,?)');
    const gap=()=>{throw new HermesAdapterError('event_gap');};
    db.exec('BEGIN IMMEDIATE');
    try {
      const seen=new Set<string>();
      if (this.#sensitive) {
        const text=replies.flatMap(({parts})=>parts.filter(p=>p.type==='text' && !p.synthetic && !p.ignored &&
          typeof p.text==='string').map(p=>p.text)).join('');
        if (this.#sensitive(text)) return gap();
      }
      for (const {info,parts} of replies) for (const p of parts) {
        if (p.type!=='tool' && (p.type!=='text' || p.synthetic || p.ignored)) continue;
        if (typeof p.id!=='string' || !p.id || seen.has(p.id)) return gap();
        seen.add(p.id);
        const key=JSON.stringify([info.id,p.id,p.type]);
        if (this.#sensitive?.(key)) return gap();
        const prior=lookup.get(turn,key),length=Number(prior?.length??0);
        if (p.type==='text') {
          const text=p.text;
          if (typeof text!=='string' || !text.isWellFormed() || text.includes('\0')
            || text.length<length || (prior && hash(text.slice(0,length))!==prior.digest)) return gap();
          if (text.length===length) continue;
          const chars=[...text.slice(length)];
          for (let i=0;i<chars.length;i+=8192) append({event:'message.delta',delta:chars.slice(i,i+8192).join('')});
          save.run(turn,key,text.length,hash(text));
          continue;
        }
        if (!p.state || typeof p.state!=='object' || Array.isArray(p.state)) return gap();
        const state=object(p.state);
        if (state.status==='pending') continue;
        if (typeof p.callID!=='string' || this.#sensitive?.(p.callID) || !/^[a-zA-Z0-9_.:-]{1,256}$/u.test(p.callID)
          || typeof p.tool!=='string' || !/^[a-zA-Z0-9_.:-]{1,128}$/u.test(p.tool)) return gap();
        const tool={tool_call_id:p.callID,tool:p.tool};
        const fingerprint=hash(JSON.stringify(tool));
        if (prior && prior.digest!==fingerprint) return gap();
        if (!prior) {
          append({...tool,event:'tool.started'});
          save.run(turn,key,1,fingerprint);
        }
        if (state.status==='running' || length===2) continue;
        if (state.status!=='completed' && state.status!=='error') return gap();
        if (!state.time || typeof state.time!=='object' || Array.isArray(state.time)) return gap();
        const {start,end}=object(state.time);
        if (typeof start!=='number' || typeof end!=='number' || !Number.isSafeInteger(start)
          || !Number.isSafeInteger(end) || end<start || end-start>604800000) return gap();
        append({...tool,event:'tool.completed',error:state.status==='error',duration:(end-start)/1000});
        save.run(turn,key,2,fingerprint);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      if (!(error instanceof HermesAdapterError)) throw error;
      db.prepare('INSERT OR IGNORE INTO gaps VALUES(?)').run(turn);
    }
  }
  async *follow(turn:string,after:number|null,signal:AbortSignal,onOpen?:()=>void):AsyncGenerator<HermesNativeEvent> {
    let cursor=after??-1;
    if (!Number.isSafeInteger(cursor) || cursor< -1) throw Error('opencode_invalid_cursor');
    onOpen?.();
    for (;;) {
      signal.throwIfAborted();
      const rows=this.#db.prepare('SELECT seq,payload FROM events WHERE turn=? AND seq>? ORDER BY seq LIMIT 32').all(turn,cursor);
      for (const row of rows) {
        cursor=Number(row.seq);
        yield {...JSON.parse(String(row.payload)),run_id:turn,seq:cursor};
      }
      if (rows.length===32) continue;
      if (this.#db.prepare('SELECT 1 FROM gaps WHERE turn=?').get(turn)) throw new HermesAdapterError('event_gap');
      if (this.#db.prepare('SELECT outcome FROM turns WHERE id=?').get(turn)?.outcome) return;
      await delay(50,undefined,{signal});
    }
  }
}
