import { platformBuild } from './platform-fixture';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DesktopWorkbench } from '../src/main/workbench';
import { runStreamFrames } from '../src/main/run-stream';

const org = randomUUID(), project = randomUUID(), session = randomUUID(), deployment = randomUUID();
const runId = randomUUID(), revisionId = randomUUID(), reader = randomUUID();
const scope = { organization_id: org, project_id: project };
const path = `/v1/organizations/${org}/projects/${project}/runs/${runId}`;
const headers = { 'content-type': 'text/event-stream; charset=utf-8' };

function snapshot(state: string, revision: number, last: number, text?: string) {
  return { run: { id: runId, session_id: session, deployment_revision_id: revisionId, scope, state, revision },
    prompt: '任务', last_seq: last, ...(text === undefined ? {} : { output: { through_seq: last, text } }) };
}

function frame(seq: number, payload: object) {
  return `id: ${seq}\r\ndata: ${JSON.stringify({ seq, event_id: randomUUID(), run_id: runId, ...payload })}\r\n\r\n`;
}
function delta(seq: number, text: string) {
  return frame(seq, { source: { type: 'text.delta', scope, run_id: runId, payload: { text, block_id: randomUUID() } } });
}
function status(seq: number, state: string, revision: number) {
  return frame(seq, { platform: { type: 'run.status_changed', payload: { state, run_revision: revision } } });
}

async function fixture(serve: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const workbench = new DesktopWorkbench('https://api.example.invalid', 'test-token', Date.now() + 60_000, async (input, init = {}) => {
    const url = new URL(String(input));
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-token');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    if (url.pathname === '/v1/handshakes') return Response.json({ platform_id: org, platform_epoch: project,
      ...platformBuild, selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'] });
    if (url.pathname === '/v1/workbench/deployments') return Response.json({ deployments: [{
      id: deployment, name: 'Hermes', harness: 'hermes', ...scope, session_id: session, deployment_revision_id: revisionId,
      configuration_revision_id: revisionId, input_snapshot_id: revisionId, budget_policy_id: revisionId,
    }] });
    if (url.pathname.endsWith(`/sessions/${session}/runs`) && url.searchParams.has('cursor')) {
      return Response.json({ runs: Array.from({ length: 20 }, () => ({
        id: randomUUID(), state: 'succeeded', accepted_at: '2026-12-09T00:00:00Z', deployment_revision_id: revisionId, prompt_preview: '较早任务',
      })), next_cursor: null });
    }
    if (url.pathname.endsWith(`/sessions/${session}/runs`)) return Response.json({ runs: [{
      id: runId, state: 'running', accepted_at: '2026-12-10T00:00:00Z', deployment_revision_id: revisionId, prompt_preview: '任务',
    }], next_cursor: null });
    if (url.pathname === path + '/events') return serve(url,init);
    if (url.pathname === path) assert.ok(['','?include_prompt=true','?include_prompt=true&include_output=true'].includes(url.search));
    else {
      assert.equal(url.pathname, path + '/stream');
      assert.equal(new Headers(init.headers).get('accept'), 'text/event-stream');
      assert.equal(new Headers(init.headers).get('last-event-id'), url.searchParams.get('after'));
    }
    return serve(url, init);
  }, { sourceCommit: 'a'.repeat(40), appVersion: '0.1.0' });
  assert.ok((await workbench.list()).ok);
  assert.ok((await workbench.history(deployment, undefined)).ok);
  return workbench;
}

