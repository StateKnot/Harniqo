// Called from the HTTPS workbench integration test in a fresh process for each phase.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setDefaultCACertificates } from 'node:tls';
import { DesktopWorkbench } from '../src/main/workbench';
import { eventPageCursor } from '../src/shared/interface';
import {experimentProgress,experimentSave} from '../src/renderer/experiment-control';

async function checkFixedExperiment(origin:string,bearer:string,
  {project:projectId,id,blocked}:{project:string;id:string;blocked:boolean}) {
  const saves:{key:string|null;body:BodyInit|null|undefined}[]=[];
  const transport:typeof fetch=async(url,init)=>{
    if(init?.method!=='POST') return fetch(url,init);
    const path=new URL(String(url)).pathname;
    if(path==='/v1/handshakes'||path.endsWith('/experiments/preview')) return fetch(url,init);
    saves.push({key:new Headers(init.headers).get('idempotency-key'),body:init.body});
    assert.ok(path.endsWith('/experiments')&&!blocked);
    const response=await fetch(url,init);
    assert.equal(response.status,200);
    if(saves.length===1) {
      await response.arrayBuffer();
      throw new TypeError('lost experiment receipt after commit');
    }
    return response;
  };
  const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,transport,
    {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
  try {
    const directory=await client.dataset({action:'projects',cursor:null});
    assert.ok(directory.ok&&'directory' in directory&&directory.directory.items.some(p=>p.project_id===projectId));
    const opened=await client.experiment({action:'read',projectId,id});
    assert.ok(opened.ok&&'experiment' in opened);
    const parent=opened.experiment.manifest;
    const preview=await client.experiment({action:'rerunPreview',projectId,id,sha256:parent.sha256});
    assert.ok(preview.ok&&'manifest' in preview,preview.ok?'preview':preview.error);
    const plan=preview.manifest;
    const next=plan.draft.experiment_id;
    assert.notEqual(next,id);
    assert.notEqual(plan.sha256,parent.sha256);
    assert.deepEqual(plan.draft,{...parent.draft,experiment_id:next,rerun_of:{experiment_id:id,sha256:parent.sha256}});
    const confirm=()=>client.experiment({action:'confirm',projectId,sha256:plan.sha256});
    if(blocked) {
      assert.ok(plan.blockers.includes('source_candidates'));
      assert.deepEqual(await confirm(),{ok:false,error:'invalid_workbench_input'});
      assert.equal(saves.length,0);
      console.log(JSON.stringify({scope:'M6-07 desktop drift',fileSupportChanged:true,saves:0}));
      return;
    }
    assert.deepEqual(plan.blockers,[]);
    for(const field of ['dataset','platform_epoch','initial_memory','tasks','candidates','trials'] as const)
      assert.deepEqual(plan[field],parent[field]);
    const lookup={action:'read' as const,projectId,id:next,sha256:plan.sha256};
    const recovered=await experimentSave(action=>client.experiment(action),lookup,'confirm');
    assert.ok(recovered.checked && recovered.result.ok && 'experiment' in recovered.result);
    assert.deepEqual(recovered.result.experiment.manifest,plan);
    assert.equal(saves.length,1);
    console.log(JSON.stringify({scope:'M6-07 committed rerun recovery',writes:saves.length,matched:true}));
    // Independently exercise the explicit idempotent retry against that same save.
    const saved=await confirm();
    assert.ok(saved.ok&&'experiment' in saved,saved.ok?'save':saved.error);
    assert.deepEqual(saved.experiment.manifest,plan);
    assert.deepEqual(await confirm(),{ok:false,error:'invalid_workbench_input'});
    assert.equal(saves.length,2);
    assert.ok(saves[0]!.key&&saves[0]!.body);
    assert.deepEqual(saves[0],saves[1]);
    const child=await client.experiment({action:'report',projectId,id:next});
    assert.ok(child.ok&&'report' in child,child.ok?'report':child.error);
    assert.equal(child.report.progress.state,'planned');
    assert.equal(child.report.usage.admitted,0);
    const history=await client.experiment({action:'reference',projectId,currentId:next,id,sha256:parent.sha256});
    assert.ok(history.ok&&'reference' in history,history.ok?'reference':history.error);
    assert.deepEqual(history.reference.manifest,parent);
    const trials=[...history.reference.report.items,...child.report.items];
    assert.equal(new Set(trials.map(t=>t.trial_id)).size,360);
    console.log(JSON.stringify({scope:'M6-07 desktop fixed rerun',saves:saves.length,sameKeyAndBody:true,
      distinctTrials:360,priorUnchanged:true,state:child.report.progress.state,admitted:child.report.usage.admitted}));
  } finally {client.close();}
}

async function checkLongStream(origin:string,bearer:string,{runId,lastSeq}:{runId:string;lastSeq:number}) {
  const cursors:number[]=[];
  const journalReads:string[]=[];
  const transport:typeof fetch=async(url,init)=>{
    const endpoint=new URL(String(url));
    assert.ok((init?.method??'GET')==='GET'||(init?.method==='POST' &&
      ['/v1/handshakes','/v1/workbench/tasks/search'].includes(endpoint.pathname)));
    const response=await fetch(url,init);
    if(endpoint.pathname.endsWith('/events')) {
      assert.ok(endpoint.pathname.endsWith('/runs/'+runId+'/events'));
      journalReads.push(endpoint.search);
    }
    if(!endpoint.pathname.endsWith('/stream')) return response;
    assert.equal(response.status,200);
    assert.ok(endpoint.pathname.endsWith('/runs/'+runId+'/stream'));
    const cursor=new Headers(init?.headers).get('last-event-id');
    assert.ok(cursor && cursor===endpoint.searchParams.get('after'));
    cursors.push(Number(cursor));
    if(cursors.length>1) return response;
    // End the first transport mid-codepoint in preview #1. Never manufacture
    // a frame, sequence number or reply on either connection.
    const reader=response.body!.getReader();
    const marker=Buffer.from('界1|');
    let bytes:Buffer=Buffer.alloc(0);
    try {
      while(bytes.indexOf(marker)<0) {
        const chunk=await reader.read();
        assert.ok(!chunk.done && bytes.length<128*1024);
        bytes=Buffer.concat([bytes,chunk.value]);
      }
      return new Response(new Uint8Array(bytes.subarray(0,bytes.indexOf(marker)+1)),{headers:response.headers});
    } finally {await reader.cancel();}
  };
  const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,transport,
    {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
  try {
    const tasks=await client.listTasks('all',runId);
    assert.ok(tasks.ok&&tasks.items.some(t=>t.id===runId),tasks.ok?'long task missing':tasks.error);
    const key=randomUUID();
    const pull=()=>client.follow(runId,key);
    const snapshot=await pull();
    assert.ok(snapshot.ok && snapshot.run.state==='running');
    assert.deepEqual(await pull(),{ok:false,error:'business_unavailable'});
    const start=performance.now();
    const recovered=await pull();
    const elapsedMs=Math.round(performance.now()-start);
    assert.deepEqual(cursors,[0,lastSeq-1000]);
    assert.ok(recovered.ok && recovered.run.state==='running',recovered.ok?'state':recovered.error);
    assert.equal(recovered.run.preview,Array.from({length:1001},(_,i)=>'界'+i+'|').join(''));
    assert.equal(recovered.run.reply,undefined);
    console.log(JSON.stringify({scope:'M8-03 desktop stream',cursors,lastSeq,elapsedMs,previews:1001,replayed:1000}));
    assert.ok(elapsedMs<=5000,'1000-event resume exceeded 5 seconds');
    const tail=await client.events(runId,undefined);
    assert.ok(tail.ok && tail.lastSeq===lastSeq && tail.events.at(-1)?.nativeLog?.seq===1000);
    const seq=lastSeq-500;
    const after=eventPageCursor(seq,tail.prunedThrough);
    const startJump=performance.now();
    const middle=await client.events(runId,after);
    const jumpMs=Math.round(performance.now()-startJump);
    assert.ok(middle.ok && middle.hasMore && middle.events.length===4);
    assert.deepEqual(journalReads,[tail.after,after].map(n=>'?after='+n+'&limit=4&include_native=true'));
    const event=middle.events.find(entry=>entry.seq===seq);
    assert.equal(event?.nativeLog?.seq,500);
    assert.equal(event?.characters,'界500|'.length);
    assert.ok(!JSON.stringify(middle).includes('界'));
    console.log(JSON.stringify({scope:'M3-01 desktop journal',seq,after,jumpMs,events:middle.events.length,nativeSeq:event.nativeLog.seq}));
  } finally {client.close();}
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { dir, certPath, bearer, issuer, clientId, sessionId, prompt, key, expected, history, apiRecovery,
    approval, rerun, cancellation, stream, disconnect, pauseExperiment, datasetCheck, comparison, comparisonRerun, experiment, mixedExperiment, fixedExperiment, organizationId, projectId, quota } = JSON.parse(input);
  setDefaultCACertificates([readFileSync(certPath)]);
  const origin = 'https://127.0.0.1:10073';
  if (apiRecovery) {
    assert.equal(dir, undefined);
    const client = new DesktopWorkbench('https://127.0.0.1:10087', bearer, Date.now()+60_000, fetch,
      {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
    try {
      const tasks = await client.listTasks('all', apiRecovery);
      assert.ok(tasks.ok, tasks.ok ? '' : tasks.error);
      assert.equal(tasks.items.filter(t => t.id === apiRecovery).length, 1);
      const result = await client.read(apiRecovery);
      assert.ok(result.ok, result.ok ? '' : result.error);
      assert.equal(result.run.id, apiRecovery);
      assert.equal(result.run.state, 'accepted');
      assert.equal(result.run.prompt, prompt);
      assert.equal(result.run.identity?.sessionId, sessionId);
    } finally { client.close(); }
    return;
  }
  if(stream) return checkLongStream(origin,bearer,stream);
  if (history) {
    // New process, fresh bearer, no local profile or command key. All run
    // identifiers used by the client must come from server-side discovery.
    assert.equal(dir, undefined);
    const writes:string[]=[];
    const resumed=new Map<string,string>();
    const transport:typeof fetch=async(url,init)=>{
      const path=new URL(String(url)).pathname;
      if ((init?.method??'GET')!=='GET' && path!=='/v1/handshakes') {
        writes.push(path);
        throw new Error('unexpected mutation during history recovery');
      }
      const response=await fetch(url,init);
      if (!path.endsWith('/content')) return response;
      // Deliver only a prefix of each small fixture object to the client.
      // The next request must go back to the real HTTPS authorization route.
      const range=new Headers(init?.headers);
      if (range.has('range')) {
        assert.equal(range.get('range'),'bytes=4-');
        assert.equal(range.get('if-range'),resumed.get(path));
        assert.equal(response.status,206);
        resumed.set(path,'complete');
        return response;
      }
      assert.equal(response.status,200);
      assert.ok(!resumed.has(path));
      const etag=response.headers.get('etag');
      assert.ok(etag);
      resumed.set(path,etag);
      const bytes=await response.arrayBuffer();
      assert.ok(bytes.byteLength>4);
      return new Response(bytes.slice(0,4),{headers:response.headers});
    };
    const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,transport,
      {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
    try {
      const catalog=await client.list();
      assert.ok(catalog.ok,catalog.ok?'':catalog.error);
      const target=catalog.deployments.find(d=>d.sessionId===sessionId);
      assert.ok(target);
      assert.equal(target.pendingTicket,undefined);
      const page=await client.history(target.id,undefined,target.sessionId);
      assert.ok(page.ok,page.ok?'':page.error);
      const item=page.runs.find(r=>r.id===history.runId);
      assert.ok(item);
      assert.equal(item.sessionId,sessionId);
      assert.equal(item.state,history.state);
      const snapshot=await client.follow(item.id,randomUUID());
      assert.ok(snapshot.ok,snapshot.ok?'':snapshot.error);
      const {run}=snapshot;
      assert.equal(run.id,item.id);
      assert.equal(run.state,item.state);
      assert.equal(run.prompt,prompt);
      assert.equal(run.identity?.sessionId,sessionId);
      assert.equal(run.identity?.attemptId,history.attemptId);
      if (history.state==='waiting_input') {
        const inbox=await client.listQuestions(undefined);
        assert.ok(inbox.ok,inbox.ok?'':inbox.error);
        assert.ok(inbox.items.some(q=>q.id===history.question&&q.runId===item.id&&
          q.attemptId===history.attemptId&&q.delivery==='waiting'&&!q.takeover));
      } else if (history.state==='waiting_approval') {
        // Submitter sees the wait but only the independently authorized approver can act.
        const inbox=await client.listApprovals(undefined);
        assert.ok(inbox.ok,inbox.ok?'':inbox.error);
        assert.equal(inbox.items.length,0);
      } else {
        assert.equal(run.state,'succeeded');
        assert.equal(run.reply,history.reply);
        assert.equal(run.identity?.nativeRunId,history.nativeRunId);
        assert.equal(run.identity?.native?.sessionId,history.nativeSessionId);
        const inputs=await client.inputs(item.id);
        const outputs=await client.artifacts(item.id);
        assert.ok(inputs.ok && outputs.ok);
        const inputFile=inputs.files[0], outputFile=outputs.artifacts[0];
        assert.ok(inputFile && outputFile && outputFile.attemptId===history.attemptId);
        const folder=await mkdtemp(join(tmpdir(),'harniqo-resume-'));
        try {
          for (const file of [inputFile,outputFile]) {
            const isInput='snapshotId' in file;
            const destination=join(folder,isInput?'input.bin':'output.bin');
            const reference='snapshotId' in file ? {snapshotId:file.snapshotId,sha256:file.sha256}
              : {attemptId:file.attemptId,sha256:file.sha256,name:file.name};
            const saved=await client.saveArtifact(item.id,file.id,async (_,kind)=>{
              assert.equal(kind,isInput);
              return destination;
            },reference);
            assert.deepEqual(saved,{ok:true,saved:true});
            assert.equal(createHash('sha256').update(readFileSync(destination)).digest('hex'),file.sha256);
          }
          assert.deepEqual([...resumed.values()],['complete','complete']);
          console.log(JSON.stringify({scope:'M2-07 desktop file resume',prefixBytes:4,verifiedInputs:1,verifiedArtifacts:1}));
        } finally { await rm(folder,{recursive:true,force:true}); }
      }
    } finally { client.close(); }
    assert.deepEqual(writes,[]);
    console.log(JSON.stringify({scope:'M2-06 fresh desktop history',state:history.state,mutations:0}));
    return;
  }
  if (pauseExperiment) {
    const {project:projectId,id,runId}=pauseExperiment;
    const calls:string[]=[];
    const transport:typeof fetch=async(url,init)=>{
      const response=await fetch(url,init);
      if(new URL(String(url)).pathname.endsWith('/'+id+'/execution')) {
        calls.push(init?.method??'GET');
        if(init?.method==='POST') {
          assert.equal(response.status,200);
          assert.equal((await response.json() as {state:string}).state,'paused');
          throw new Error('lost pause receipt after commit');
        }
      }
      return response;
    };
    const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,transport,
      {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
    try {
      const scope={projectId,id};
      assert.ok((await client.dataset({action:'projects',cursor:null})).ok);
      assert.ok((await client.experiment({action:'read',...scope})).ok);
      const current=await client.experiment({action:'progress',...scope});
      assert.ok(current.ok && 'progress' in current && current.progress.state==='running');
      const {revision,sha256}=current.progress;
      const {checked,result}=await experimentProgress(action=>client.experiment(action),
        {action:'control',...scope,command:{action:'pause',revision,sha256}});
      assert.ok(checked && result.ok && 'progress' in result);
      assert.deepEqual(calls,['GET','POST','GET']);
      assert.equal(result.progress.state,'paused');
      assert.equal(result.progress.revision,revision+1);
      assert.equal(result.progress.items.length,180);
      assert.deepEqual(result.progress.items.flatMap(t=>t.run_id?[t.run_id]:[]),[runId]);
      console.log(JSON.stringify({scope:'M6-03 lost pause receipt',calls,state:result.progress.state,
        revision:result.progress.revision,planned:result.progress.items.length,originalRunPreserved:true}));
    } finally {client.close();}
    return;
  }
  if (datasetCheck) {
    const {project:projectId,v1,v2,judged,reader}=datasetCheck;
    const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,fetch,
      {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
    try {
      const directory=await client.dataset({action:'projects',cursor:null});
      assert.ok(directory.ok && 'directory' in directory);
      assert.equal(directory.directory.items.find(p=>p.project_id===projectId)?.can_publish,!reader);
      const starter=JSON.parse(readFileSync(__dirname+'/../../src/renderer/dataset-starter.json','utf8'));
      for(const [i,id] of [v1,v2].entries()) {
        const detail=await client.dataset({action:'read',projectId,id});
        assert.ok(detail.ok && 'detail' in detail);
        const {tasks,version}=detail.detail;
        assert.equal(version.version,i+1);
        assert.equal(version.previous_id,i?v1:null);
        assert.equal(version.confidential,!!i);
        assert.equal(version.task_count,20);
        if(reader && i) assert.equal(tasks,null);
        else assert.equal(tasks?.length,20);
        const preview=await client.dataset({action:'preview',projectId,json:JSON.stringify({...starter,confidential:!!i})});
        if(reader) {
          assert.deepEqual(preview,{ok:false,error:'access_denied'});
          continue;
        }
        assert.ok(preview.ok && 'preview' in preview,preview.ok?'preview':preview.error);
        assert.equal(preview.preview.existing_id,id);
        assert.deepEqual(preview.preview.tasks,tasks);
        assert.deepEqual(await client.dataset({action:'publish',projectId,digest:preview.preview.sha256}),
          {ok:true,published:version});
      }
      const data=await client.dataset({action:'read',projectId,id:judged});
      assert.ok(data.ok && 'detail' in data && data.detail.tasks?.length===2);
      assert.ok(data.detail.tasks.every(t=>!!t.judge===!reader && t.judge_sha256));
      console.log(JSON.stringify({scope:'M6-01 desktop datasets',reader,tasks:20,versions:2,
        republished:reader?0:2,confidentialSamples:reader?0:20,judgePolicies:reader?0:2}));
    } finally {client.close();}
    return;
  }
  if (comparisonRerun) {
    const {id,expectedId}=comparisonRerun;
    let posts=0,lookups=0;
    const transport:typeof fetch=async(url,init)=>{
      const path=new URL(String(url)).pathname;
      if(path.endsWith('/rerun-receipt')) {
        assert.equal(init?.method??'GET','GET');
        lookups++;
      }
      if(!path.endsWith('/comparisons') || init?.method!=='POST') return fetch(url,init);
      posts++;
      assert.equal(expectedId,null);
      const response=await fetch(url,init);
      assert.equal(response.status,200,await response.clone().text());
      await response.arrayBuffer();
      throw new Error('lost committed comparison response');
    };
    const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,transport,
      {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'},undefined,undefined,
      {dir,origin,issuer,clientId,subject:'authorized'});
    try {
      const directory=await client.comparison('',{action:'directory',cursor:null});
      assert.ok(directory.ok && 'directory' in directory && directory.directory.items.some(row=>row.id===id));
      const source=await client.comparison('',{action:'read',id});
      assert.ok(source.ok && 'comparison' in source && source.comparison.origin?.kind==='preset');
      const status=await client.comparison('',{action:'progress',id});
      assert.ok(status.ok && 'progress' in status && status.progress.can_control);
      const plan=source.comparison.plan;
      if(!expectedId) {
        assert.equal(status.rerunTicket,undefined);
        const result=await client.comparison('',{action:'derive',kind:'rerun',id,digest:plan.snapshot_sha256,key:randomUUID()});
        assert.deepEqual(result,{ok:false,error:'business_unavailable'});
        assert.equal(posts,1);
        assert.equal(lookups,0);
      } else {
        assert.ok(status.rerunTicket);
        const result=await client.comparison('',{action:'rerunLookup',id,ticket:status.rerunTicket});
        assert.ok(result.ok && 'comparison' in result);
        assert.equal(result.comparison.id,expectedId);
        assert.deepEqual(result.comparison.plan,plan);
        const next=await client.comparison('',{action:'progress',id:expectedId});
        assert.ok(next.ok && 'progress' in next && next.progress.items.length===plan.candidates.length);
        assert.equal(posts,0);
        assert.equal(lookups,1);
      }
      console.log(JSON.stringify({scope:'M5-05 desktop process',phase:expectedId?'recover':'submit',posts,lookups}));
    } finally {client.close();}
    return;
  }
  if (mixedExperiment) {
    const {project:projectId,id,draft,command,branches,prompt:question,wideIds}=mixedExperiment;
    const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,fetch,
      {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
    try {
      const directory=await client.dataset({action:'projects',cursor:null});
      assert.ok(directory.ok && 'directory' in directory && directory.directory.items.some(p=>p.project_id===projectId));
      if(mixedExperiment.previewRunId) {
        const list=await client.comparison('',{action:'directory',cursor:null});
        assert.ok(list.ok&&'directory' in list&&list.directory.items.some(row=>row.id===id));
        const saved=await client.comparison('',{action:'read',id});
        assert.ok(saved.ok&&'comparison' in saved);
        const progress=await client.comparison('',{action:'progress',id});
        assert.ok(progress.ok&&'progress' in progress);
        const runId=mixedExperiment.previewRunId;
        assert.equal(progress.progress.items[1]?.run_id,runId);
        const result=await client.comparison('',{action:'result',id,runId,before:null});
        assert.ok(result.ok&&'detail' in result,result.ok?'detail':result.error);
        assert.partialDeepStrictEqual(result.detail,{state:'running',output_text:null,preview:'2',run_id:runId});
        return;
      }
      const expected=['openclaw','plugin-mixed-test'];
      if(draft) {
        const list=await client.list();
        assert.ok(list.ok,list.ok?'directory':list.error);
        assert.deepEqual(draft.session_ids.map((sid:string)=>list.deployments.find(d=>d.sessionId===sid)?.harness),expected);
        const preview=await client.experiment({action:'preview',projectId,draft});
        assert.ok(preview.ok && 'manifest' in preview,preview.ok?'preview':preview.error);
        assert.deepEqual(preview.manifest.blockers,[]);
        assert.deepEqual(preview.manifest.candidates.map(c=>c.pin?.harness),expected);
        const check={action:'availability',projectId,id:preview.manifest.draft.experiment_id,sha256:preview.manifest.sha256};
        const before=await client.experiment(check);
        assert.ok(before.ok && 'availability' in before);
        assert.deepEqual(before.availability.items,draft.session_ids.map((session_id:string)=>
          ({session_id,mode:'dedicated',ready:0,files_ready:0})));
        assert.equal((await client.experiment({...check,sha256:'f'.repeat(64)})).ok,false);
        const saved=await client.experiment({action:'confirm',projectId,sha256:preview.manifest.sha256});
        assert.ok(saved.ok && 'experiment' in saved,saved.ok?'confirm':saved.error);
        await writeFile(mixedExperiment.output,JSON.stringify({id:saved.experiment.manifest.draft.experiment_id}),
          {mode:0o600,flag:'wx'});
        return;
      }
      const scope={projectId,id};
      const opened=await client.experiment({action:'read',...scope});
      assert.ok(opened.ok && 'experiment' in opened,opened.ok?'read':opened.error);
      if(wideIds) {
        const {manifest}=opened.experiment;
        assert.deepEqual(manifest.draft.session_ids,wideIds);
        const check=await client.experiment({action:'availability',...scope,sha256:manifest.sha256});
        assert.ok(check.ok&&'availability' in check,check.ok?'availability':check.error);
        assert.deepEqual(check.availability.items.map(i=>i.session_id),wideIds);
        const result=await client.experiment({action:'report',...scope});
        assert.ok(result.ok&&'report' in result,result.ok?'report':result.error);
        const parent=await mkdtemp(join(tmpdir(),'harniqo-planned-'));
        try {
          const path=join(parent,'planned.json');
          assert.deepEqual(await client.experiment({action:'exportExperiment',...scope,sha256:manifest.sha256,
            asOf:result.report.usage.as_of},async()=>path),{ok:true,exported:true});
          const {readLocalReport}=await import('@harniqo/client/experiment-reader');
          const local=await readLocalReport(path);
          assert.deepEqual(local.candidates.map(c=>c?.harness),manifest.candidates.map(c=>c.pin?.harness));
          assert.equal(local.rows[31]?.candidate,32);
          assert.equal(local.hasLedger,false);
        } finally {await rm(parent,{recursive:true,force:true});}
        return;
      }
      assert.deepEqual(opened.experiment.manifest.candidates.map(c=>c.pin?.harness),expected);
      const status=await client.experiment({action:'availability',...scope,sha256:opened.experiment.manifest.sha256});
      assert.ok(status.ok && 'availability' in status);
      assert.deepEqual(status.availability.items.map(row=>row.mode==='dedicated' && row.ready),command?[1,1]:[0,0]);
      assert.deepEqual(status.availability.grading,{dataset_id:opened.experiment.manifest.dataset.id,
        versions:[{version_id:opened.experiment.manifest.tasks[0]!.version_id,available:command?2:0}]});
      if(command) {
        const started=await client.experiment({action:'control',...scope,command});
        assert.ok(started.ok && 'progress' in started,started.ok?'control':started.error);
        assert.equal(started.progress.state,'running');
        return;
      }
      const result=await client.experiment({action:'report',...scope});
      assert.ok(result.ok && 'report' in result,result.ok?'report':result.error);
      const {progress,usage,summary,items}=result.report;
      assert.deepEqual(summary.candidates.map(c=>c.final.delivered),[0,1]);
      assert.deepEqual(items.map(i=>i.final),['task_failed','passed']);
      assert.deepEqual(progress.items.map(i=>i.session_id),branches);
      for(const [i,trial] of progress.items.entries()) {
        const query={action:'trialRun',...scope,ordinal:i+1,reportAsOf:usage.as_of};
        const swapped=await client.experiment({...query,runId:progress.items[1-i]!.run_id});
        assert.deepEqual(swapped,{ok:false,error:'invalid_workbench_input'});
        const detail=await client.experiment({...query,runId:trial.run_id});
        assert.ok(detail.ok && 'run' in detail,detail.ok?'trial':detail.error);
        assert.equal(detail.run.prompt,question);
        assert.equal(detail.inputCheck,'matched');
        assert.equal(detail.run.reply,['24','25'][i]);
        assert.deepEqual(detail.checkedGrades,['verification']);
        assert.equal(detail.run.deploymentId,opened.experiment.manifest.candidates[i]!.deployment_id);
      }
      const parent=await mkdtemp(join(tmpdir(),'harniqo-mixed-'));
      try {
        const saved=await client.experiment({action:'exportExperiment',...scope,sha256:progress.sha256,
          asOf:usage.as_of,ledger:true,withEvidence:true},async(_name,folder)=>folder?parent:undefined);
        assert.ok(saved.ok&&'exported' in saved&&saved.exported&&saved.folder,saved.ok?'export':saved.error);
        const {readAuditFolder}=await import('@harniqo/client/experiment-reader');
        const local=await readAuditFolder(join(parent,saved.folder));
        assert.equal(local.manifest,progress.sha256);
        assert.deepEqual(local.candidates.map(c=>c?.harness),expected);
        assert.deepEqual(local.rows.map(r=>r.evidence?.verification.id),progress.items.map(t=>t.verification!.id));
        assert.deepEqual(local.rows.map(r=>r.evidence?.output_sha256),
          ['24','25'].map(text=>createHash('sha256').update(text).digest('hex')));
      } finally {await rm(parent,{recursive:true,force:true});}
    } finally {client.close();}
    return;
  }
  if (fixedExperiment) return checkFixedExperiment(origin,bearer,fixedExperiment);
  if (rerun) {
    const {runId,revision,key}=rerun;
    const deliveries:Response[]=[];
    let posts=0;
    const transport:typeof fetch=async(url,init)=>{
      if (!new URL(String(url)).pathname.endsWith('/rerun')) return fetch(url,init);
      posts++;
      // Deliver the first write twice concurrently and lose both real responses.
      deliveries.push(...await Promise.all([fetch(url,init),fetch(url,init)]));
      throw new TypeError('lost receipt');
    };
    const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,transport,
      {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
    try {
      const tasks=await client.listTasks('attention',runId);
      assert.ok(tasks.ok && tasks.items.some(t=>t.id===runId && t.projectId===projectId));
      const source=await client.read(runId);
      assert.ok(source.ok && source.run.recovery?.canRerun && source.run.revision===revision);
      assert.deepEqual(await client.rerun(runId,revision,key),{ok:false,error:'business_unavailable'});
      assert.deepEqual(deliveries.map(r=>r.status),[202,202]);
      const [first,again]=await Promise.all(deliveries.map(r=>r.json()));
      assert.deepEqual(first,again);
      const recovered=await client.read(runId);
      assert.ok(recovered.ok && recovered.run.recovery?.nextRunId===first.run_id && !recovered.run.recovery?.canRerun);
      assert.deepEqual(await client.rerun(runId,revision,key),{ok:false,error:'task_changed'});
      assert.equal(posts,1);
      console.log(JSON.stringify({scope:'M3-07 desktop lost rerun',posts,deliveries:deliveries.length,foundByRead:true}));
    } finally { client.close(); }
    return;
  }
  let client = new DesktopWorkbench(origin, bearer, Date.now() + 60_000, fetch,
    {sourceCommit: 'a'.repeat(40), appVersion: '0.1.0'}, undefined, undefined,
    approval || cancellation || comparison || experiment ? undefined : {dir, origin, issuer, clientId, subject: 'authorized'});
  try {
    if (experiment) {
      const {id,project,runId,attemptId,output,trace}=experiment;
      const request={id,projectId:project};
      const directory=await client.dataset({action:'projects',cursor:null});
      assert.ok(directory.ok && 'directory' in directory && directory.directory.items.some(item=>item.project_id===project));
      const opened=await client.experiment({...request,action:'read'});
      assert.ok(opened.ok && 'experiment' in opened,opened.ok?'manifest':opened.error);
      const {manifest}=opened.experiment;
      assert.deepEqual([manifest.tasks.length,manifest.candidates.length,manifest.draft.repetitions],[20,3,3]);
      assert.equal(manifest.draft.purpose,'exploratory');
      const result=await client.experiment({...request,action:'report'});
      assert.ok(result.ok && 'report' in result,result.ok?'report':result.error);
      const {summary,items,usage}=result.report;
      if(experiment.reader) {
        assert.equal(result.report.progress.can_control,false);
        assert.equal(result.report.progress.can_review,false);
      }
      assert.deepEqual(summary.first,summary.final);
      assert.deepEqual(summary.final,{planned:180,valid:0,passed:0,delivered:0,repeated:0,mixed:0});
      assert.deepEqual(summary.candidates.map(item=>item.final.planned),[60,60,60]);
      assert.equal(items.filter(item=>item.final==='cancelled').length,120);
      assert.equal(items.filter(item=>item.final==='incompatible').length,60);
      assert.equal(new Set(items.map(item=>item.trial_id)).size,180);
      const positions=new Set<string>();
      for(const [index,item] of items.entries()) {
        const trial=manifest.trials[index]!;
        const {task,candidate,repetition,ordinal}=item;
        assert.deepEqual([task,candidate,repetition,ordinal],[trial.task,trial.candidate,trial.repetition,trial.ordinal]);
        assert.equal(task,1+Math.floor(index/9));
        assert.equal(candidate,1+Math.floor(index/3)%3);
        assert.equal(repetition,1+index%3);
        assert.equal(trial.issues.length>0,candidate===3);
        assert.equal(item.final==='incompatible',candidate===3);
        positions.add([task,candidate,repetition].join('/'));
      }
      assert.equal(positions.size,180);
      console.log(JSON.stringify({scope:'M6-02 desktop matrix',purpose:manifest.draft.purpose,positions:positions.size,
        eligible:manifest.eligible,uniqueTrials:new Set(items.map(row=>row.trial_id)).size,
        incompatible:items.filter(row=>row.final==='incompatible').length,reportMatches:true}));
      assert.equal(items[0]!.first_attempt_id,attemptId);
      const [detail,bill]=await Promise.all([
        client.experiment({...request,action:'trialRun',ordinal:1,runId,reportAsOf:usage.as_of}),
        client.experiment({...request,action:'usage',after:0,reportAsOf:usage.as_of}),
      ]);
      assert.ok(detail.ok && 'run' in detail,detail.ok?'trial':detail.error);
      assert.equal(detail.run.state,'cancelled');
      if(experiment.reader) {
        assert.equal(detail.inputCheck,'restricted');
        assert.equal(detail.run.prompt,undefined);
        assert.doesNotMatch(JSON.stringify(detail),/orders\.txt|East=|object_key/);
      } else {
        assert.ok(typeof detail.inputCheck==='object');
        const {files}=detail.inputCheck;
        assert.equal(files.length,1);
        assert.equal(files[0]!.filename,'orders.txt');
        assert.equal(files[0]!.sha256,'0fac033f71991e63a140b44ac84aeb7d8d10a730053dd55cc0d5fff814088a97');
        assert.ok(detail.run.prompt);
      }
      console.log(JSON.stringify({scope:'M6-06 trial input',reader:experiment.reader,
        checked:typeof detail.inputCheck==='object'?detail.inputCheck.files.length:detail.inputCheck}));
      assert.ok(bill.ok && 'usage' in bill,bill.ok?'usage':bill.error);
      assert.equal(bill.usage.items[0]!.run_id,runId);
      assert.equal(bill.usage.items[0]!.attempts[0]!.attempt_id,attemptId);
      // The worker claimed the environment but this trial was cancelled before native start.
      const allocation=await client.usage(runId,undefined);
      assert.ok(allocation.ok,allocation.ok?'usage':allocation.error);
      assert.deepEqual(allocation.environments?.map(a=>a.attemptId),[attemptId]);
      assert.deepEqual(allocation.records,[]);
      assert.equal(allocation.nextCursor,null);
      console.log(JSON.stringify({scope:'M6-06 cancelled trial usage',allocationMatched:true,modelRecords:0}));
      const source={...request,sha256:manifest.sha256,asOf:usage.as_of};
      const checked=await client.experiment({...source,action:'candidateCosts'});
      assert.ok(checked.ok && 'costs' in checked,checked.ok?'costs':checked.error);
      assert.deepEqual(checked.costs.map(c=>c.admitted),[1,0,0]);
      assert.deepEqual(checked.costs.map(c=>c.unpriced),[1,0,0]);
      assert.ok(checked.costs.every(c=>c.settled===0&&c.amount===null&&c.grading===null&&c.retry===null&&
        c.environment===null&&c.model===null&&c.held===null));
      console.log(JSON.stringify({scope:'M6-06 candidate costs',candidates:checked.costs.length,
        admitted:checked.costs.map(c=>c.admitted),unpriced:checked.costs.map(c=>c.unpriced),settled:checked.costs.map(c=>c.amount)}));
      assert.deepEqual(await client.experiment({...source,action:'exportExperiment',ledger:true},async()=>output),
        {ok:true,exported:true});
      const raw=readFileSync(output,'utf8');
      assert.doesNotMatch(raw,/orders\.txt|East=|object_key|secret_ref|endpoint_ref/);
      const document=JSON.parse(raw);
      assert.equal(document.manifest_sha256,manifest.sha256);
      assert.deepEqual(document.report.summary,summary);
      assert.deepEqual(document.report.items,items);
      const pages:import('@harniqo/client/runtime').ExperimentUsage[]=document.report.ledger;
      assert.equal(pages.length,6);
      const bills=pages.flatMap(page=>page.items);
      assert.deepEqual(bills.map(item=>item.ordinal),items.map(row=>row.ordinal));
      assert.deepEqual(bills.flatMap(item=>item.attempts.map(a=>a.attempt_id)),[attemptId]);
      assert.deepEqual(await client.experiment({...source,action:'exportTrace',ordinal:1,runId},async()=>trace),
        {ok:true,exported:true});
      const content=readFileSync(trace,'utf8');
      assert.doesNotMatch(content,/orders\.txt|East=|object_key|secret_ref|endpoint_ref|tool_call_id|payload/);
      const timeline=JSON.parse(content);
      assert.equal(timeline.run_id,runId);
      assert.equal(timeline.trial_id,items[0]!.trial_id);
      assert.equal(timeline.first_attempt_id,attemptId);
      assert.equal(timeline.state,'cancelled');
      assert.ok(timeline.events.length>0 && timeline.events.length===timeline.last_seq-timeline.pruned_through);
      const trial=items[0]!,pin=manifest.candidates[trial.candidate-1]!.pin!;
      // This assignment was cancelled before native start. Compare with the
      // recovered durable receipt, independently of the desktop report path.
      assert.deepEqual(experiment.receipt,{
        experiment_id:timeline.experiment_id,ordinal:timeline.ordinal,run_id:timeline.run_id,
        attempt_id:timeline.attempt_id??result.report.progress.items[0]!.retry?.attempt_id??timeline.first_attempt_id,
        input_sha256:manifest.tasks[trial.task-1]!.input_sha256,harness:pin.harness,release:pin.harness_version,
        state:timeline.state,last_seq:timeline.last_seq,output_sha256:createHash('sha256').update('').digest('hex'),
        schema_version:'ATIF-v1.8',executor_version:'0.30.0'
      });
      console.log(JSON.stringify({scope:'M6-04 desktop trace',recoveredReceipt:true,terminal:timeline.state,events:timeline.events.length}));
      console.log(JSON.stringify({scope:'M6-06 desktop experiment',reader:experiment.reader,planned:summary.final.planned,valid:summary.final.valid,
        cancelled:120,incompatible:60,ledgerPages:pages.length,bills:bills.length,traceEvents:timeline.events.length}));
      return;
    }
    if (comparison) {
      const {id,project,output}=comparison;
      const scope=organizationId+'/'+project;
      const projects=await client.listWorkbenchProjects(undefined);
      assert.ok(projects.ok && projects.projects.includes(scope),'missing comparison project');
      const selected=client.switchProject(scope);
      assert.ok(selected);
      client=selected;
      const directory=await client.comparison('',{action:'directory',cursor:null});
      assert.ok(directory.ok && 'directory' in directory && directory.directory.items.some(item=>item.id===id));
      const record=await client.comparison('',{action:'read',id});
      assert.ok(record.ok && 'comparison' in record);
      const progress=await client.comparison('',{action:'progress',id});
      assert.ok(progress.ok && 'progress' in progress && !progress.progress.can_control);
      const jobs=progress.progress.items;
      assert.deepEqual(jobs.map(item=>item.state),['cancelled','failed']);
      const failed=jobs[1]!;
      const detail=await client.comparison('',{action:'result',id,runId:failed.run_id,before:null});
      assert.ok(detail.ok && 'detail' in detail && detail.detail.input_matches);
      assert.equal(detail.detail.error,'model_unavailable');
      assert.equal(detail.detail.output_text,'partial reply');
      assert.equal(detail.detail.artifacts.length,1);
      const analysis=await client.comparison('',{action:'analysis',id,cursor:null});
      assert.ok(analysis.ok && 'analysis' in analysis && analysis.analysis.can_review);
      const choice={action:'review',key:randomUUID(),id,body:{kind:'choice',root_id:failed.root_id,
        run_id:failed.run_id,snapshot_sha256:record.comparison.plan.snapshot_sha256,
        task_scope:'partial file extraction',reason:'retain the partial artifact'}};
      const receipt=await client.comparison('',choice);
      assert.ok(receipt.ok && 'receipt' in receipt);
      assert.deepEqual(await client.comparison('',choice),receipt);
      const presets=await client.comparison('',{action:'presets',id,cursor:null});
      assert.ok(presets.ok && 'presets' in presets && presets.presets.can_submit && !presets.presets.can_publish);
      assert.deepEqual(await client.comparison('',{action:'publish',id,rootId:failed.root_id,
        name:'partial extraction',previousId:null,key:randomUUID()}),{ok:false,error:'invalid_workbench_input'});
      const recent=await client.comparison('',{action:'analysis',id,cursor:null});
      assert.ok(recent.ok && 'analysis' in recent && recent.analysis.items.some(r=>r.id===receipt.receipt.id));
      assert.deepEqual(await client.comparison('',{action:'export',id},async()=>output),{ok:true,exported:true});
      const raw=readFileSync(output,'utf8');
      const report=JSON.parse(raw) as import('@harniqo/client/runtime').ComparisonReport;
      assert.deepEqual(report.items.map(item=>[item.root_id,item.run_id,item.state]),
        jobs.map(item=>[item.root_id,item.run_id,item.state]));
      assert.deepEqual(report.items.map(item=>[item.choices,item.notes]),[[0,1],[3,0]]);
      const result=report.items[1]!;
      assert.ok(failed.attempt_id);
      assert.equal(failed.attempt_id,detail.detail.attempt_id);
      assert.equal(failed.attempt_id,detail.detail.artifacts[0]!.attempt_id);
      assert.equal(result.attempt_id,failed.attempt_id);
      assert.equal(result.metrics?.attempt_id,failed.attempt_id);
      assert.equal(result.metrics?.input_tokens,100);
      assert.equal(result.metrics?.output_tokens,25);
      assert.equal(result.artifact_count,1);
      assert.equal(result.artifacts_sha256,createHash('sha256').update(detail.detail.artifacts[0]!.sha256).digest('hex'));
      assert.equal(result.output_sha256,createHash('sha256').update(detail.detail.output_text).digest('hex'));
      assert.deepEqual(report.items.map(item=>item.metrics),recent.analysis.metrics);
      assert.equal(result.metrics?.tool_starts,25);
      // The cancelled candidate has no rate. The failed candidate still owns
      // 100 input and 25 output tokens at its frozen 1.25 / 2 CNY per million.
      assert.deepEqual(report.items[0]!.metrics?.model_cost,{precision:'unknown'});
      const rate=record.comparison.plan.candidates[1]!.rate_version;
      assert.ok(rate);
      assert.deepEqual(result.metrics?.model_cost,{precision:'estimated',currency:'CNY',price_version:rate,amount:'0.000175'});
      assert.doesNotMatch(raw,/private-args|partial reply|report.txt|endpoint_ref|partial file extraction|retain the partial artifact/);
      console.log(JSON.stringify({scope:'M5-06 desktop comparison',states:jobs.map(item=>item.state),
        choices:result.choices,notes:report.items[0]!.notes,choiceReplay:true,artifacts:result.artifact_count,
        toolStarts:result.metrics.tool_starts,modelCost:result.metrics.model_cost.precision,metricsMatch:true}));
      return;
    }
    if (cancellation) {
      const {runId,phase}=cancellation;
      const tasks=await client.listTasks('all',runId);
      assert.ok(tasks.ok,tasks.ok?'':tasks.error);
      const task=tasks.items.find(item=>item.id===runId && item.projectId===projectId);
      assert.ok(task);
      const status=await client.read(runId);
      assert.ok(status.ok,status.ok?'':status.error);
      if (phase==='stop') {
        assert.equal(task.mayStop,true);
        const result=await client.stop(runId,status.run.revision,randomUUID());
        assert.ok(result.ok,result.ok?'':result.error);
        assert.equal(result.receipt.runId,runId);
        assert.equal(result.receipt.stopConfirmed,false);
        assert.ok(['stopping','reconciling'].includes(result.receipt.state));
        console.log(JSON.stringify({scope:'M2-05 desktop stop',state:result.receipt.state,confirmed:false}));
      } else {
        assert.equal(phase,'reopen');
        assert.equal(status.run.state,'cancelled');
        // The project grant remains. The terminal Run must block a second stop.
        assert.equal(task.state,'cancelled');
        assert.equal(task.mayStop,true);
        assert.deepEqual(await client.stop(runId,status.run.revision,randomUUID()),
          {ok:false,error:'run_already_terminal'});
        const usage=await client.usage(runId,undefined);
        assert.ok(usage.ok,usage.ok?'':usage.error);
        assert.equal(usage.records.length,0);
        assert.equal(usage.gateway?.authorizedRequests,1);
        assert.equal(usage.gateway?.confirmedResponses,0);
        assert.equal(usage.gateway?.reservedOutputTokens,1);
        assert.equal(usage.gateway?.execution?.authorizedToolSteps,1);
        assert.ok(usage.gateway?.execution && usage.gateway.execution.reservedInputTokens>0);
        console.log(JSON.stringify({scope:'M2-05 desktop reopen',state:status.run.state,unconfirmed:1,modelRecords:0}));
      }
      return;
    }
    if (approval) {
      const page = await client.listWorkbenchProjects(undefined);
      const scope = organizationId + '/' + projectId;
      assert.ok(page.ok && page.projects.includes(scope), page.ok ? 'missing approval project' : page.error);
      const selected = client.switchProject(scope);
      assert.ok(selected);
      client = selected;
      const approvals = await client.listApprovals(undefined);
      assert.ok(approvals.ok, approvals.ok ? '' : approvals.error);
      const item = approvals.items.find(value => value.id === approval.id);
      assert.ok(item);
      assert.equal(item.projectId,projectId);
      assert.equal(item.runId,approval.runId);
      assert.equal(item.attemptId,approval.attemptId);
      assert.equal(item.digest,approval.digest);
      const allow = () => client.respondApproval(item.id,item.digest,'allow');
      if (approval.action === 'verifyDenial') {
        assert.equal(item.delivery,'accepted');
        assert.equal(item.decision,'deny');
        assert.deepEqual(await allow(), {ok:false,error:'approval_expired'});
      } else {
        assert.equal(item.delivery,'waiting');
        if (approval.action === 'allow') {
          const result = await allow();
          assert.ok(result.ok, result.ok ? '' : result.error);
          assert.deepEqual(await allow(), {ok:false,error:'approval_expired'});
        } else assert.equal(approval.action,'inspect');
      }
      return;
    }
    const page = await client.list();
    assert.ok(page.ok, page.ok ? '' : page.error);
    const target = page.deployments.find(item => item.sessionId === sessionId);
    assert.ok(target);
    const { id, pendingTicket } = target;
    if (key) {
      assert.equal(pendingTicket, undefined);
      const files = await client.chooseFiles(id, async () => [join(dir, 'input.txt')]);
      assert.ok(files.ok, files.ok ? '' : files.error);
      const submit = () => client.start(id, prompt, key, files.files.map(file => file.handle), sessionId,
        false, ['clarification']);
      if(disconnect) assert.deepEqual(await submit(), {ok:false, error:'business_unavailable'});
      const result = await submit();
      if (quota) {
        assert.deepEqual(result, {ok:false, error:'upload_quota_exceeded'});
        assert.deepEqual(await client.readUpload(key), {ok:true,
          progress:{stage:'prepare',verified:0,total:1,canEdit:true}});
        assert.deepEqual(await client.editUpload(key), files);
        assert.deepEqual(await client.removeFile(files.files[0]!.handle), {ok:true,files:[]});
        return;
      }
      assert.deepEqual(result, {ok:false, error:'business_unavailable'});
      return;
    }
    assert.equal(target.canSubmit, false);
    assert.ok(pendingTicket);
    const restored = await client.recoverSubmission(id, pendingTicket, false, async () => assert.fail('unexpected dismissal'));
    assert.ok(restored.ok, restored.ok ? '' : restored.error);
    assert.ok('item' in restored);
    assert.equal(restored.item.id, expected.id);
    assert.equal(restored.item.sessionId, sessionId);
    assert.equal(restored.item.promptPreview, prompt);
    const observed = await client.follow(restored.item.id, randomUUID());
    assert.ok(observed.ok, observed.ok ? '' : observed.error);
    assert.equal(observed.run.state, 'succeeded');
    assert.equal(observed.run.reply, expected.reply);
    const refreshed = await client.list();
    assert.ok(refreshed.ok && refreshed.deployments.some(item => item.id === id &&
      !item.pendingTicket && !item.recoveryUnavailable));
  } finally {
    client.close();
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
