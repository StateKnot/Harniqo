import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatasetImport,DatasetDetail,DatasetPage,DatasetPreview,DatasetVersion,EvaluationProjects } from '@harniqo/client/runtime';
import type { DedicatedEnvironment } from '../workbench-worker/dedicated-fixture.integration.ts';

export async function verifyDatasets(env:DedicatedEnvironment,project:string) {
  const {organizationId,http,bearer,other}=env;
  const path='/v1/organizations/'+organizationId+'/projects/'+project+'/datasets';
  const dataset:DatasetImport=JSON.parse(readFileSync(new URL('../../desktop/src/renderer/dataset-starter.json',import.meta.url),'utf8'));
  const first=dataset.tasks[0]!;
  const preview=(data:unknown,token=bearer)=>http(path+'/preview',token,data,randomUUID());
  const read=async<T>(response:Promise<Response>)=>{
    const res=await response;
    assert.equal(res.status,200,await res.clone().text());
    return await res.json() as T;
  };
  assert.equal((await http(path,other)).status,403);
  assert.equal((await preview(dataset,other)).status,403);
  const scopes=await read<EvaluationProjects>(http('/v1/workbench/evaluation-projects',bearer));
  assert.ok(scopes.items.some(i=>i.project_id===project && i.can_publish));
  for(const tasks of [[first,first],[{...first,files:[{...first.files[0],base64:'QQ=='}]}],
    [{...first,files:[{...first.files[0],sha256:'f'.repeat(64)}]}],[{...first,verifier:{kind:'code'}}],
    [{...first,files:[...first.files,...first.files]}],[{...first,prompt:'\0'}]])
    assert.equal((await preview({...dataset,tasks})).status,400);
  const inspect=async(data:DatasetImport)=>{
    const value=await read<DatasetPreview>(preview(data));
    assert.doesNotMatch(JSON.stringify(value),/"base64"|"expected"/u);
    assert.equal(value.tasks.length,20);
    assert.equal(new Set(value.tasks.map(t=>t.input_sha256)).size,20);
    return {dataset:data,sha256:value.sha256,previous_id:value.previous_id};
  };
  const initial=await inspect(dataset);
  assert.equal(initial.previous_id,null);
  const key=randomUUID();
  const publish=(data:unknown,k:string=randomUUID())=>http(path,bearer,data,k);
  assert.equal((await publish({...initial,sha256:'0'.repeat(64)})).status,409);
  const [v1,replay,again]=await Promise.all([key,key,randomUUID()].map(k=>read<DatasetVersion>(publish(initial,k))));
  assert.ok(v1);
  assert.deepEqual(replay,v1);
  assert.deepEqual(again,v1);
  assert.equal(v1.version,1);
  const changed=await inspect({...dataset,confidential:true});
  const stale=await inspect({...dataset,license:'internal'});
  assert.equal(changed.previous_id,v1.id);
  assert.equal((await publish(changed,key)).status,409);
  const v2=await read<DatasetVersion>(publish(changed));
  assert.equal((await publish(stale)).status,409);
  assert.equal(v2.version,2);
  assert.deepEqual(await read<DatasetVersion>(publish(await inspect(dataset))),v1);
  const page=await read<DatasetPage>(http(path+'?limit=1',bearer));
  assert.deepEqual(page,{items:[v2],next_cursor:v2.id});
  assert.deepEqual(await read<DatasetPage>(http(path+'?cursor='+v2.id,bearer)),{items:[v1],next_cursor:null});
  const detail=await read<DatasetDetail>(http(path+'/'+v2.id,bearer));
  assert.equal(detail.tasks?.length,20);
  assert.doesNotMatch(JSON.stringify(detail),/"base64"|"expected"/u);
  assert.equal((await http(path+'/'+v2.id,other)).status,403);
  assert.equal((await http(path.replace(project,randomUUID())+'/'+v2.id,bearer)).status,403);
  assert.equal((await http(path.replace(organizationId,randomUUID())+'/'+v2.id,bearer)).status,403);
  const docs:DatasetImport=JSON.parse(readFileSync(new URL('../../desktop/src/renderer/dataset-documents.json',import.meta.url),'utf8'));
  const review=await read<DatasetPreview>(preview(docs));
  assert.doesNotMatch(JSON.stringify(review),/"checks"|"expected"/);
  assert.equal(review.tasks.length,4);
  assert.ok(review.tasks.every(t=>t.verifier==='file'));
  const csv=docs.tasks[0]!;
  for(const invalid of [{filename:'sales.xlsx'},{checks:[{op:'sheets',count:1}]},
    {format:'xlsx',filename:'sales.xlsx',checks:[{op:'formula',sheet:'Q',address:'A1',expected:'=2'}]}])
    assert.equal((await preview({...docs,tasks:[{...csv,verifier:{...csv.verifier,...invalid}}]})).status,400);
  const documents=await read<DatasetVersion>(publish({dataset:docs,sha256:review.sha256,previous_id:null}));
  assert.equal(documents.task_count,4);
  const code:DatasetImport=JSON.parse(readFileSync(new URL('../../desktop/src/renderer/dataset-code.json',import.meta.url),'utf8'));
  const checks=await read<DatasetPreview>(preview(code));
  assert.equal(checks.tasks[0]?.verifier,'code');
  assert.doesNotMatch(JSON.stringify(checks),/"cases"|"expected"|"stdin"/);
  const program=code.tasks[0]!;
  const duplicate=[{stdin:'a',expected:'a'},{stdin:'a',expected:'b'}];
  for(const cases of [duplicate,[{stdin:'\0',expected:'x'}]])
    assert.equal((await preview({...code,tasks:[{...program,verifier:{...program.verifier,cases}}]})).status,400);
  const python=await read<DatasetVersion>(publish({dataset:code,sha256:checks.sha256,previous_id:null}));
  assert.equal(python.task_count,1);
  const browser:DatasetImport=JSON.parse(readFileSync(new URL('../../desktop/src/renderer/dataset-browser.json',import.meta.url),'utf8'));
  const booking=browser.tasks[0]!;
  const pageFile=booking.files[0]!;
  const previewPage=await read<DatasetPreview>(preview(browser));
  assert.equal(previewPage.tasks[0]?.verifier,'browser');
  assert.doesNotMatch(JSON.stringify(previewPage),/"checks"|"page_sha256"|"expected"|"base64"/);
  assert.equal((await preview(browser,other)).status,403);
  for(const files of [[],[{...pageFile,filename:'other.html'}],[pageFile,{...pageFile,filename:'extra.html'}]])
    assert.equal((await preview({...browser,tasks:[{...booking,files}]})).status,400);
  assert.equal((await preview({...browser,tasks:[{...booking,verifier:{...booking.verifier,page_sha256:'f'.repeat(64)}}]})).status,400);
  const frozen=await read<DatasetVersion>(publish({dataset:browser,sha256:previewPage.sha256,previous_id:null}));
  const judged:DatasetImport=JSON.parse(readFileSync(new URL('../../desktop/src/renderer/dataset-judge.json',import.meta.url),'utf8'));
  const paired=judged.tasks[0]!;
  const {judge,...rest}=paired;
  judged.tasks.push({...rest,id:'only-judge',verifier:judge!});
  const summary=await read<DatasetPreview>(preview(judged));
  assert.ok(summary.tasks.every(t=>t.judge_sha256 && !t.judge));
  assert.doesNotMatch(JSON.stringify(summary),/rubric|expected/);
  assert.equal((await preview({...judged,tasks:[{...paired,verifier:judge}]})).status,400);
  assert.equal((await preview({...judged,tasks:[{...paired,judge:{...judge,rubric:['x\u0000y']}}]})).status,400);
  const published=await read<DatasetVersion>(publish({dataset:judged,sha256:summary.sha256,previous_id:null}));
  const judgeDetail=await read<DatasetDetail>(http(path+'/'+published.id,bearer));
  assert.deepEqual(judgeDetail.tasks?.map(t=>t.judge),[judge,judge]);
  assert.doesNotMatch(JSON.stringify(judgeDetail),/"expected"/);
  await env.desktopDataset?.(project,v1.id,v2.id,published.id,false);
  return async()=>{
    await env.desktopDataset?.(project,v1.id,v2.id,published.id,true);
    assert.doesNotMatch(JSON.stringify(await read<DatasetDetail>(http(path+'/'+published.id,other))),/rubric|expected|profile_id/);
    assert.doesNotMatch(JSON.stringify(await read<DatasetDetail>(http(path+'/'+frozen.id,other))),/"checks"|"expected"|"base64"/);
    assert.doesNotMatch(JSON.stringify(await read<DatasetDetail>(http(path+'/'+python.id,other))),/"cases"|"expected"|"stdin"/);
    assert.equal((await preview(dataset,other)).status,403);
    assert.equal((await http(path,other,initial,randomUUID())).status,403);
    assert.deepEqual(await read<DatasetDetail>(http(path+'/'+v2.id,other)),{version:v2,tasks:null});
    const shared=await read<DatasetDetail>(http(path+'/'+v1.id,other));
    assert.equal(shared.tasks?.length,20);
    assert.doesNotMatch(JSON.stringify(shared),/"base64"|"expected"/u);
  };
}