test('event journal starts at the retained tail, drops sensitive data and rejects gaps, duplicates and foreign sources', async () => {
  const source = { type:'text.preview_delta', run_id:runId, scope, attempt_id:randomUUID(), runtime_instance_id:randomUUID(),
    stream_id:randomUUID(), binding:'sensitive', payload:{text:'sensitive'} };
  const row = (seq:number) => ({event_id:randomUUID(), persisted_at:'2026-12-20T09:00:00Z',run_id:runId,seq,source:{...source,source_seq:seq}});
  let rows: object[] = [row(7),row(8)];
  let pruned=2;
  let pages=0;
  const client=await fixture(url=>{
    if (url.pathname===path) return Response.json({...snapshot('running',3,8),events_pruned_through:pruned});
    pages++;
    assert.equal(url.search,'?after=6&limit=4&include_native=true');
    return Response.json({run_id:runId,events:rows,next_after:8,has_more:false});
  });
  const result=await client.events(runId,undefined);
  assert.ok(result.ok);
  assert.equal(result.previousAfter,2);
  assert.equal(result.lastSeq,8);
  assert.equal(result.events[0]?.characters,9);
  assert.equal(JSON.stringify(result).includes('sensitive'),false);
  const good=row(7);
  for (const bad of [row(9),{...row(8),event_id:good.event_id},{...row(8),source:{...good.source,scope:{...scope,project_id:randomUUID()}}},
      {...row(8),run_id:randomUUID()},{...row(8),platform:{}}]) {
    rows=[good,bad];
    assert.deepEqual(await client.events(runId,6),{ok:false,error:'invalid_workbench_response'});
  }
  assert.equal(pages,6);
  pruned=3;
  assert.deepEqual(await client.events(runId,6),{ok:false,error:'cursor_expired'});
  pruned=8;
  assert.deepEqual(await client.events(runId,6),{ok:false,error:'cursor_expired'});
  assert.deepEqual(await client.events(runId,undefined),{ok:true,lastSeq:8,after:8,nextAfter:8,hasMore:false,prunedThrough:8,events:[]});
  assert.equal(pages,6);
  client.close();
});

test('native logs retain original field names and raw timing but never forward previews or mismatched calls', async () => {
  const record = {run_id:'run_'+'c'.repeat(32),seq:12,event:'tool.completed',tool_call_id:'read1',tool:'read_file',
    duration:0.1234,error:false};
  const source = {type:'tool.completed',run_id:runId,scope,attempt_id:randomUUID(),runtime_instance_id:randomUUID(),
    stream_id:randomUUID(),source_seq:1,payload:{tool_call_id:'read1',elapsed_ms:123,outcome:'succeeded'}};
  let patch:object = {preview:'private',args:{private:true}};
  const client=await fixture(url=>url.pathname===path ? Response.json(snapshot('running',1,1)) :
    Response.json({run_id:runId,events:[{event_id:randomUUID(),run_id:runId,seq:1,persisted_at:'2026-12-20T01:02:03Z',
      source,native_log:{...record,...patch}}],next_after:1,has_more:false}));
  const result=await client.events(runId,undefined);
  assert.ok(result.ok);
  assert.deepEqual(result.events[0]?.nativeLog,record);
  for (patch of [{tool_call_id:'other'},{duration:0.2},{run_id:'foreign'},{event:'message.delta'},{error:true}]) {
    assert.deepEqual(await client.events(runId,undefined),{ok:false,error:'invalid_workbench_response'});
  }
  client.close();
});

test('identity projection preserves native receipts without loading event output, rejects conflicting scopes', async () => {
  const workspace = randomUUID(), attempt = randomUUID(), native = {
    native_id: 'fixture-session', workspace_id: workspace, harness_release_id: randomUUID(),
    runtime_instance_id: randomUUID(), instance_generation: 3, recovery_kind: 'native_resume',
  };
  const input = randomUUID();
  const reference = {attempt_id: attempt, native_run_id: 'fixture-run'};
  const data = snapshot('succeeded', 7, 10);
  const raw = {...data.run, workspace_id:workspace, input_snapshot_id:input, native_session:native, active_attempt_id:null};
  let body:object = {...data,run:raw,execution:reference};
  const client = await fixture(() => Response.json(body));
  const read = () => client.read(runId,'identity');
  const result = await read();
  assert.ok(result.ok);
  assert.deepEqual(result.run.identity, {sessionId:session, workspaceId:workspace, inputSnapshotId:input, attemptId:attempt,
    nativeRunId:'fixture-run', native:{sessionId:'fixture-session', harnessReleaseId:native.harness_release_id,
      runtimeInstanceId:native.runtime_instance_id, generation:3, recovery:'native_resume'}});
  assert.equal(result.run.prompt,undefined);
  assert.equal(result.run.reply,undefined);
  for (const change of [{active_attempt_id:randomUUID()}, {native_session:null}, {workspace_id:randomUUID()},
    {native_session:{...native,recovery_kind:'other'}},{native_session:{...native,native_id:'spoof\n'}}]) {
    body={...data,run:{...raw,...change},execution:reference};
    assert.deepEqual(await read(),{ok:false,error:'invalid_workbench_response'});
  }
  assert.deepEqual(await client.read(runId,'private'),{ok:false,error:'invalid_workbench_input'});
  client.close();
});

