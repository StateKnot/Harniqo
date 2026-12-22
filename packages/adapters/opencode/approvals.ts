import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { NativeFault, validOutputApproval, type HermesApproval } from '../hermes/adapter.ts';
import { hash, list, object, workspace, type Json, type OpenCodeServer } from './server.ts';

type Reply={info:Json;parts:Json[]};
type Pending={id:string;prompt:HermesApproval;fingerprint:string};
const attempt=(id:string)=>id.slice(4).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u,'$1-$2-$3-$4-$5');

function fingerprint(turn:string,call:Json,pattern:string,parameters:string) {
  return hash(JSON.stringify([turn,call.sessionID,call.messageID,call.callID,pattern,parameters]));
}
function parameters(attemptId:string,filename:string,mediaType:string,byteSize:number,contentSha256:string) {
  return hash(JSON.stringify([attemptId,filename,mediaType,byteSize,contentSha256]));
}

export class OutputApprovals {
  readonly #db:DatabaseSync;
  readonly #server:OpenCodeServer;
  readonly #directory:string;
  readonly #sensitive:((text:string)=>boolean)|undefined;
  constructor(db:DatabaseSync,server:OpenCodeServer,directory:string,sensitive?:(text:string)=>boolean) {
    this.#sensitive=sensitive;
    this.#db=db;
    this.#server=server;
    this.#directory=directory;
    db.exec(`CREATE TABLE IF NOT EXISTS output_requests(
      id TEXT PRIMARY KEY, turn TEXT NOT NULL REFERENCES turns(id), fingerprint TEXT NOT NULL,
      filename TEXT NOT NULL, parameters TEXT NOT NULL, decision TEXT, received INTEGER NOT NULL DEFAULT 0);`);
  }

  async #decode(id:string,request:Json,turn:string,replies:Reply[],worktree:string):Promise<Pending|undefined> {
    const tool=object(request.tool??{}),meta=object(request.metadata??{});
    const calls=replies.flatMap(r=>r.parts).filter(p=>p.type==='tool' && p.callID===tool.callID);
    const call=calls[0];
    if (request.permission!=='edit' || typeof tool.callID!=='string' || !tool.callID || calls.length!==1
      || !call || call.tool!=='write' || call.messageID!==tool.messageID || object(call.state).status!=='running') return;
    const args=object(object(call.state).input);
    const attemptId=attempt(turn);
    const relative='harniqo-run-'+attemptId+'/outputs/';
    if (typeof meta.filepath!=='string' || !meta.filepath.startsWith(workspace+'/'+relative)
      || typeof args.content!=='string' || !args.content.isWellFormed() || args.content.includes('\0')) return;
    const filename=meta.filepath.slice((workspace+'/'+relative).length);
    const pattern=worktree==='/'?meta.filepath.slice(1):relative+filename;
    if (typeof args.filePath!=='string' || ![relative+filename,'./'+relative+filename,meta.filepath].includes(args.filePath)
      || !isDeepStrictEqual(request.patterns,[pattern]) || /[*?\[\]{}]/u.test(filename) || Buffer.byteLength(filename)>255) return;
    const mediaType='application/octet-stream',byteSize=Buffer.byteLength(args.content),contentSha256=hash(args.content);
    const parametersSha256=parameters(attemptId,filename,mediaType,byteSize,contentSha256);
    const prompt={attemptId,filename,mediaType,byteSize,contentSha256,parametersSha256,generation:1,promptId:hash(id).slice(0,32)};
    if (!validOutputApproval(prompt)) return;
    const directory=join(this.#directory,relative.slice(0,-1));
    if (await realpath(directory)!==directory) return;
    // Only new regular output names. Never authorize a replacement or follow a link.
    if (await lstat(join(directory,filename)).catch(error=>{
      if (error.code!=='ENOENT') throw error;
      return undefined;
    })) return;
    return {id,prompt,fingerprint:fingerprint(turn,call,pattern,parametersSha256)};
  }

