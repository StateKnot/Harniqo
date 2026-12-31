import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { checkConfig, cursorFiles, categories, query, replay, warmup, steady } from './sample.mjs';
import { hostReport } from './hosts.mjs';
import { analyze, apiReport } from './report.mjs';

function sites() {
  return Array.from({length:10},()=>{
    const organization=randomUUID(), token=randomUUID();
    return [1,2].map(()=>({organization,token,project:randomUUID(),run:randomUUID(),seq:1}));
  }).flat();
}

test('require distinct organizations, projects, runs and private HTTPS service',()=>{
  const config = {origin:'https://example.invalid:10050',targets:sites()};
  checkConfig(config);
  for (const origin of ['http://host','https://user@host','https://host/path']) {
    assert.throws(()=>checkConfig({...config,origin}));
  }
  for (const key of ['organization','project','token','run']) {
    assert.throws(()=>checkConfig({...config,targets:config.targets.map(t=>({...t,[key]:config.targets[0][key]}))}));
  }
});

test('dedicated sites route each token and export only that organization’s cursors',()=>{
  const targets=sites();
  const origins=Object.fromEntries(targets.map((t,i)=>[t.organization,'https://site-'+Math.floor(i/2)+'.invalid']));
  const routed=checkConfig({origins,targets});
  assert.deepEqual(routed.map(t=>t.origin),targets.map(t=>origins[t.organization]));
  const csv=cursorFiles(routed,true);
  assert.equal(csv.size,10);
  for (const [org] of Object.entries(origins)) {
    const own=targets.filter(t=>t.organization===org);
    assert.equal(csv.get('targets-'+org+'.csv'),own.map(t=>[org,t.project,t.run,t.seq].join(',')+'\n').join(''));
  }
  assert.equal(cursorFiles(routed,false).size,1);
  assert.throws(()=>checkConfig({origin:'https://default.invalid',origins,targets}));
  const org=targets[0].organization;
  for(const value of [undefined,'http://site.invalid','https://me@site.invalid',origins[targets[2].organization]]) {
    assert.throws(()=>checkConfig({origins:{...origins,[org]:value},targets}));
  }
  assert.throws(()=>checkConfig({origins,targets:targets.map((t,i)=>i===0?{...t,token:targets[2].token}:t)}));
});

test('wire probe checks task shape and replays exactly 1000 SSE envelopes using the last cursor',async t=>{
  const target=sites()[0], logs=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.authorization,'Bearer '+target.token);
    if(url.endsWith('/tasks')) return Response.json({items:[]},{headers:{'x-harniqo-sample':randomUUID()}});
    assert.ok(url.endsWith('/runs/'+target.run+'/stream'));
    assert.equal(init.headers['last-event-id'],'20');
    const body=Array.from({length:1000},(_,i)=>{
      const event={event_id:randomUUID(),run_id:target.run,seq:21+i};
      return 'id: '+event.seq+'\ndata: '+JSON.stringify(event)+'\n\n';
    }).join('');
    return new Response(': connected\n\n: heartbeat\n\n'+body,{headers:{'content-type':'text/event-stream','x-accel-buffering':'no'}});
  });
  await query('https://example.invalid',target,'tasks',row=>logs.push(row),new AbortController().signal);
  assert.equal(logs[0].ok,true);
  await replay('https://example.invalid',target,1020,row=>logs.push(row));
  assert.equal(logs.length,1002);
  assert.equal(logs[1].seq,21);
  assert.equal(logs[1000].seq,1020);
  assert.equal(logs[1001].type,'recovered');
  assert.ok(!JSON.stringify(logs).includes(target.token));
});

test('one slow category fails alone, unmatched calls and transport errors remain in totals',()=>{
  const rows=[], server=[];
  for (const category of categories) for(let i=0;i<1000;i++){
    const id=randomUUID();
    rows.push({category,id,ok:true,status:200});
    server.push({kind:'api_duration',id,status:200,category,ms:category==='snapshot' && i<51 ? 301 : 99});
  }
  const result = apiReport(rows,server);
  assert.equal(result.snapshot.p95,301);
  assert.equal(result.snapshot.withinTarget,false);
  assert.equal(result.tasks.withinTarget,true);
  rows.push({category:'tasks',id:null,status:0,ok:false});
  const {tasks}=apiReport(rows,server.slice(1));
  assert.equal(tasks.errors,1);
  assert.equal(tasks.missingTiming,2);
  assert.equal(tasks.attempts,1001);
  assert.equal(tasks.withinTarget,false);
  assert.throws(()=>apiReport(rows.concat(rows[0]),server));
});