test('the selected terminal Run stays addressable beyond the location cache until its reader leaves', async () => {
  const client = await fixture(() => Response.json(snapshot('succeeded', 2, 2, '完成')));
  const browse = async () => {
    for (let i = 0; i < 8; i++) assert.ok((await client.history(deployment, 'older' + i)).ok);
  };
  assert.ok((await client.follow(runId, reader)).ok);
  await browse();
  assert.ok((await client.follow(runId, reader)).ok);
  client.unfollow(reader);
  await browse();
  assert.deepEqual(await client.follow(runId, reader), { ok: false, error: 'invalid_workbench_input' });
  client.close();
});

test('unsupported native operation explains an uncertain run only until the next revision', async () => {
  const update = frame(3, {platform: {type: 'run.status_changed', payload: {
    state: 'reconciling', run_revision: 3, reason: 'native_operation_unsupported', detail: 'private upstream detail',
  }}});
  const workbench = await fixture(url => url.pathname === path ? Response.json(snapshot('running', 2, 2))
    : new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(status(1, 'accepted', 1) + status(2, 'running', 2) + update));
        controller.enqueue(new TextEncoder().encode(status(4, 'cancelled', 4)));
        controller.close();
      }}), {headers}));
  try {
    await workbench.follow(runId, reader);
    const uncertain = await workbench.follow(runId, reader);
    assert.ok(uncertain.ok);
    assert.equal(uncertain.run.state, 'reconciling');
    assert.match(uncertain.run.message ?? '', /不支持/);
    assert.doesNotMatch(JSON.stringify(uncertain), /private/);
    const done = await workbench.follow(runId, reader);
    assert.ok(done.ok);
    assert.equal(done.run.state, 'cancelled');
    assert.equal(done.run.message, undefined);
  } finally { workbench.close(); }
});

test('live run renders deltas, reconnects at the validated sequence, and deduplicates overlap', async () => {
  const first = delta(3, '开始');
  const cursors: string[] = [];
  const workbench = await fixture(url => {
    if (url.pathname === path) return Response.json(snapshot('running', 2, 2));
    cursors.push(url.search);
    return new Response(cursors.length === 1 ? ': heartbeat\n\n' + status(1, 'accepted', 1) + status(2, 'running', 2) + first
      : first + delta(4, '结束') + status(5, 'succeeded', 3), { headers });
  });
  assert.deepEqual(await workbench.follow(randomUUID(), reader), { ok: false, error: 'invalid_workbench_input' });
  const read = () => workbench.follow(runId, reader);
  const running = { id: runId, state: 'running', deploymentId: deployment, revision: 2, prompt: '任务' };
  assert.deepEqual(await read(), { ok: true, run: running });
  assert.deepEqual(await read(), { ok: true, run: { ...running, reply: '开始', generating: true } });
  assert.deepEqual(await read(), { ok: false, error: 'business_unavailable' });
  assert.deepEqual(await read(), { ok: true, run: { ...running, reply: '开始结束', revision: 3, state: 'succeeded' } });
  assert.deepEqual(cursors, ['?after=0', '?after=3']);
  workbench.close();
});

test('a waiting run clears the offline notice once on a complete heartbeat, without advancing the cursor', async () => {
  const cursors: string[] = [];
  const workbench = await fixture(url => {
    if (url.pathname === path) return Response.json(snapshot('waiting_approval', 3, 4, '已保存'));
    cursors.push(url.search);
    if (cursors.length === 1) return new Response(': connected\n\n: heartbeat\n\n', { headers });
    if (cursors.length === 2) return new Response(': connected\n\n: heartbeat\n', { headers });
    if (cursors.length === 3) return new Response(new ReadableStream({ start(controller) {
      for (const chunk of [': connected\n\n: heart', 'beat\r\n\r\n', ': heartbeat\n\n']) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    } }), { headers });
    return new Response(delta(5, '完成') + status(6, 'succeeded', 4), { headers });
  });
  const read = () => workbench.follow(runId, reader);
  const waiting = await read();
  assert.partialDeepStrictEqual(waiting, { ok: true, run: { state: 'waiting_approval', reply: '已保存' } });
  const offline = { ok: false, error: 'business_unavailable' };
  assert.deepEqual(await read(), offline);
  assert.deepEqual(await read(), offline);
  assert.deepEqual(await read(), waiting);
  assert.deepEqual(await read(), offline);
  assert.partialDeepStrictEqual(await read(), { ok: true, run: { state: 'succeeded', reply: '已保存完成' } });
  assert.deepEqual(cursors, Array(4).fill('?after=4'));
  workbench.close();
});

