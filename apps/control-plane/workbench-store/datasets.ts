import { createHash } from 'node:crypto';
import { sql,type Kysely,type Transaction } from 'kysely';
import type { DatasetImport,DatasetSample,DatasetVersion,EvaluationProject,PublishDataset } from '@harniqo/client/runtime';
import { checkFile } from '../workbench-assets/store.ts';
import { manifestHash } from './execution-manifest.ts';
import { checkMembership,inScope,RunStoreError,type Principal,type ProjectPrincipal } from './index.ts';

type Db=Kysely<unknown>;
type Tx=Transaction<unknown>;
export const datasetFields=sql`id,organization_id,project_id,author_id,name,license,confidential,version,previous_id,task_count,sha256,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`;

export function evaluationProjects(db:Db,actor:Principal,after:string|null,limit:number,projectId:string|null=null) {
  return inScope(db,actor,async tx=>{
    const {rows}=await sql<EvaluationProject>`SELECT organization_id,project_id,can_manage_deployments AS can_publish,can_submit
      FROM harniqo.project_memberships WHERE organization_id=${actor.organizationId} AND principal_id=${actor.principalId}
        AND can_read AND (${projectId}::uuid IS NULL OR project_id=${projectId}::uuid)
        AND (${after}::uuid IS NULL OR project_id>${after}) ORDER BY project_id LIMIT ${limit+1}`.execute(tx);
    return {items:rows.slice(0,limit),next_cursor:rows.length>limit?rows[limit-1]!.project_id:null};
  });
}

export function listDatasets(db:Db,scope:ProjectPrincipal,after:string|null,limit:number) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {organizationId:org,projectId:pid}=scope;
    const {rows}=await sql<DatasetVersion>`SELECT ${datasetFields} FROM harniqo.dataset_versions
      WHERE organization_id=${org} AND project_id=${pid} AND (${after}::uuid IS NULL OR (created_at,id)<
      (SELECT created_at,id FROM harniqo.dataset_versions WHERE organization_id=${org} AND project_id=${pid} AND id=${after}))
      ORDER BY created_at DESC,id DESC LIMIT ${limit+1}`.execute(tx);
    return {items:rows.slice(0,limit),next_cursor:rows.length>limit?rows[limit-1]!.id:null};
  });
}

export function readDataset(db:Db,scope:ProjectPrincipal,id:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<DatasetVersion & {tasks:DatasetSample[]|null}>`SELECT ${datasetFields},
      harniqo.dataset_samples(project_id,id) AS tasks FROM harniqo.dataset_versions
      WHERE (organization_id,project_id,id)=(${scope.organizationId},${scope.projectId},${id})`.execute(tx);
    if(!rows[0]) throw new RunStoreError('NOT_FOUND');
    const {tasks,...version}=rows[0];
    return {version,tasks};
  });
}

function validate(dataset:DatasetImport):DatasetSample[] {
  const invalid=()=>new RunStoreError('VALIDATION_FAILED');
  const usable=(s:string)=>s.isWellFormed()&&!s.includes('\0');
  if([dataset.name,dataset.license].some(s=>!usable(s)||s!==s.trim()||/[\p{Cc}\p{Cf}]/u.test(s))
    || Buffer.byteLength(JSON.stringify(dataset))>1048576) throw invalid();
  const ids=new Set<string>();
  return dataset.tasks.map(({verifier,judge,files,...task})=>{
    if(ids.has(task.id)||!usable(task.prompt)||!usable(task.success_condition)) throw invalid();
    ids.add(task.id);
    const policy=verifier.kind==='judge' && 'rubric' in verifier ? verifier : judge;
    if((judge && (verifier.kind==='judge'||verifier.kind==='human')) ||
      policy?.rubric.some(text=>!usable(text)||text.trim()!==text||/[\p{Cc}\p{Cf}]/u.test(text))) throw invalid();
    if(verifier.kind==='exact_text' && !usable(verifier.expected)) throw invalid();
    if(verifier.kind==='artifact_sha256') checkFile({...verifier,media_type:'application/octet-stream',size_bytes:0});
    if(verifier.kind==='browser' && 'checks' in verifier) {
      const page=files[0];
      if(files.length!==1 || !page || page.filename!=='page.html' || page.sha256!==verifier.page_sha256 ||
        page.size_bytes<1 || page.size_bytes>131072) throw invalid();
      try {
        const html=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(page.base64,'base64'));
        if(!usable(html)||!html.trim()) throw invalid();
      } catch {throw invalid();}
      for(const check of verifier.checks) {
        if(typeof check.expected==='string' && !usable(check.expected)) throw invalid();
      }
    }
    if(verifier.kind==='code' && 'cases' in verifier) {
      checkFile({filename:verifier.filename,media_type:'application/octet-stream',size_bytes:0,sha256:'0'.repeat(64)});
      const inputs=new Set<string>();
      for(const test of verifier.cases) {
        if(!usable(test.stdin)||!usable(test.expected)||inputs.has(test.stdin)) throw invalid();
        inputs.add(test.stdin);
      }
    }
    if(verifier.kind==='file' && 'checks' in verifier) {
      checkFile({filename:verifier.filename,media_type:'application/octet-stream',size_bytes:0,sha256:'0'.repeat(64)});
      if(!verifier.filename.toLowerCase().endsWith('.'+verifier.format)) throw invalid();
      for(const check of verifier.checks) {
        if(Object.values(check).some(v=>typeof v==='string' && !usable(v))) throw invalid();
        if('address' in check) {
          const col=check.address.match(/^[A-Z]+/u)?.[0];
          if(!col || (col.length===3 && col>'XFD') || Number(check.address.slice(col.length))>1048576) throw invalid();
          if(check.op==='formula' && check.expected.startsWith('=')) throw invalid();
        }
      }
    }
    const names=new Set<string>();
    const inputs=files.map(({base64,...file})=>{
      checkFile({...file,media_type:'application/octet-stream'});
      const name=file.filename.normalize('NFC').toLowerCase();
      const bytes=Buffer.from(base64,'base64');
      if(names.has(name)||bytes.length!==file.size_bytes||bytes.toString('base64')!==base64||
        createHash('sha256').update(bytes).digest('hex')!==file.sha256) throw invalid();
      names.add(name);
      return file;
    });
    return {...task,...(policy?{judge_sha256:manifestHash([task.success_condition,policy])}:{}),files:inputs,verifier:verifier.kind,input_sha256:manifestHash([task.prompt,inputs]),
      verifier_sha256:manifestHash([task.success_condition,verifier])};
  });
}