test('unique commits, clock correction, full fan-out, sequence and replay evidence',()=>{
  const targets=sites(),server=[], begin=1_800_000_000_000, start=begin+warmup, end=start+steady+10000;
  const samples=[{type:'targets',targets},{type:'begin',at:begin},{type:'end',at:end}];
  const db=targets.map(t=>({...t,first:1,last:1,pruned:0,principal:t.token}));
  for(let channel=0;channel<100;channel++) samples.push({type:'open',at:begin-1,channel,after:1});
  for(let i=0;i<18000;i++){
    const owner=i%8, t=db[owner],at=start+i*50;
    const row={run:t.run,seq:++t.last,id:randomUUID(),commit:at+17};
    db.push(row);
    for(let copy=0;copy<5;copy++) samples.push({type:'event',channel:owner*5+copy,seq:row.seq,id:row.id,at:at+995,bytes:500});
  }
  const replay=db.filter(r=>r.run===targets[0].run).slice(-1000);
  for(const {seq,id} of replay) samples.push({type:'replay',seq,id,at:end+3000,bytes:500});
  samples.push({type:'recovered',start:end,at:end+5000,run:targets[0].run,last:replay.at(-1).seq});
  for(const category of categories) for(let i=-240;i<1800;i++){
    const id=randomUUID();
    samples.push({type:'request',at:start+i*500,id,ok:true,status:200,category});
    server.push({kind:'api_duration',id,status:200,category,ms:300});
  }
  const clock={startOffsetMs:17,endOffsetMs:17,uncertaintyMs:5,maxRttMs:100};
  const hosts=[host(8,start)];
  const check=()=>analyze(samples,db,server,clock,hosts);
  const result=check();
  assert.equal(result.eligibleForReview,true);
  assert.equal(result.distinctEvents,18000);
  assert.equal(result.eventsPerSecond,20);
  assert.deepEqual(result.visibilityUpperMs,{count:90000,p95:1000,p99:1000,missing:0,oversized:0});
  // Use a separate primary per organization. Correct opposite clock offsets
  // before assigning events to seconds and measuring delivery.
  samples[0].dedicated=true;
  assert.throws(check);
  const perOrg=Object.fromEntries(targets.map((t,i)=>{
    const offset=i<2 ? 217 : -183;
    return [t.organization,{startOffsetMs:offset,endOffsetMs:offset,uncertaintyMs:5,maxRttMs:100}];
  }));
  const clocks={byOrganization:perOrg};
  const shifted=db.map(event=>{
    if (!event.id) return event;
    const org=db.find(t=>t.run===event.run).organization;
    return {...event,commit:event.commit+perOrg[org].startOffsetMs-17};
  });
  const fleet=Array.from({length:10},(_,i)=>host(i<8 ? 1 : 0,start));
  const dedicated=()=>analyze(samples,shifted,server,clocks,fleet);
  const report=dedicated();
  assert.equal(report.eligibleForReview,true);
  assert.equal(report.clock.primaries,10);
  assert.equal(report.capacity.hosts,10);
  fleet[9]=host(1,start);
  assert.equal(dedicated().eligibleForReview,false);
  fleet[9]=host(0,start);
  assert.deepEqual(report.visibilityUpperMs,result.visibilityUpperMs);
  assert.ok(!JSON.stringify(report).includes(targets[0].organization));
  const last=perOrg[targets.at(-1).organization];
  last.maxRttMs=101;
  assert.equal(dedicated().eligibleForReview,false);
  delete perOrg[targets.at(-1).organization];
  assert.throws(dedicated);
  delete samples[0].dedicated;
  clock.uncertaintyMs=6;
  assert.equal(check().eligibleForReview,false);
  clock.uncertaintyMs=5;
  const idx=samples.findLastIndex(r=>r.type==='event');
  const [lost]=samples.splice(idx,1);
  assert.equal(check().visibilityUpperMs.missing,1);
  samples.splice(idx,0,lost,lost);
  assert.throws(check,/stream gap/);
  samples.splice(idx,1);
  db[20].commit=null;
  assert.throws(check);
});

function host(count,start) {
  const domains=Array.from({length:count},()=>randomUUID());
  const rows=Array.from({length:901},(_,n)=>({at:start+1000*n+20,domains,idle:.25,memory:100,available:25,disk:200,free:50}));
  return {rows,offsetMs:20};
}
test('aggregate simultaneous slots across hosts and check headroom throughout the interval',()=>{
  const hosts=[host(3,1),host(5,1)];
  assert.equal(hostReport(hosts,1).withinTarget,true);
  const row=hosts[1].rows[301];
  row.free=49;
  assert.equal(hostReport(hosts,1).withinTarget,false);
  row.free=50;
  row.domains=row.domains.slice(1);
  assert.equal(hostReport(hosts,1).minActive,7);
  row.domains=[...row.domains,hosts[0].rows[301].domains[0]];
  assert.throws(()=>hostReport(hosts,1),/duplicate active/);
  hosts[1].rows.splice(300,2);
  assert.throws(()=>hostReport(hosts,1),/sample gap/);
});