test('reconnect heartbeats cannot publish a partial replay before the snapshot cursor', async () => {
  const cursors: string[] = [];
  const workbench = await fixture(url => {
    if (url.pathname === path) return Response.json(snapshot('waiting_input', 3, 4));
    cursors.push(url.search);
    if (cursors.length === 1) return new Response(status(1, 'accepted', 1), { headers });
    if (cursors.length === 2) return new Response(delta(2, '前') + ': heartbeat\n\n', { headers });
    return new Response(delta(3, '后') + status(4, 'waiting_input', 3) + ': heartbeat\n\n', { headers });
  });
  const read = () => workbench.follow(runId, reader);
  assert.ok((await read()).ok);
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await read(), { ok: false, error: 'business_unavailable' });
  assert.partialDeepStrictEqual(await read(), { ok: true, run: { state: 'waiting_input', reply: '前后' } });
  assert.deepEqual(cursors, ['?after=0', '?after=1', '?after=2']);
  workbench.close();
});

test('a disconnect mid-character resumes at the last complete event without losing the reply', async () => {
  const prefix = delta(3, '开头');
  const tail = delta(4, '中文🙂结尾');
  const wire = Buffer.from(prefix + tail);
  const cursors: string[] = [];
  const workbench = await fixture(url => {
    if (url.pathname === path) return Response.json(snapshot('running', 2, 2, ''));
    cursors.push(url.search);
    if (cursors.length === 1) return new Response(wire.subarray(0, wire.indexOf('中') + 1), { headers });
    if (cursors.length === 2) return new Response(wire.subarray(wire.indexOf('id: 4'), wire.indexOf('🙂') + 3), { headers });
    return new Response(tail + status(5, 'succeeded', 3), { headers });
  });
  const read = () => workbench.follow(runId, reader);
  assert.ok((await read()).ok);
  assert.partialDeepStrictEqual(await read(), { ok: true, run: { state: 'running', reply: '开头' } });
  assert.deepEqual(await read(), { ok: false, error: 'business_unavailable' });
  assert.deepEqual(await read(), { ok: false, error: 'business_unavailable' });
  assert.partialDeepStrictEqual(await read(), { ok: true, run: { state: 'succeeded', reply: '开头中文🙂结尾' } });
  assert.deepEqual(cursors, ['?after=2', '?after=3', '?after=3']);
  workbench.close();
});

test('tracks parallel tools and children, discards private fields and removes stale activity at termination', async () => {
  const source = (seq:number, type:string, payload:object) => frame(seq,{source:{scope,run_id:runId,type,payload}});
  const start = (seq:number, id:string) => source(seq,'tool.started',{tool_call_id:id,tool_name:'read_file',preview:'private'});
  const child = (seq:number, status:string) => source(seq,'subtask.updated',{subtask_id:'sa-0',status,summary:'private'});
  const first = start(3,'one');
  const chunks = [first + first + start(4,'two') + child(5,'started'),
    source(6,'tool.completed',{tool_call_id:'two',outcome:'failed',elapsed_ms:2}),
    child(7,'completed') + source(8,'tool.completed',{tool_call_id:'one',outcome:'succeeded',elapsed_ms:8}),
    delta(9,'继续'), start(10,'three') + child(11,'started'), status(12,'cancelled',3)];
  const workbench = await fixture(url => url.pathname === path ? Response.json(snapshot('running',2,2,'')) :
    new Response(new ReadableStream({start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    }}),{headers}));
  const read = async () => {
    const result = await workbench.follow(runId,reader);
    assert.ok(result.ok);
    assert.ok(!JSON.stringify(result).includes('private'));
    return result.run;
  };
  await read();
  const parallel = await read();
  assert.deepEqual(parallel.activeTools?.map(t=>t.callId),['one','two']);
  assert.deepEqual(parallel.activeChildren,['sa-0']);
  const failed = await read();
  assert.deepEqual(failed.activeTools,[{callId:'one',name:'read_file'}]);
  assert.equal(failed.tools?.[0]?.outcome,'failed');
  const waiting = await read();
  assert.ok(!waiting.activeTools?.length && !waiting.activeChildren?.length && !waiting.generating);
  assert.equal(waiting.children?.[0]?.status,'completed');
  assert.equal((await read()).generating,true);
  assert.ok(!(await read()).generating);
  const terminal = await read();
  assert.equal(terminal.state,'cancelled');
  assert.ok(!terminal.activeTools && !terminal.activeChildren && !terminal.generating);
  workbench.close();
});