async function authorize(tx:Tx,scope:ProjectPrincipal) {
  const grant=await sql`SELECT FROM harniqo.project_memberships WHERE
    (organization_id,project_id,principal_id)=(${scope.organizationId},${scope.projectId},${scope.principalId})
    AND can_read AND can_manage_deployments`.execute(tx);
  if(!grant.rows.length) throw new RunStoreError('FORBIDDEN');
}

async function inspect(tx:Tx,scope:ProjectPrincipal,dataset:DatasetImport) {
  const tasks=validate(dataset);
  const sha256=manifestHash(dataset);
  const {organizationId:org,projectId:pid}=scope;
  const {name,license,confidential}=dataset;
  const {rows}=await sql<DatasetVersion>`SELECT ${datasetFields} FROM harniqo.dataset_versions
    WHERE organization_id=${org} AND project_id=${pid} AND name=${name}
    ORDER BY (sha256=${sha256}) DESC,version DESC LIMIT 1`.execute(tx);
  const last=rows[0];
  const existing=last?.sha256===sha256?last:undefined;
  return {existing,preview:{organization_id:org,project_id:pid,name,license,confidential,sha256,tasks,
    task_count:tasks.length,existing_id:existing?.id??null,version:existing?.version??(last?.version??0)+1,
    previous_id:existing?existing.previous_id:last?.id??null}};
}

export function previewDataset(db:Db,scope:ProjectPrincipal,dataset:DatasetImport) {
  return inScope(db,scope,async tx=>{
    await authorize(tx,scope);
    return (await inspect(tx,scope,dataset)).preview;
  });
}

export function publishDataset(db:Db,scope:ProjectPrincipal,key:string,body:PublishDataset) {
  return inScope(db,scope,async tx=>{
    await authorize(tx,scope);
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    // Serialize publications per project so both name revisions and command retries see the committed winner.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${pid}::uuid::text,84))`.execute(tx);
    const {preview:p,existing}=await inspect(tx,scope,body.dataset);
    const requestHash=manifestHash(body);
    const prior=(await sql<{request_hash:string;version_id:string}>`SELECT request_hash,version_id FROM harniqo.dataset_publications
      WHERE (organization_id,project_id,author_id,request_key)=(${org},${pid},${actor},${key})`.execute(tx)).rows[0];
    if(prior && (prior.request_hash!==requestHash||prior.version_id!==existing?.id))
      throw new RunStoreError('IDEMPOTENCY_CONFLICT');
    if(p.sha256!==body.sha256 || p.previous_id!==body.previous_id) throw new RunStoreError('REVISION_CONFLICT');
    if(prior) return existing!;
    let version=existing;
    if(!version) {
      version=(await sql<DatasetVersion>`INSERT INTO harniqo.dataset_versions
        (organization_id,project_id,author_id,name,license,confidential,version,previous_id,task_count,sha256)
        VALUES(${org},${pid},${actor},${p.name},${p.license},${p.confidential},${p.version},${p.previous_id},${p.task_count},${p.sha256})
        RETURNING ${datasetFields}`.execute(tx)).rows[0]!;
      await sql`INSERT INTO harniqo.dataset_material(organization_id,project_id,id,samples,document)
        VALUES(${org},${pid},${version.id},${JSON.stringify(p.tasks)}::jsonb,${JSON.stringify(body.dataset)}::jsonb)`.execute(tx);
    }
    await sql`INSERT INTO harniqo.dataset_publications(organization_id,project_id,author_id,request_key,request_hash,version_id)
      VALUES(${org},${pid},${actor},${key},${requestHash},${version.id})`.execute(tx);
    return version;
  });
}
