import assert from 'node:assert/strict';
import { setMaxListeners } from 'node:events';
import { appendFileSync, closeSync, openSync } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openEventProbe } from '../../../apps/control-plane/workbench-stream.integration.ts';

export const warmup = 120_000, steady = 900_000, copies = 5;
export const categories = ['tasks','deployments','snapshot','events'];
export const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const now = () => performance.timeOrigin + performance.now();

export function checkTargets(targets) {
  assert.ok(Array.isArray(targets) && targets.length === 20);
  const orgs = new Map();
  for (const {organization,project,run} of targets) {
    for (const field of [organization,project,run]) assert.match(field,uuid);
    if (!orgs.has(organization)) orgs.set(organization,new Set());
    orgs.get(organization).add(project);
  }
  assert.ok(orgs.size === 10 && [...orgs.values()].every(projects=>projects.size===2));
  assert.equal(new Set(targets.map(t=>t.run)).size,20);
}

export function checkConfig({origin,origins,targets}) {
  checkTargets(targets);
  assert.ok((origin===undefined)!==(origins===undefined));
  if (origins!==undefined) {
    assert.ok(origins && Object.keys(origins).length===10 && new Set(Object.values(origins)).size===10);
  }
  const owners = new Map();
  const routed = targets.map(t=>{
    const endpoint = origins===undefined ? origin : origins[t.organization];
    const url = new URL(endpoint);
    assert.ok(url.protocol==='https:' && url.origin===endpoint);
    assert.ok(typeof t.token==='string' && /^\S{1,16384}$/.test(t.token));
    if (origins && owners.has(t.token)) assert.ok(owners.get(t.token)===t.organization);
    owners.set(t.token,t.organization);
    return {...t,origin:endpoint};
  });
  // The database export additionally checks the actual principal IDs.
  assert.ok(owners.size>=10);
  return routed;
}

export function cursorFiles(cursors,dedicated) {
  const files = new Map();
  for (const t of cursors) {
    const name = dedicated ? 'targets-'+t.organization+'.csv' : 'targets.csv';
    files.set(name,(files.get(name)??'')+[t.organization,t.project,t.run,t.seq].join(',')+'\n');
  }
  return files;
}

function url(origin,t) {
  return origin + '/v1/organizations/' + t.organization + '/projects/' + t.project + '/runs/' + t.run;
}

async function startCursor(origin,t) {
  const response = await fetch(url(origin,t), {headers:{authorization:'Bearer '+t.token},
    signal:AbortSignal.timeout(10_000),redirect:'error'});
  assert.equal(response.status,200);
  const {run,last_seq:seq} = await response.json();
  assert.ok(run.id===t.run && run.scope.organization_id===t.organization && run.scope.project_id===t.project);
  assert.ok(Number.isSafeInteger(seq) && seq > 0);
  return {organization:t.organization,project:t.project,run:t.run,seq};
}

export function receipt(event,target,seq) {
  assert.ok(event.run_id===target.run && event.seq===seq && uuid.test(event.event_id));
  const bytes = Buffer.byteLength(JSON.stringify(event));
  return {seq,bytes,id:event.event_id};
}

async function observe(origin,t,after,channel,signal,log,connected) {
  const stream = await openEventProbe(url(origin,t)+'/stream',t.token,String(after),signal,connected);
  log({type:'open',channel,after,at:now()});
  try {
    while (!signal.aborted) {
      const event = await stream.event();
      const at = now();
      log({type:'event',channel,at,...receipt(event,t,++after)});
    }
  } finally {
    await stream.close().catch(()=>{});
  }
}

export async function query(origin,t,category,log,signal) {
  const endpoints = {tasks:origin+'/v1/workbench/tasks', deployments:origin+'/v1/workbench/deployments',
    snapshot:url(origin,t), events:url(origin,t)+'/events?limit=8'};
  const at = now();
  let status = 0, id = null, ok = false;
  try {
    const response = await fetch(endpoints[category], {redirect:'error',cache:'no-store',
      headers:{authorization:'Bearer '+t.token,'x-harniqo-measure':'1'},
      signal:AbortSignal.any([signal, AbortSignal.timeout(10_000)])});
    status = response.status;
    id = response.headers.get('x-harniqo-sample');
    if (!uuid.test(id)) id = null;
    if (status === 200) {
      const value = await response.json();
      ok = category==='snapshot' ? value.run?.id===t.run : category==='events'
        ? value.run_id===t.run && Array.isArray(value.events) : Array.isArray(category==='tasks' ? value.items : value.deployments);
    } else await response.body?.cancel();
  } catch {
    // Transport and parse failures remain in the error denominator.
  }
  log({type:'request',at,category,id,status,ok,clientMs:now()-at});
}

