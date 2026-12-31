import {createHash} from 'node:crypto';
import {sql,type Kysely} from 'kysely';
import {contractValidator} from '@harniqo/contracts/validation';
import {taskTarHeader,validComparisonReport,validExperimentReport,validTaskExportReceipt,
  validDispositionImpact,type TaskExportRequest,type TaskExportReceipt} from '@harniqo/client/runtime';
import {checkMembership,inScope,readRunEvents,readRunSnapshot,RunStoreError,type ProjectPrincipal} from '../workbench-store/index.ts';
import {taskDisposition} from '../workbench-store/retention.ts';
import {comparisonReport} from '../workbench-store/comparison-reuse.ts';
import {experimentReport} from '../workbench-store/experiment-report.ts';
import {checkedBytes,type FileMetadata} from './store.ts';
import type {ObjectStore} from './object-store.ts';

type Db=Kysely<unknown>;
type Asset=FileMetadata & {kind:'inputs'|'artifacts';id:string;attempt_id:string|null;object_key:string|null};
type Context={audit:unknown[];comparison_id:string|null;experiment_id:string|null};
const snapshotValid=contractValidator<{last_seq:number;events_pruned_through:number;run:{id:string;session_id:string;
  input_snapshot_id:string;scope:{organization_id:string;project_id:string}}}>('RunSnapshot');
const pageValid=contractValidator<{run_id:string;events:{run_id:string;seq:number;source?:{run_id:string;
  scope:{organization_id:string;project_id:string}}}[];next_after:number;has_more:boolean}>('EventPage');
const changed=()=>new RunStoreError('REVISION_CONFLICT');
const invalid=()=>new RunStoreError('UPSTREAM_UNAVAILABLE');

export async function prepareTaskExport(db:Db,scope:ProjectPrincipal,anchor:string,key:string,query:TaskExportRequest) {
  const impact=await taskDisposition(db,scope,anchor,key,{action:'preview',scope:query.scope,confirmation:null});
  if(!validDispositionImpact(impact)||impact.confirmation!==query.confirmation||impact.committed) throw changed();
  return impact;
}

async function related(db:Db,scope:ProjectPrincipal,runId:string,snapshotId:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    const context=(await sql<{value:Context|null}>`SELECT harniqo.task_export_context(${pid},${runId}) AS value`.execute(tx)).rows[0]?.value;
    if(!context) throw changed();
    const {rows}=await sql<Asset>`
      WITH files AS (
        SELECT 'inputs' AS kind,u.id,NULL::uuid AS attempt_id,u.filename,u.media_type,u.size_bytes,u.sha256,
          CASE WHEN u.state='ready' THEN u.object_key END AS object_key,f.ordinal
        FROM harniqo.input_snapshot_files f JOIN harniqo.workbench_uploads u ON u.id=f.file_id
        WHERE (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(${org},${pid},${actor},${snapshotId})
        UNION ALL
        SELECT 'artifacts',a.id,a.attempt_id,a.filename,a.media_type,a.size_bytes,a.sha256,a.object_key,0
        FROM harniqo.workbench_artifacts a WHERE
          (a.organization_id,a.project_id,a.principal_id,a.run_id)=(${org},${pid},${actor},${runId})
      )
      SELECT f.kind,f.id,f.attempt_id,f.filename,f.media_type,f.size_bytes::float8 AS size_bytes,f.sha256,o.object_key
      FROM files f LEFT JOIN harniqo.workbench_objects o ON o.object_key=f.object_key
        AND (o.organization_id,o.project_id,o.principal_id)=(${org},${pid},${actor})
        AND o.state='registered' AND o.published_at IS NOT NULL AND o.sha256=f.sha256 AND o.size_bytes=f.size_bytes
        AND CASE WHEN f.kind='inputs' THEN o.upload_id=f.id ELSE o.run_id=${runId} AND o.attempt_id=f.attempt_id END
      ORDER BY f.kind,f.ordinal,f.id`.execute(tx);
    if(rows.some(row=>!row.object_key)) throw invalid();
    return {context,files:rows};
  });
}

