import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { NativeFault, validOutputApproval, type HermesApproval } from '../hermes/adapter.ts';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function refuse():never { throw new NativeFault('file_boundary','octop_write_refused'); }
function object(v:unknown) {
  if (!v || typeof v!=='object' || Array.isArray(v)) refuse();
  return v as Record<string,unknown>;
}
function one(v:unknown) {
  if (!Array.isArray(v) || v.length!==1) refuse();
  return object(v[0]);
}

// The native id is short and scoped to a thread. Bind it to this Attempt
// and compare the complete permitted write on every read and decision.
export function decode(turn:string,value:unknown) {
  const request=object(value), id=request.pending_id;
  const action=one(request.action_requests),review=one(request.review_configs);
  if (typeof id!=='string' || !/^[0-9a-f]{4}$/u.test(id) || action.name!=='write_file'
    || review.action_name!=='write_file' || !isDeepStrictEqual(review.allowed_decisions,['approve','reject'])) refuse();
  return {id,prompt:writePrompt(turn,id,action.args)};
}

export function writeParameters(value:unknown) {
  const path=object(value).file_path;
  if (typeof path!=='string') refuse();
  const attempt=/^\/harniqo-run-([0-9a-f-]{36})\/outputs\//u.exec(path)?.[1];
  if (!attempt) refuse();
  return writePrompt('run_'+attempt.replaceAll('-',''),'history',value).parametersSha256;
}

function writePrompt(turn:string,id:string,value:unknown) {
  const args=object(value);
  const attemptId=turn.slice(4).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u,'$1-$2-$3-$4-$5');
  const root='/harniqo-run-'+attemptId+'/outputs/';
  if (Object.keys(args).length!==2 || typeof args.file_path!=='string' || !args.file_path.startsWith(root)
    || typeof args.content!=='string' || !args.content.isWellFormed() || args.content.includes('\0')) refuse();
  const filename=args.file_path.slice(root.length),mediaType='application/octet-stream';
  const byteSize=Buffer.byteLength(args.content),contentSha256=hash(args.content);
  const parametersSha256=hash(JSON.stringify([attemptId,filename,mediaType,byteSize,contentSha256]));
  const prompt={attemptId,filename,mediaType,byteSize,contentSha256,parametersSha256,generation:1,
    promptId:hash(turn+':'+id).slice(0,32)};
  if (!validOutputApproval(prompt) || Buffer.byteLength(filename)>255) refuse();
  return prompt;
}
type Pending=ReturnType<typeof decode>;

export class OctopApprovals {
  readonly #db:DatabaseSync;
  readonly #directory:string;
  readonly #sensitive:((text:string)=>boolean)|undefined;
  constructor(db:DatabaseSync,directory:string,sensitive?:(text:string)=>boolean) {
    this.#sensitive=sensitive;
    this.#db=db;
    this.#directory=directory;
    db.exec(`CREATE TABLE IF NOT EXISTS output_requests(
      turn TEXT NOT NULL REFERENCES turns(id), id TEXT NOT NULL, parameters TEXT NOT NULL,
      decision TEXT, received INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(turn,id));
      CREATE UNIQUE INDEX IF NOT EXISTS one_pending ON output_requests(turn) WHERE decision IS NULL;`);
  }
  pause(turn:string,value:unknown) {
    const {id,prompt}=decode(turn,value);
    if (this.#sensitive?.(id) || this.#sensitive?.(prompt.filename)) refuse();
    if (this.#db.prepare('SELECT 1 FROM output_requests WHERE turn=? AND id=?').get(turn,id)) refuse();
    this.#db.prepare('INSERT INTO output_requests(turn,id,parameters) VALUES(?,?,?)').run(turn,id,prompt.parametersSha256);
  }
  waiting(turn:string) {
    return !!this.#db.prepare('SELECT 1 FROM output_requests WHERE turn=? AND decision IS NULL').get(turn);
  }
  async check(turn:string,history:{request:unknown;writes:string[]}) {
    const pending=decode(turn,history.request);
    const {prompt}=pending;
    this.verifyHistory(turn,history.writes,pending);
    const dir=join(this.#directory,'harniqo-run-'+prompt.attemptId,'outputs');
    if (await realpath(dir)!==dir || await lstat(join(dir,prompt.filename)).catch(error=>{
      if (error.code!=='ENOENT') throw error;
      return undefined;
    })) refuse();
    return pending;
  }
  claim(turn:string,pending:Pending,expected:HermesApproval,decision:'allow'|'deny') {
    if (!isDeepStrictEqual(expected,pending.prompt) || !['allow','deny'].includes(decision)) throw Error('octop_approval_mismatch');
    const claim=this.#db.prepare(`UPDATE output_requests SET decision=? WHERE turn=? AND id=? AND decision IS NULL
      AND EXISTS(SELECT 1 FROM turns WHERE id=? AND stopping=0 AND exited=0 AND outcome IS NULL)`)
      .run(decision,turn,pending.id,turn);
    if (claim.changes!==1) throw Error('octop_approval_stale');
  }
  receipt(turn:string,id:string) {
    this.#db.prepare('UPDATE output_requests SET received=1 WHERE turn=? AND id=? AND decision IS NOT NULL').run(turn,id);
  }
  verifyHistory(turn:string,writes:string[],pending?:Pending) {
    const rows=this.#db.prepare('SELECT id,parameters,decision,received FROM output_requests WHERE turn=? ORDER BY rowid').all(turn);
    if (rows.length!==writes.length || (pending && !rows.length)) refuse();
    for (const [i,row] of rows.entries()) {
      if (writes[i]!==row.parameters) refuse();
      // Before resume only the final write may be pending. Bind both the
      // native history and the still-visible approval card to that row.
      if (pending && i===rows.length-1) {
        if (row.decision!==null || row.received || row.id!==pending.id
          || row.parameters!==pending.prompt.parametersSha256) refuse();
      } else if (!row.received || row.decision===null) refuse();
    }
  }
  approvedFile(attemptId:string,file:{filename:string;mediaType:string;byteSize:number;sha256:string}) {
    const parameters=hash(JSON.stringify([attemptId,file.filename,file.mediaType,file.byteSize,file.sha256]));
    return !!this.#db.prepare(`SELECT 1 FROM output_requests r JOIN turns t ON t.id=r.turn
      WHERE r.turn=? AND r.parameters=? AND r.decision='allow' AND r.received=1
      AND t.exited=1 AND t.confirmed=1 AND t.stopping=0 AND t.next IS NOT NULL`)
      .get('run_'+attemptId.replaceAll('-',''),parameters);
  }
}