test('a live gap rebuilds the full prefix once and hides obsolete tool starts during replay',async () => {
  const start = frame(2,{source:{scope,run_id:runId,type:'tool.started',payload:{tool_call_id:'one',tool_name:'read_file'}}});
  const end = frame(3,{source:{scope,run_id:runId,type:'tool.completed',payload:{tool_call_id:'one',outcome:'succeeded',elapsed_ms:1}}});
  const accepted = status(1,'running',1);
  let streams = 0;
  const workbench = await fixture(url => {
    if (url.pathname===path) return Response.json(snapshot('running',1,streams ? 4 : 1));
    assert.equal(url.search,'?after=0');
    const chunks = ++streams===1 ? [accepted+start,delta(4,'跳过')] : [accepted+start,end+delta(4,'恢复')];
    return new Response(new ReadableStream({start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    }}),{headers});
  });
  const read = async () => {
    const result = await workbench.follow(runId,reader);
    assert.ok(result.ok);
    return result.run;
  };
  await read();
  assert.equal((await read()).activeTools?.length,1);
  const rebuilt = await read();
  assert.equal(rebuilt.reply,'恢复');
  assert.ok(!rebuilt.activeTools?.length);
  assert.equal(rebuilt.tools?.length,1);
  assert.equal(streams,2);
  workbench.close();
});

test('a repaired state-only gap surfaces a pending request before any subsequent event', async () => {
  for (const waiting of ['waiting_approval', 'waiting_input']) {
    let streams = 0;
    const waitingEvent = status(3, waiting, 3);
    const workbench = await fixture(url => {
      if (url.pathname === path) return Response.json(streams ? snapshot(waiting, 3, 3) : snapshot('accepted', 1, 1));
      assert.equal(url.search, '?after=0');
      const events = ++streams === 1 ? waitingEvent : status(1, 'accepted', 1) + status(2, 'running', 2) + waitingEvent;
      return new Response(events, { headers });
    });
    assert.partialDeepStrictEqual(await workbench.follow(runId, reader), { ok: true, run: { state: 'accepted' } });
    assert.partialDeepStrictEqual(await workbench.follow(runId, reader),
      { ok: true, run: { state: waiting, revision: 3 } });
    assert.equal(streams, 2);
    workbench.close();
  }
});

test('two separate gaps in a long Run each restore the full reply after verified progress', async () => {
  const prefix = status(1, 'accepted', 1) + status(2, 'running', 2) + delta(3, '甲');
  const fourth = delta(4, '乙'), fifth = delta(5, '丙'), sixth = delta(6, '丁'), seventh = delta(7, '戊');
  const restored = prefix + fourth + fifth;
  const streams = [[prefix, fifth], [restored, seventh], [restored + sixth + seventh, status(8, 'succeeded', 3)]];
  const snapshots = [2, 5, 7];
  const workbench = await fixture(url => {
    if (url.pathname === path) return Response.json(snapshot('running', 2, snapshots.shift()!));
    assert.equal(url.search, '?after=0');
    return new Response(new ReadableStream({ start(controller) {
      for (const chunk of streams.shift()!) controller.enqueue(Buffer.from(chunk));
      controller.close();
    } }), { headers });
  });
  const read = () => workbench.follow(runId, reader);
  assert.ok((await read()).ok);
  for (const reply of ['甲', '甲乙丙', '甲乙丙丁戊']) {
    assert.partialDeepStrictEqual(await read(), { ok: true, run: { state: 'running', reply } });
  }
  assert.partialDeepStrictEqual(await read(), { ok: true, run: { state: 'succeeded', reply: '甲乙丙丁戊' } });
  assert.equal(streams.length, 0);
  workbench.close();
});