  async pending(turn:string,session:string,replies:Reply[],signal:AbortSignal) {
    const requests=list(await this.#server.call('/permission',signal)).filter(r=>r.sessionID===session);
    if (!requests.length) return;
    const project=object(await this.#server.call('/project/current',signal));
    if (project.worktree!=='/' && project.worktree!==workspace) throw Error('opencode_project_mismatch');
    for (const request of requests) {
      const id=request.id;
      if (typeof id!=='string' || !/^per_[A-Za-z0-9]{26}$/u.test(id)) throw Error('opencode_permission_invalid');
      // A new native request may race the preceding history snapshot.
      const tool=object(request.tool??{});
      if (typeof tool.callID==='string' && !replies.some(r=>r.parts.some(p=>p.type==='tool' && p.callID===tool.callID))) continue;
      const item=await this.#decode(id,request,turn,replies,project.worktree);
      if (!item || this.#sensitive?.(id) || this.#sensitive?.(item.prompt.filename)) {
        // Reject unsupported edits. No approval for a different tool, path or Attempt.
        if (await this.#server.call('/permission/'+id+'/reply',signal,{reply:'reject'})!==true) throw Error('opencode_reject_unconfirmed');
        throw new NativeFault('file_boundary','opencode_write_refused');
      }
      this.#db.prepare('INSERT OR IGNORE INTO output_requests(id,turn,fingerprint,filename,parameters) VALUES(?,?,?,?,?)')
        .run(id,turn,item.fingerprint,item.prompt.filename,item.prompt.parametersSha256);
      const row=this.#db.prepare('SELECT * FROM output_requests WHERE id=?').get(id);
      if (row?.turn!==turn || row.fingerprint!==item.fingerprint) throw new NativeFault('file_boundary','opencode_approval_changed');
      if (!row.decision) return item;
    }
  }

  async decide(turn:string,pending:Pending|undefined,expected:HermesApproval,decision:'allow'|'deny',deadline:number,signal:AbortSignal) {
    if (!pending || !isDeepStrictEqual(pending.prompt,expected) || !['allow','deny'].includes(decision)) throw Error('opencode_approval_mismatch');
    signal.throwIfAborted();
    const remaining=deadline-Date.now();
    if (!Number.isSafeInteger(remaining) || remaining<=0 || remaining>45000) throw Error('opencode_approval_expired');
    const claim=this.#db.prepare(`UPDATE output_requests SET decision=? WHERE id=? AND turn=? AND decision IS NULL
      AND EXISTS(SELECT 1 FROM turns WHERE id=? AND outcome IS NULL)`).run(decision,pending.id,turn,turn);
    if (claim.changes!==1) throw Error('opencode_approval_stale');
    const receipt=await this.#server.call('/permission/'+pending.id+'/reply',
      AbortSignal.any([signal,AbortSignal.timeout(remaining)]),{reply:decision==='allow'?'once':'reject'});
    if (receipt!==true) throw Error('opencode_approval_unconfirmed');
    this.#db.prepare('UPDATE output_requests SET received=1 WHERE id=?').run(pending.id);
    return {resolved:true as const};
  }

  // After reject, OpenCode 1.19.5 can end on tool-calls without a final
  // text reply. Match the exact acknowledged denial, including tool input.
  deniedWrite(turn:string,last:Reply) {
    const tools=last.parts.filter(p=>p.type==='tool');
    const call=tools[0];
    if (tools.length!==1 || !call || call.tool!=='write' || object(call.state).status!=='error') return false;
    return this.confirmedWrite(turn,call,'deny');
  }

  confirmedWrite(turn:string,call:Json,decision:'allow'|'deny') {
    const {filePath,content}=object(object(call.state).input??{});
    if (typeof filePath!=='string' || typeof content!=='string' || !content.isWellFormed()) return false;
    const filename=filePath.slice(filePath.lastIndexOf('/')+1);
    const relative='harniqo-run-'+attempt(turn)+'/outputs/'+filename;
    if (![relative,'./'+relative,workspace+'/'+relative].includes(filePath)) return false;
    const digest=parameters(attempt(turn),filename,'application/octet-stream',Buffer.byteLength(content),hash(content));
    return !!this.#db.prepare(`SELECT 1 FROM output_requests WHERE turn=? AND fingerprint IN (?,?)
      AND decision=? AND received=1`).get(turn,fingerprint(turn,call,relative,digest),
        fingerprint(turn,call,workspace.slice(1)+'/'+relative,digest),decision);
  }

  approvedFile(attemptId:string,file:{filename:string;mediaType:string;byteSize:number;sha256:string}) {
    const digest=parameters(attemptId,file.filename,file.mediaType,file.byteSize,file.sha256);
    return !!this.#db.prepare(`SELECT 1 FROM output_requests WHERE turn=? AND filename=? AND parameters=?
      AND decision='allow' AND received=1`).get('run_'+attemptId.replaceAll('-',''),file.filename,digest);
  }
}
