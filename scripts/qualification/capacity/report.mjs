import { hostReport } from './hosts.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { categories, checkTargets, copies, steady, uuid, warmup } from './sample.mjs';

function unique(rows,key) {
  const result = new Map(rows.map(r=>[r[key],r]));
  assert.equal(result.size,rows.length,'duplicate sample');
  return result;
}
function percentiles(values) {
  const sorted = values.toSorted((a,b)=>a-b);
  const percentile = p=>sorted[Math.ceil(sorted.length*p)-1] ?? null;
  return {count:values.length,p95:percentile(.95),p99:percentile(.99)};
}

export function apiReport(requests,server) {
  const times = unique(server.filter(row=>row.kind==='api_duration'),'id');
  const ids = new Set();
  const result = {};
  for (const category of categories) {
    const group = requests.filter(row=>row.category===category);
    const values = [], statuses = {};
    let errors=0, missing=0;
    for (const row of group) {
      assert.ok(Number.isInteger(row.status) && row.status>=0 && row.status<=599);
      statuses[row.status] = (statuses[row.status]??0)+1;
      if (row.ok!==true || row.status!==200) errors++;
      if (!row.id) { missing++; continue; }
      assert.ok(uuid.test(row.id) && !ids.has(row.id));
      ids.add(row.id);
      const sample = times.get(row.id);
      if (!sample) { missing++; continue; }
      assert.ok(sample.category===category && sample.status===row.status && Number.isFinite(sample.ms) && sample.ms>=0);
      values.push(sample.ms);
    }
    const stats = percentiles(values);
    result[category] = {...stats,attempts:group.length,errors,statuses,missingTiming:missing,
      errorRate:group.length ? errors/group.length : null,
      withinTarget:stats.count>=1000 && !missing && stats.p95<=300 && group.length-errors>=1000};
  }
  return result;
}