test('cursor expiration and gaps replace the body from a scoped snapshot at its exact through_seq', async () => {
  for (const expired of [true, false]) {
    let snapshots = 0;
    const cursors: number[] = [];
    const workbench = await fixture(url => {
      if (url.pathname === path) return Response.json(++snapshots === 1
        ? snapshot('running', 2, 2, '旧') : snapshot('running', 2, 5, '完整'));
      cursors.push(Number(url.searchParams.get('after')));
      if (cursors.length === 1) return expired
        ? Response.json({ code: 'CURSOR_EXPIRED', retry_class: 'after_reconciliation' }, { status: 410 })
        : new Response(delta(4, '有缺口'), { headers });
      return new Response(delta(6, '正文') + status(7, 'succeeded', 3), { headers });
    });
    const read = async () => {
      const update = await workbench.follow(runId, reader);
      assert.ok(update.ok);
      return update.run.reply;
    };
    assert.equal(await read(), '旧');
    assert.equal(await read(), '完整');
    assert.equal(await read(), '完整正文');
    assert.deepEqual(cursors, [2, 5]);
    workbench.close();
  }
});

test('an expired cursor or observed gap cannot resume from a snapshot behind the missing events', async () => {
  for (const expired of [true, false]) {
    let snapshots = 0;
    let streams = 0;
    const workbench = await fixture(url => {
      if (url.pathname === path) {
        ++snapshots;
        return Response.json(snapshot('running', 2, expired ? 2 : 3, '旧'));
      }
      ++streams;
      return expired
        ? Response.json({ code: 'CURSOR_EXPIRED', retry_class: 'after_reconciliation' }, { status: 410 })
        : new Response(delta(5, '缺少第四条'), { headers });
    });
    assert.ok((await workbench.follow(runId, reader)).ok);
    assert.deepEqual(await workbench.follow(runId, reader), { ok: false, error: 'invalid_workbench_response' });
    assert.equal(snapshots, 2);
    assert.equal(streams, 1);
    workbench.close();
  }
});

test('does not skip retained output or accept another project on resync', async () => {
  for (const invalid of ['missing', 'stale', 'scope']) {
    let snapshots = 0;
    const workbench = await fixture(url => {
      if (url.pathname !== path) return Response.json({ code: 'CURSOR_EXPIRED', retry_class: 'after_reconciliation' }, { status: 410 });
      const body = snapshot('running', 2, 5, invalid === 'missing' ? undefined : 'safe');
      if (invalid === 'scope') body.run.scope = { ...scope, project_id: randomUUID() };
      if (invalid === 'stale') body.output!.through_seq = 4;
      return Response.json(++snapshots === 1 ? snapshot('running', 2, 2, '旧') : body);
    });
    assert.ok((await workbench.follow(runId, reader)).ok);
    assert.deepEqual(await workbench.follow(runId, reader), { ok: false, error: 'invalid_workbench_response' });
    workbench.close();
  }
});

test('release and logout abort the outstanding read and free its server stream', async () => {
  for (const logout of [false, true]) {
    let onStream!: () => void;
    let onCancel!: () => void;
    const streamed = new Promise<void>(resolve => { onStream = resolve; });
    const cancelled = new Promise<void>(resolve => { onCancel = resolve; });
    const workbench = await fixture(url => {
      if (url.pathname === path) return Response.json(snapshot('running', 2, 2, '已有'));
      const body = new ReadableStream<Uint8Array>({ pull() { onStream(); }, cancel() { onCancel(); } });
      return new Response(body, { headers });
    });
    assert.ok((await workbench.follow(runId, reader)).ok);
    const pending = workbench.follow(runId, reader);
    await streamed;
    assert.deepEqual(await workbench.follow(runId, reader), { ok: false, error: 'invalid_workbench_input' });
    if (logout) workbench.close();
    else workbench.unfollow(reader);
    const result = await pending;
    assert.equal(result.ok, false);
    await cancelled;
    workbench.close();
  }
});

test('decoder handles fragmented UTF-8, CRLF, heartbeat and incomplete last frame', async () => {
  const wire = new TextEncoder().encode(': heartbeat\r\n\r\n' + delta(3, '中文') + 'id: 4\ndata: {');
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of wire) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const seen = [];
  for await (const batch of runStreamFrames(new Response(stream, { headers }), AbortSignal.timeout(1000))) seen.push(...batch);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.seq, 3);
  assert.deepEqual((seen[0]!.envelope.source as { payload: { text: string } }).payload.text, '中文');
});