// Incrementally hash the archive including headers and padding. The final
// receipt is emitted only after every reader, content hash and scope check.
export async function* taskArchive(db:Db,store:ObjectStore,scope:ProjectPrincipal,anchor:string,key:string,
  impact:Awaited<ReturnType<typeof prepareTaskExport>>,signal:AbortSignal,authorize:()=>Promise<void>) {
  const {organizationId:org,projectId:pid,principalId:actor}=scope;
  const sameScope=(value:{organization_id:string;project_id:string})=>value.organization_id===org&&value.project_id===pid;
  const ids=await inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    return (await sql<{id:string}>`SELECT id FROM harniqo.runs WHERE
      (organization_id,project_id,principal_id,session_id)=(${org},${pid},${actor},${impact.session_id})
      AND (${impact.scope==='session'} OR id=${anchor}) ORDER BY accepted_at,id`.execute(tx)).rows.map(r=>r.id);
  });
  if(ids.length!==impact.runs||!ids.includes(anchor)) throw changed();
  const hash=createHash('sha256');
  const paths=new Set<string>();
  const files=new Map<string,string>();
  const reports=new Set<string>();
  let pruned=0,audits=0,traces=0;
  async function* entry(path:string,size:number,body:AsyncIterable<Uint8Array>|Uint8Array[]) {
    signal.throwIfAborted();
    if(paths.has(path)) throw invalid();
    paths.add(path);
    const header=taskTarHeader(path,size);
    hash.update(header);
    yield header;
    for await(const bytes of body) {
      signal.throwIfAborted();
      hash.update(bytes);
      yield bytes;
    }
    const pad=Buffer.alloc((512-size%512)%512);
    if(pad.length) {hash.update(pad);yield pad;}
  }
  function document(path:string,value:unknown) {
    const bytes=Buffer.from(JSON.stringify(value)+'\n');
    return entry(path,bytes.length,[bytes]);
  }
  const identity={format:'harniqo.tasks.v1' as const,scope:impact.scope,run_id:anchor,session_id:impact.session_id,
    confirmation:impact.confirmation,runs:ids.length};
  yield* document('manifest.json',{...identity,organization_id:org,project_id:pid,run_ids:ids});
  for(const id of ids) {
    signal.throwIfAborted();
    const snapshot=await readRunSnapshot(db,scope,id,true,true);
    if(!snapshotValid(snapshot)||snapshot.run.id!==id||snapshot.run.session_id!==impact.session_id||
      !sameScope(snapshot.run.scope)||snapshot.events_pruned_through>snapshot.last_seq) throw invalid();
    const {context,files:assets}=await related(db,scope,id,snapshot.run.input_snapshot_id);
    audits+=context.audit.length;
    const prefix='runs/'+id+'/';
    const descriptors=assets.map(({kind,id,attempt_id,filename,media_type,size_bytes,sha256})=>
      ({path:kind+'/'+id+'.bin',id,attempt_id,filename,media_type,size_bytes,sha256}));
    yield* document(prefix+'record.json',{snapshot,...context,files:descriptors});
    let after=snapshot.events_pruned_through;
    if(after) pruned++;
    if(after<snapshot.last_seq) traces++;
    while(after<snapshot.last_seq) {
      signal.throwIfAborted();
      const page=await readRunEvents(db,scope,id,after,16,true);
      if(!pageValid(page)||page.run_id!==id||!page.events.length||page.next_after!==after+page.events.length
        ||page.next_after>snapshot.last_seq||page.has_more!==(page.next_after<snapshot.last_seq)
        ||page.events.some((event,index)=>event.seq!==after+index+1||event.run_id!==id||
          (event.source&&(event.source.run_id!==id||!sameScope(event.source.scope))))) throw changed();
      yield* document(prefix+'events-'+(after+1)+'.json',page);
      after=page.next_after;
    }
    for(const file of assets) {
      const path=file.kind+'/'+file.id+'.bin';
      if(files.has(path)) {
        if(files.get(path)!==file.sha256) throw changed();
        continue;
      }
      await authorize();
      const body=await store.get(file.object_key!,signal);
      yield* entry(path,file.size_bytes,checkedBytes(body,file,signal,authorize));
      files.set(path,file.sha256);
    }
    for(const [kind,reportId] of [['comparison',context.comparison_id],['experiment',context.experiment_id]] as const) {
      if(!reportId) continue;
      const path='reports/'+kind+'-'+reportId+'.json';
      if(reports.has(path)) continue;
      await authorize();
      const report=kind==='comparison'?await comparisonReport(db,scope,reportId):await experimentReport(db,scope,reportId,store);
      if(kind==='comparison'?!validComparisonReport(report)||report.comparison_id!==reportId||!sameScope(report):
        !validExperimentReport(report)||report.progress.experiment_id!==reportId||report.usage.experiment_id!==reportId) throw invalid();
      yield* document(path,report);
      reports.add(path);
    }
  }
  const counts=impact.categories;
  if(audits!==counts.audit.total||traces!==counts.traces.total||reports.size!==counts.reports.total||
    files.size!==counts.inputs.total+counts.artifacts.total) throw changed();
  await prepareTaskExport(db,scope,anchor,key,impact);
  await authorize();
  signal.throwIfAborted();
  const receipt:TaskExportReceipt={...identity,entries:paths.size,pruned_runs:pruned,sha256:hash.digest('hex')};
  const bytes=Buffer.from(JSON.stringify(receipt)+'\n');
  if(!validTaskExportReceipt(receipt)||bytes.length>512) throw invalid();
  yield Buffer.concat([taskTarHeader('receipt.json',bytes.length),bytes,Buffer.alloc(1536-bytes.length)]);
}