export function analyze(samples,db,server,clock,hosts) {
  const byType = type=>samples.filter(row=>row.type===type);
  function single(type) {
    const rows = byType(type);
    assert.equal(rows.length,1,type);
    return rows[0];
  }
  assert.equal(byType('interrupted').length,0);
  const {targets,dedicated=false} = single('targets');
  assert.equal(typeof dedicated,'boolean');
  checkTargets(targets);
  const start = single('begin').at + warmup, end = start+steady;
  assert.ok(Number.isFinite(start) && single('end').at>=end);
  const clocks = new Map();
  if (dedicated) assert.equal(Object.keys(clock.byOrganization??{}).length,10);
  else assert.ok(clock.byOrganization===undefined);
  for (const {organization} of targets) {
    if (clocks.has(organization)) continue;
    const {startOffsetMs,endOffsetMs,uncertaintyMs,maxRttMs} = dedicated ? clock.byOrganization[organization] : clock;
    assert.ok([startOffsetMs,endOffsetMs,uncertaintyMs,maxRttMs].every(Number.isFinite));
    assert.ok(uncertaintyMs>=0 && maxRttMs>=0 && steady+endOffsetMs>startOffsetMs);
    clocks.set(organization,{startOffsetMs,endOffsetMs,uncertaintyMs,maxRttMs});
  }
  const calibrations = [...clocks.values()];
  const maxRttMs = Math.max(...calibrations.map(c=>c.maxRttMs));
  const clockSummary = dedicated ? {primaries:clocks.size,maxRttMs,
    uncertaintyMs:Math.max(...calibrations.map(c=>c.uncertaintyMs))} : calibrations[0];
  const capacity = hostReport(hosts,start);
  const requests = byType('request');
  assert.ok(requests.every(r=>categories.includes(r.category) && Number.isFinite(r.at)));
  const api = apiReport(requests.filter(r=>r.at>=start && r.at<end),server);
  // A truncated capture must not pass by dropping the slow tail of a category.
  for (const category of categories) {
    assert.equal(requests.filter(r=>r.category===category).length,(warmup+steady)/500,'incomplete request capture');
    assert.equal(api[category].attempts,steady/500,'incomplete stable interval');
  }
  const streams = unique(byType('open').map(r=>({...r})),'channel');
  assert.equal(streams.size,targets.length*copies);
  for (let i=0;i<streams.size;i++) {
    const stream = streams.get(i);
    assert.ok(stream.at<=start-warmup && stream.after===targets[Math.floor(i/copies)].seq);
  }
  const runs = unique(db.filter(row=>'principal' in row),'run');
  assert.equal(runs.size,targets.length);
  assert.ok(new Set([...runs.values()].map(r=>r.principal)).size>=10);
  const events = unique(db.filter(row=>'id' in row),'id');
  const byRun = new Map();
  for (const t of targets) {
    const r = runs.get(t.run);
    assert.ok(r.organization===t.organization && r.project===t.project && uuid.test(r.principal));
    assert.ok(r.first===t.seq && Number.isSafeInteger(r.last) && r.last>=r.first && r.pruned<=r.first);
    byRun.set(t.run,new Map());
  }
  const seconds = Array(steady/1000).fill(0);
  const measured = new Map();
  for (const [id,event] of events) {
    const {run,seq,commit} = event;
    const r = runs.get(run), index = byRun.get(run);
    assert.ok(uuid.test(id) && Number.isFinite(commit) && Number.isSafeInteger(seq));
    assert.ok(seq>r.first && seq<=r.last && !index.has(seq));
    index.set(seq,id);
    // Offset is DB clock minus capture clock. Interpolate drift across the stable interval.
    const {startOffsetMs,endOffsetMs,uncertaintyMs} = clocks.get(r.organization);
    const fraction = (commit-start-startOffsetMs)/(steady+endOffsetMs-startOffsetMs);
    const at = commit - (startOffsetMs+(endOffsetMs-startOffsetMs)*fraction);
    assert.ok(Number.isFinite(at));
    if (at>=start && at<end) {
      measured.set(id,{at,uncertaintyMs});
      seconds[Math.floor((at-start)/1000)]++;
    }
  }
  for (const [run,r] of runs) assert.equal(byRun.get(run).size,r.last-r.first,'incomplete commit export');
  const captureEnd = single('end').at;
  const delays = [];
  let oversized=0;
  for (const {channel,seq,id,bytes,at} of byType('event')) {
    const stream = streams.get(channel);
    const {run} = targets[Math.floor(channel/copies)];
    assert.ok(Number.isSafeInteger(bytes) && bytes>0 && Number.isFinite(at) && at>=stream.at && at<=captureEnd);
    assert.equal(seq,++stream.after,'stream gap or duplicate');
    assert.equal(byRun.get(run).get(seq),id,'event does not match database');
    const committed = measured.get(id);
    if (committed===undefined) continue;
    if (bytes>2048) oversized++;
    const elapsed = at-committed.at+committed.uncertaintyMs;
    assert.ok(elapsed>=0,'check clock calibration');
    delays.push(elapsed);
  }
  const missing = measured.size*copies-delays.length;
  const latency = percentiles(delays);
  const replay = byType('replay'), recovered = single('recovered');
  assert.equal(replay.length,1000);
  assert.ok(recovered.start>=single('end').at && recovered.at>=recovered.start);
  let previous = recovered.start;
  for (const [i,event] of replay.entries()) {
    assert.equal(event.seq,recovered.last-999+i);
    assert.equal(byRun.get(recovered.run).get(event.seq),event.id);
    assert.ok(event.at>=previous && event.at<=recovered.at && event.bytes>0);
    previous = event.at;
  }
  const replayMs = recovered.at-recovered.start;
  const rate = measured.size/(steady/1000);
  const eligible = capacity.withinTarget && maxRttMs<=100 && rate>=20 && !seconds.includes(0) && !oversized && !missing
    && latency.p95!==null && latency.p95<=1000 && replayMs<=5000 && replay.every(r=>r.bytes<=2048)
    && Object.values(api).every(r=>r.withinTarget && r.errors===0);
  return {scope:'metadata_sse_host',capacity,eligibleForReview:eligible,api,clock:clockSummary,
    subscriptions:streams.size,stableSeconds:steady/1000,distinctEvents:measured.size,eventsPerSecond:rate,
    minimumPerSecond:Math.min(...seconds),maximumPerSecond:Math.max(...seconds),
    visibilityUpperMs:{...latency,missing,oversized},replayMs,replayMaxBytes:Math.max(...replay.map(r=>r.bytes))};
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length,3);
    const load = name=>readFile(path.join(process.argv[2],name),'utf8');
    const rows = async name=>(await load(name)).trim().split(/\r?\n/).map(line=>JSON.parse(line));
    const clock=JSON.parse(await load('clock.json'));
    // Eight is the active slot limit, not the number of dedicated hosts.
    assert.ok(Array.isArray(clock.hostOffsetsMs) && clock.hostOffsetsMs.length>0);
    const hosts=await Promise.all(clock.hostOffsetsMs.map(async (offsetMs,i)=>({offsetMs, rows:await rows('host-'+i+'.jsonl')})));
    const report = analyze(await rows('samples.jsonl'),await rows('commits.jsonl'),
      await rows('timings.jsonl'),clock,hosts);
    console.log(JSON.stringify(report,null,2));
    if (!report.eligibleForReview) process.exitCode=1;
  } catch (error) {
    const location = error.stack?.split('\n').find(line=>line.includes('report.mjs:'))?.match(/report\.mjs:\d+/)?.[0];
    console.error('Incomplete or inconsistent private samples. Check',location ?? 'input files');
    process.exitCode=1;
  }
}