test('invalid wire ID, malformed JSON or UTF-8 and oversized unfinished frames are rejected', async () => {
  const badUtf8 = Buffer.concat([Buffer.from('id: 1\ndata: {"text":"'), Buffer.from([0xff]), Buffer.from('"}\n\n')]);
  for (const wire of [badUtf8, 'id: -1\ndata: {}\n\n', 'id: 1\ndata: {\n\n', 'data: ' + 'x'.repeat(2 * 1024 * 1024)]) {
    const frames = runStreamFrames(new Response(wire, { headers }), AbortSignal.timeout(1000));
    await assert.rejects(frames.next(), /invalid_workbench_response/u);
  }
});

test('bounds live previews, exposes only tool summaries, and replaces preview with independently confirmed final output', async () => {
  const preview = (seq: number, text: string) => frame(seq, { source: { type: 'text.preview_delta', scope, run_id: runId,
    payload: { text, block_id: randomUUID() } } });
  const tool = (seq: number) => frame(seq, { source: { type: 'tool.completed', scope, run_id: runId, payload: {
    tool_call_id: 'call-' + seq, elapsed_ms: 21, outcome: 'succeeded', result_file_id: randomUUID(),
  } } });
  const chunks = [
    preview(3, '中'.repeat(65_536)) + preview(4, '还在检查'),
    Array.from({ length: 13 }, (_, index) => tool(5 + index)).join(''),
    delta(18, '核对后的结果') + status(19, 'succeeded', 3),
  ];
  const workbench = await fixture(url => {
    if (url.pathname === path) return Response.json(snapshot('running', 2, 2, ''));
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    } });
    return new Response(stream, { headers });
  });
  const read = async () => {
    const result = await workbench.follow(runId, reader);
    assert.ok(result.ok);
    return result.run;
  };
  await read();
  const live = await read();
  assert.equal(live.preview?.length, 65_536);
  assert.ok(live.preview?.startsWith('…') && live.preview.endsWith('还在检查'));
  assert.equal(live.reply, '');
  const progress = await read();
  assert.equal(progress.hasEarlierTools, true);
  const tools = progress.tools!;
  assert.equal(tools.length, 12);
  assert.deepEqual(tools[0], { callId: 'call-6', outcome: 'succeeded', elapsedMs: 21 });
  const final = await read();
  assert.equal(final.state, 'succeeded');
  assert.equal(final.reply, '核对后的结果');
  assert.equal(final.preview, undefined);
  workbench.close();
});

test('rejects a foreign source scope, a conflicting reused sequence or event identity', async () => {
  const original = delta(3, '原文');
  for (const invalid of [
    frame(4, { source: { scope: { ...scope, organization_id: randomUUID() }, run_id: runId,
      type: 'text.delta', payload: { text: '另一个组织', block_id: randomUUID() } } }),
    delta(3, '不同事件'),
    original.replace('id: 3', 'id: 4').replace('"seq":3', '"seq":4'),
  ]) {
    const workbench = await fixture(url => url.pathname === path ? Response.json(snapshot('running', 2, 2, ''))
      : new Response(original + invalid, { headers }));
    assert.ok((await workbench.follow(runId, reader)).ok);
    assert.deepEqual(await workbench.follow(runId, reader), { ok: false, error: 'invalid_workbench_response' });
    workbench.close();
  }
});

test('reopening a terminal snapshot restores retained tool summaries and reports lost capture independently of final text', async () => {
  const tool = { tool_call_id: 'call-1', elapsed_ms: 35, outcome: 'failed', raw_output: 'never forward to the renderer' };
  const activity = { state: 'truncated', tools: [tool], has_earlier: false, pruned: true };
  let page = { ...snapshot('succeeded', 3, 8, '独立回复'), activity };
  const workspace = await fixture(() => Response.json(page));
  const read = () => workspace.follow(runId, reader);
  const result = await read();
  assert.ok(result.ok);
  assert.equal(result.run.reply, '独立回复');
  assert.equal(result.run.eventsPruned, true);
  assert.equal(result.run.activityState, 'truncated');
  assert.deepEqual(result.run.tools, [{ callId: 'call-1', elapsedMs: 35, outcome: 'failed' }]);
  for (const patch of [{ state: 'fabricated' }, { tools: Array(13).fill(tool) }, { has_earlier: true },
    { tools: [{ ...tool, elapsed_ms: -1 }] }]) {
    page = { ...page, activity: { ...activity, ...patch } };
    assert.deepEqual(await read(), { ok: false, error: 'invalid_workbench_response' });
  }
  workspace.close();
});