async function metadata(targets,category,begin,signal,log) {
  const outstanding = new Set();
  try {
    for (let tick=0;tick<(warmup+steady)/500;tick++) {
      const due = begin + tick*500;
      while (now()<due) await delay(Math.max(1,due-now()),undefined,{signal});
      if (now()-due >= 500) throw new Error('sampler_lag');
      const target = targets[tick % targets.length];
      const pending = query(target.origin,target,category,log,signal);
      outstanding.add(pending);
      pending.then(()=>outstanding.delete(pending),()=>{});
      assert.ok(outstanding.size <= 24);
    }
  } finally { await Promise.all(outstanding); }
}

export async function replay(origin,t,last,log) {
  assert.ok(last>=1000);
  const start = now();
  const stream = await openEventProbe(url(origin,t)+'/stream',t.token,String(last-1000),AbortSignal.timeout(15_000));
  try {
    for (let seq=last-999;seq<=last;seq++) {
      const event = await stream.event();
      log({type:'replay',at:now(),...receipt(event,t,seq)});
    }
    log({type:'recovered',start,at:now(),run:t.run,last});
  } finally { await stream.close().catch(()=>{}); }
}

async function sample(config,directory) {
  const targets = checkConfig(config);
  const dedicated = config.origins!==undefined;
  await mkdir(directory,{mode:0o700});
  const fd = openSync(path.join(directory,'samples.jsonl'),'wx',0o600);
  const log = row=>appendFileSync(fd,JSON.stringify(row)+'\n');
  const stop = new AbortController();
  setMaxListeners(160,stop.signal);
  const jobs = [];
  let failure;
  const fail = reason=>{
    if (!stop.signal.aborted) {
      failure = reason;
      log({type:'interrupted',reason,at:now()});
      stop.abort();
    }
  };
  const seen = new Map();
  const watcher = setInterval(()=>{
    if ([...seen.values()].some(at=>now()-at>7000)) fail('silent_stream');
  },1000);
  try {
    const cursors = await Promise.all(targets.map(t=>startCursor(t.origin,t)));
    log({type:'targets',targets:cursors,dedicated});
    // Export only identifiers and start cursors, never credentials or event bodies.
    for (const [name,csv] of cursorFiles(cursors,dedicated)) {
      await writeFile(path.join(directory,name),csv,{flag:'wx',mode:0o600});
    }
    for (let channel=0;channel<targets.length*copies;channel++) {
      const i = Math.floor(channel/copies);
      jobs.push(observe(targets[i].origin,targets[i],cursors[i].seq,channel,stop.signal,log,()=>seen.set(channel,now()))
        .catch(()=>fail('stream_'+channel)));
    }
    const deadline = now()+30_000;
    while (seen.size < 100) {
      if (now()>deadline) fail('connection_timeout');
      await delay(50,undefined,{signal:stop.signal});
    }
    const begin = now()+100;
    log({type:'begin',at:begin});
    for (const category of categories) jobs.push(metadata(targets,category,begin,stop.signal,log)
      .catch(()=>fail('metadata_'+category)));
    await delay(begin-now()+warmup+steady+10_000,undefined,{signal:stop.signal});
    if (stop.signal.aborted) throw new Error('sampling_interrupted');
    log({type:'end',at:now()});
    stop.abort();
    await Promise.all(jobs);
    const after = await Promise.all(targets.map(t=>startCursor(t.origin,t)));
    const index = after.findIndex((t,i)=>t.seq-cursors[i].seq>=1000);
    assert.ok(index>=0);
    await replay(targets[index].origin,targets[index],after[index].seq,log);
  } finally {
    clearInterval(watcher);
    stop.abort();
    await Promise.allSettled(jobs);
    closeSync(fd);
  }
  assert.ok(!failure);
}

if (import.meta.main) {
  try {
    const [file,directory] = process.argv.slice(2);
    assert.ok(process.argv.length===4 && directory);
    const stat = await lstat(file);
    assert.ok(stat.isFile() && stat.uid===process.getuid() && !(stat.mode&0o077));
    await sample(JSON.parse(await readFile(file,'utf8')),directory);
    console.log('Sampling finished. Export server timings and transaction commits before analysis.');
  } catch {
    console.error('Sampling incomplete. Check protected configuration, stream availability and private sample files.');
    process.exitCode = 1;
  }
}
