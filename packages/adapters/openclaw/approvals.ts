import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { validOutputApproval, type HermesApproval } from '../hermes/adapter.ts';
import { digest, object, type Gateway } from './gateway.ts';

export function prepareApprovals(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS output_requests(
    id TEXT PRIMARY KEY, turn TEXT NOT NULL REFERENCES turns(id), fingerprint TEXT NOT NULL,
    filename TEXT NOT NULL, parameters TEXT NOT NULL, decision TEXT, received INTEGER DEFAULT 0);`);
}

function decode(row:unknown,turn:string,session:string) {
  const {approvalKind,id,createdAtMs,expiresAtMs,request}=object(row);
  if (approvalKind!=='plugin' || typeof id!=='string' || !/^plugin:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id)
    || typeof createdAtMs!=='number' || !Number.isSafeInteger(createdAtMs) || createdAtMs>Date.now()+1000
    || typeof expiresAtMs!=='number' || !Number.isSafeInteger(expiresAtMs) || expiresAtMs<=Date.now()
    || expiresAtMs<=createdAtMs || expiresAtMs-createdAtMs>45000) return;
  const r=object(request);
  if (r.sessionKey!==session || r.agentId!=='main' || r.pluginId!=='harniqo-output' || r.toolName!=='harniqo_write_output'
    || r.title!=='Harniqo output' || !Array.isArray(r.allowedDecisions) || r.allowedDecisions.length!==2
    || !r.allowedDecisions.includes('allow-once') || !r.allowedDecisions.includes('deny')
    || typeof r.description!=='string' || !/^harniqo\.output\.v1 [A-Za-z0-9_-]{1,460}$/u.test(r.description)) return;
  const encoded=r.description.slice('harniqo.output.v1 '.length);
  const raw=Buffer.from(encoded,'base64url').toString('utf8');
  if (Buffer.from(raw).toString('base64url')!==encoded) return;
  const tuple:unknown=JSON.parse(raw);
  if (!Array.isArray(tuple) || tuple.length!==5 || JSON.stringify(tuple)!==raw) return;
  const [attemptId,filename,mediaType,byteSize,contentSha256]=tuple;
  const prompt={promptId:id.slice(7).replaceAll('-',''),generation:createdAtMs,attemptId,
    filename,mediaType,byteSize,contentSha256,parametersSha256:digest(raw)};
  if (!validOutputApproval(prompt) || mediaType!=='application/octet-stream' || turn!=='run_'+attemptId.replaceAll('-','')) return;
  return {id,prompt,expiresAtMs,fingerprint:digest(JSON.stringify([createdAtMs,expiresAtMs,session,r.toolCallId,raw]))};
}

export async function pendingOutput(db:DatabaseSync,rpc:Gateway,turn:string,session:string,signal:AbortSignal,sensitive?:(text:string)=>boolean) {
  const {pending}=await rpc.request('plugin.approval.list',{},signal);
  for (const row of pending as unknown[]) {
    const item=decode(row,turn,session);
    if (!item || sensitive?.(item.prompt.filename) || sensitive?.(item.id)) continue;
    const {id,prompt,fingerprint}=item;
    db.prepare('INSERT OR IGNORE INTO output_requests(id,turn,fingerprint,filename,parameters) VALUES(?,?,?,?,?)')
      .run(id,turn,fingerprint,prompt.filename,prompt.parametersSha256);
    const stored=db.prepare('SELECT * FROM output_requests WHERE id=?').get(id);
    if (stored?.turn!==turn || stored.fingerprint!==fingerprint) throw Error('gateway_approval_changed');
    if (!stored.decision) return item;
  }
}

export async function decideOutput(db:DatabaseSync,rpc:Gateway,turn:string,session:string,expected:HermesApproval,
  decision:'allow'|'deny',deadline:number,signal:AbortSignal,sensitive?:(text:string)=>boolean) {
  const current=await pendingOutput(db,rpc,turn,session,signal,sensitive);
  if (!current || !isDeepStrictEqual(current.prompt,expected) || !['allow','deny'].includes(decision)) {
    throw Error('gateway_approval_mismatch');
  }
  signal.throwIfAborted();
  const remaining=Math.min(deadline,current.expiresAtMs)-Date.now();
  if (!Number.isSafeInteger(remaining) || remaining<=0) throw Error('gateway_approval_expired');
  // Persist the one-shot claim before the RPC, including across a lost response.
  const result=db.prepare(`UPDATE output_requests SET decision=? WHERE id=? AND turn=? AND decision IS NULL
    AND EXISTS (SELECT 1 FROM turns WHERE id=? AND terminal IS NULL AND outcome IS NULL)`)
    .run(decision,current.id,turn,turn);
  if (result.changes!==1) throw Error('gateway_approval_stale');
  const ack=await rpc.request('plugin.approval.resolve',{id:current.id,decision:decision==='allow'?'allow-once':'deny'},
    AbortSignal.any([signal,AbortSignal.timeout(remaining)]));
  if (ack.ok!==true) throw Error('gateway_approval_unconfirmed');
  db.prepare('UPDATE output_requests SET received=1 WHERE id=?').run(current.id);
  return {resolved:true as const};
}