test('terminal events carry capture limitations without replacing the final text', async () => {
  for (const activity_state of ['limited', 'unavailable', 'truncated']) {
    const workbench = await fixture(url => url.pathname === path ? Response.json(snapshot('running', 2, 2, '')) :
      new Response(delta(3, '终态') + frame(4, { platform: { type: 'run.status_changed',
        payload: { state: 'succeeded', run_revision: 3, activity_state } } }), { headers }));
    assert.ok((await workbench.follow(runId, reader)).ok);
    const terminal = await workbench.follow(runId, reader);
    assert.ok(terminal.ok);
    assert.equal(terminal.run.activityState, activity_state);
    assert.equal(terminal.run.reply, '终态');
    workbench.close();
  }
});

test('restored history explains a refused continuation without displaying it as a model reply', async () => {
  let state='failed';
  const client=await fixture(()=>Response.json({...snapshot(state,3,3,''),continuation_refusal:'native_session_unavailable'}));
  const result=await client.follow(runId,reader);
  assert.ok(result.ok);
  assert.match(result.run.message!,/原生会话已不可用.*未执行.*分支/u);
  assert.equal(result.run.failureHint,'continuation');
  assert.equal(result.run.reply,'');
  state='succeeded';
  assert.deepEqual(await client.read(runId),{ok:false,error:'invalid_workbench_response'});
  client.close();
});

test('a confirmed failure drops the earlier uncertain diagnosis until the new snapshot is read', async () => {
  const workbench=await fixture(url=>url.pathname===path ?
    Response.json({...snapshot('reconciling',3,3,''),recovery:{category:'uncertain',can_rerun:false}}) :
    new Response(status(4,'failed',4),{headers}));
  const pending=await workbench.follow(runId,reader);
  assert.ok(pending.ok && pending.run.recovery?.category==='uncertain');
  const terminal=await workbench.follow(runId,reader);
  assert.ok(terminal.ok && terminal.run.state==='failed');
  assert.equal(terminal.run.recovery,undefined);
  workbench.close();
});

test('streamed delta limits include the recovered Unicode snapshot and prior frames', async () => {
  const prefix = '\u{20bb7}'.repeat(262142);
  for (const overflow of [false,true]) {
    const events = delta(3,'文') + delta(4,'\u{20bb7}') + (overflow ? delta(5,'末') : '');
    const client = await fixture(url => url.pathname === path
      ? Response.json(snapshot('running',2,2,prefix)) : new Response(events,{headers}));
    try {
      const restored = await client.follow(runId,reader);
      assert.ok(restored.ok && restored.run.reply === prefix);
      const result = await client.follow(runId,reader);
      if (overflow) assert.ok(!result.ok && result.error === 'invalid_workbench_response');
      else assert.ok(result.ok && result.run.reply === prefix + '文\u{20bb7}');
    } finally { client.close(); }
  }
});

test('maximum-size preview frames retain only a bounded, intact Unicode tail', async () => {
  // Produce 80 MiB on demand. Neither the sender nor the reader needs the whole transcript.
  const count = 320;
  const text = '\u{20bb7}'.repeat(65_536);
  let seq = 2;
  const client = await fixture(url => {
    if (url.pathname === path) return Response.json(snapshot('running',2,2,''));
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (seq < count + 2) {
          controller.enqueue(Buffer.from(frame(++seq, { source: { type: 'text.preview_delta', scope,
            run_id: runId, payload: { text, block_id: randomUUID() } } })));
        } else {
          controller.enqueue(Buffer.from(delta(++seq,'完成') + status(++seq,'succeeded',3)));
          controller.close();
        }
      },
    }), {headers});
  });
  try {
    const first = await client.follow(runId,reader);
    assert.ok(first.ok && first.run.state === 'running');
    const tail = '…' + '\u{20bb7}'.repeat(32_767);
    for (let i = 0; i < count; i++) {
      const next = await client.follow(runId,reader);
      assert.ok(next.ok && next.run.preview === tail && !next.run.reply);
    }
    const last = await client.follow(runId,reader);
    assert.ok(last.ok && last.run.state === 'succeeded' && !last.run.preview && last.run.reply === '完成');
  } finally { client.close(); }
});
