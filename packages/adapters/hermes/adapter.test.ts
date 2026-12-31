import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { HermesAdapter } from './adapter.ts';
import type { HermesAdapterOptions, HermesCompletedRun } from './adapter.ts';

test('output approval binds exact live parameters and generation, never session-wide permission', async () => {
  const attemptId = '01234567-1234-4234-b234-123456789abc';
  const details = JSON.stringify([attemptId, '交付 文件.txt', 'text/plain', 7, 'f'.repeat(64)]);
  const parametersSha256 = createHash('sha256').update(details).digest('hex');
  const prompt = { kind: 'approval', prompt_id: 'a'.repeat(32), execution_generation: 5,
    command: '<harniqo_write_output> (plugin approval rule)', choices: ['once', 'deny', 'always', 'session'],
    description: 'harniqo.output.v1 ' + parametersSha256 + ' ' + details };
  const pending = (...controls: unknown[]) => ({ status: 200, data: { run_id: nativeRunId,
    session_id: nativeSessionId, execution_generation: 5, status: 'waiting_for_approval', pending_controls: controls } });
  const receipt = { status: 200, data: { status: 'resolved', run_id: nativeRunId, prompt_id: prompt.prompt_id } };
  const { requests, adapter } = harness(pending(prompt), pending(prompt), receipt, pending(prompt), receipt,
    pending({ ...prompt, prompt_id: 'b'.repeat(32) }), pending({ ...prompt, execution_generation: 6 }),
    pending({ ...prompt, description: prompt.description.replace('交付', 'redacted') }),
    pending({ ...prompt, edit: {} }), pending(prompt, prompt), pending({ ...prompt, command: 'unrecognized' }),
    pending(prompt), { status: 200, data: { ...receipt.data, prompt_id: 'b'.repeat(32) } });
  const run = await adapter.inspect(nativeRunId, nativeSessionId);
  assert.ok(run.status === 'waiting_for_approval' && run.approval);
  const approval = run.approval;
  assert.equal(approval.filename, '交付 文件.txt');
  const respond = (decision: 'allow' | 'deny', expires = Date.now() + 10_000) =>
    adapter.respondApproval(nativeRunId, nativeSessionId, approval, decision, expires);
  await assert.rejects(respond('allow', Date.now() - 1), { code: 'invalid_input' });
  for (const decision of ['allow', 'deny'] as const) {
    assert.deepEqual(await respond(decision), { resolved: true });
    assert.equal(requests.at(-1)?.path, '/v1/runs/' + nativeRunId + '/approval');
    assert.deepEqual(requests.at(-1)?.body, { request_id: prompt.prompt_id, execution_generation: 5,
      choice: decision === 'allow' ? 'once' : 'deny' });
  }
  for (let n = 0; n < 6; n++) await assert.rejects(respond('allow'), { code: 'conflict' });
  assert.equal(requests.filter(r => r.method === 'POST').length, 2);
  await assert.rejects(respond('allow'), { code: 'identity_mismatch' });
});

test('clarify binds every answer to the current question, generation, choices and Run', async () => {
  const prompt = { kind: 'clarify', prompt_id: 'f'.repeat(32), execution_generation: 7, question: '选择格式',
    choices: ['文本', 'PDF'], multi_select: true };
  const pending = (patch = {}) => ({ status: 200, data: { run_id: nativeRunId, session_id: nativeSessionId,
    status: 'running', execution_generation: 7, pending_controls: [{ ...prompt, ...patch }] } });
  const receipt = { status: 200, data: { status: 'resolved', run_id: nativeRunId, prompt_id: prompt.prompt_id } };
  const { requests, adapter } = harness(pending(), pending({ question: 'another question' }), pending({ execution_generation: 9 }),
    pending({ choices: ['PDF', '文本'] }), pending({ prompt_id: 'e'.repeat(32) }), pending(), receipt,
    pending({ choices: [], multi_select: false }), pending({ choices: [], multi_select: false }), receipt);
  const run = await adapter.inspect(nativeRunId, nativeSessionId);
  assert.ok(run.status === 'running' && run.question);
  const expected = run.question;
  const answer = (value: string | string[], expires = Date.now() + 20_000) =>
    adapter.answerQuestion(nativeRunId, nativeSessionId, expected, value, expires);
  for (const invalid of [[], '文本', ['PDF','PDF'], ['other']]) await assert.rejects(answer(invalid), { code: 'invalid_input' });
  await assert.rejects(answer(['PDF'], Date.now() - 1), { code: 'invalid_input' });
  for (let i = 0; i < 4; i++) await assert.rejects(answer(['PDF']), { code: 'conflict' });
  assert.equal(requests.filter(r => r.method === 'POST').length, 0);
  assert.deepEqual(await answer(['文本','PDF']), { resolved: true });
  assert.equal(requests.at(-1)?.path, '/v1/runs/' + nativeRunId + '/clarify');
  assert.deepEqual(requests.at(-1)?.body, { request_id: prompt.prompt_id, execution_generation: 7, answer: '["文本","PDF"]' });
  const open = await adapter.inspect(nativeRunId, nativeSessionId);
  assert.ok(open.status === 'running' && open.question);
  assert.deepEqual(await adapter.answerQuestion(nativeRunId, nativeSessionId, open.question, '简体中文', Date.now() + 5000), { resolved: true });
});

type NativeResponse = { status: number; data?: unknown; raw?: Buffer; hold?: boolean; sse?: (string | Buffer)[] };
const nativeSessionId = 'harniqo_0123456789abcdef';
const nativeRunId = 'run_0123456789abcdef0123456789abcdef';
const input = { nativeSessionId, text: '请输出测试回执', idempotencyKey: 'harniqo-0123456789abcdef' };
const completed = { nativeRunId, nativeSessionId, status: 'completed', output: '回执\n就绪' } satisfies HermesCompletedRun;

function harness(...responses: NativeResponse[]) {
  const requests: { path: string; method: unknown; headers: unknown; body: unknown }[] = [];
  const streams: Readable[] = [];
  const request: NonNullable<HermesAdapterOptions['request']> = (url, options, callback) => {
    const outgoing = new EventEmitter();
    return Object.assign(outgoing, {
      end(payload?: Buffer) {
        requests.push({ path: url.pathname + url.search, method: options.method,
          headers: options.headers, body: payload ? JSON.parse(payload.toString()) : undefined });
        const fixture = responses.shift();
        assert.ok(fixture, 'unexpected native request');
        const body = fixture.sse && !fixture.hold ? Readable.from(fixture.sse.map(value => Buffer.from(value))) : new PassThrough();
        streams.push(body);
        const response = Object.assign(body, {
          statusCode: fixture.status,
          headers: { 'content-type': fixture.sse ? 'text/event-stream' : 'application/json; charset=utf-8' },
          complete: !fixture.hold, setTimeout() { return this; },
        }) as unknown as IncomingMessage;
        options.signal?.addEventListener('abort', () => body.destroy(new Error('network details withheld')), { once: true });
        callback(response);
        if (body instanceof PassThrough && !fixture.hold) body.end(fixture.raw ?? JSON.stringify(fixture.data));
      },
    }) as unknown as ClientRequest;
  };
  return { requests, streams, adapter: new HermesAdapter({ origin: 'http://127.0.0.1:10010', token: 'synthetic-test-token', request }) };
}

test('continuation verifies the ordered Hermes transcript across a tool-heavy page boundary',async()=>{
  const user={role:'user',content:'same'};
  const answer=(content:string)=>({role:'assistant',content});
  const prior=[{matchesInput:(value:string)=>value==='same',reply:'first'},
    {matchesInput:(value:string)=>value==='same',reply:'second'}];
  const page=(rows:unknown[],offset=0,session_id=nativeSessionId)=>({status:200,data:{session_id,
    pagination:{limit:32,order:'oldest',offset,returned:rows.length},
    data:rows.map((row,i)=>({id:1+i+offset,session_id,...row as object}))}});
  const steps=Array.from({length:15},()=>[{role:'assistant',content:'private',tool_calls:[{}]},
    {role:'tool',content:'result'}]).flat();
  const first=[user,...steps,{...answer('hidden'),display_kind:'hidden'}];
  const last=[answer('first'),user,answer('second')];
  const signal=AbortSignal.timeout(2000);
  const {adapter,requests}=harness(page(first),page(last,32));
  assert.equal(await adapter.verifyHistory(nativeSessionId,prior,signal),true);
  assert.ok(requests.every(r=>r.method==='GET'));
  assert.deepEqual(requests.map(r=>new URL(r.path,'http://localhost').searchParams.get('offset')),['0','32']);
  for (const rows of [[],[user,...last.slice(1)],[user,answer('changed'),...last.slice(1)],
    [{...user,content:'changed'},...last],[user,...last,user],[user,answer('first')]]) {
    assert.equal(await harness(page(rows)).adapter.verifyHistory(nativeSessionId,prior,signal),false);
  }
  assert.equal(await harness(page([user,...last],0,'foreign')).adapter.verifyHistory(nativeSessionId,prior,signal),false);
  assert.equal(await harness({status:404,data:{}}).adapter.verifyHistory(nativeSessionId,prior,signal),false);
  await assert.rejects(harness(page(first),page(last)).adapter.verifyHistory(nativeSessionId,prior,signal),{code:'invalid_response'});
  await assert.rejects(harness({status:503}).adapter.verifyHistory(nativeSessionId,prior,signal),{code:'upstream_http_error'});
});

test('separates unsupported operations from missing runs, denied access and upstream outages', async () => {
  for (const [status, code] of [[405, 'unsupported_operation'], [501, 'unsupported_operation'],
    [404, 'not_found'], [403, 'unauthorized'], [503, 'upstream_http_error']] as const) {
    const reply = { status, raw: Buffer.from('private gateway detail') };
    const { adapter, requests } = harness(reply, reply);
    await assert.rejects(adapter.start(input), { code, status, message: code });
    await assert.rejects(collect(adapter.followEvents(nativeRunId, null)), { code, status, message: code });
    assert.equal(requests.length, 2);
  }
});

test('creates or attaches the exact session and preserves native run and replay identity', async () => {
  const { requests, adapter } = harness(
    { status: 201, data: { object: 'hermes.session', session: { id: nativeSessionId } } },
    { status: 409, data: { error: { code: 'session_exists' } } },
    { status: 200, data: { object: 'hermes.session', session: { id: nativeSessionId } } },
    { status: 202, data: { run_id: nativeRunId, status: 'queued', replayed: false } },
    { status: 202, data: { run_id: nativeRunId, status: 'completed', replayed: true } },
  );
  assert.deepEqual(await adapter.attach(nativeSessionId, '测试'), { nativeSessionId });
  assert.deepEqual(await adapter.attach(nativeSessionId, '测试'), { nativeSessionId });
  assert.deepEqual(await adapter.start(input), { nativeRunId, replayed: false });
  assert.deepEqual(await adapter.start(input), { nativeRunId, replayed: true });
  assert.deepEqual(requests.map(({ path, method, body }) => [method, path, body]), [
    ['POST', '/api/sessions', { id: nativeSessionId, title: '测试' }],
    ['POST', '/api/sessions', { id: nativeSessionId, title: '测试' }],
    ['GET', `/api/sessions/${nativeSessionId}`, undefined],
    ['POST', '/v1/runs', { session_id: nativeSessionId, input: input.text }],
    ['POST', '/v1/runs', { session_id: nativeSessionId, input: input.text }],
  ]);
  for (const request of requests.slice(-2)) assert.partialDeepStrictEqual(request.headers, {
    authorization: 'Bearer synthetic-test-token', 'idempotency-key': input.idempotencyKey,
  });
});

test('reads only the persisted assistant answer that matches the completed native run', async () => {
  const { adapter } = harness(
    { status: 200, data: { run_id: nativeRunId, session_id: nativeSessionId, status: 'completed',
      output: completed.output, model: 'virtual-model', runtime: { model: 'provider/model-v42' } } },
    { status: 200, data: { session_id: nativeSessionId, data: [
      { role: 'user', content: input.text },
      { role: 'assistant', content: 'Checking', tool_calls: [{ id: 'tool_1' }] },
      { role: 'tool', content: completed.output },
      { role: 'assistant', content: [{ type: 'text', text: '回执' }, { type: 'image_url' }, { type: 'output_text', text: '就绪' }] },
      { role: 'assistant', display_kind: 'hidden', content: 'internal diagnostic' },
    ] } },
  );
  const run = await adapter.inspect(nativeRunId, nativeSessionId);
  assert.deepEqual(run, { ...completed, model: 'provider/model-v42' });
  assert.equal(run.status === 'completed' && await adapter.readReply(run), completed.output);
});

test('does not substitute requested model, an earlier answer, or the payload of a tool', async () => {
  const { adapter } = harness(
    { status: 200, data: { run_id: nativeRunId, session_id: nativeSessionId, status: 'unknown', model: 'requested-model' } },
    { status: 200, data: { session_id: nativeSessionId, data: [
      { role: 'assistant', content: completed.output }, { role: 'user', content: '下一轮' },
      { role: 'tool', content: completed.output },
    ] } },
    { status: 200, data: { session_id: nativeSessionId, data: [{ role: 'assistant', content: '另一个回复' }] } },
  );
  assert.deepEqual(await adapter.inspect(nativeRunId, nativeSessionId), { nativeRunId, nativeSessionId, status: 'unknown' });
  assert.equal(await adapter.readReply(completed), undefined);
  assert.equal(await adapter.readReply(completed), undefined);
});

test('attributes terminal tokens to individual authority admissions and recovers the recorded served model', async () => {
  const first = { object: 'hermes.run', run_id: nativeRunId, session_id: nativeSessionId, status: 'completed', output: 'ok',
    admission_id: 'a'.repeat(32), execution_generation: 2, model: 'requested-only', usage: {
      input_tokens: 80, output_tokens: 7, total_tokens: 87, runtime: { model: 'served-A', requested: { model: 'requested-only' } },
    } };
  const second = { ...first, run_id: 'run_' + 'a'.repeat(32), admission_id: 'b'.repeat(32), execution_generation: 3,
    status: 'failed', usage: { input_tokens: 17, output_tokens: 3, total_tokens: 20 }, session_usage: first.usage };
  const { adapter } = harness({ status: 200, data: first }, { status: 200, data: second },
    { status: 200, data: { ...second, status: 'cancelled', usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 } } });
  assert.deepEqual(await adapter.inspect(nativeRunId, nativeSessionId), { nativeRunId, nativeSessionId, status: 'completed',
    output: 'ok', model: 'served-A', tokens: { input: 80, output: 7, total: 87 } });
  assert.deepEqual(await adapter.inspect(second.run_id, nativeSessionId), { nativeRunId: second.run_id, nativeSessionId,
    status: 'failed', tokens: { input: 17, output: 3, total: 20 } });
  assert.deepEqual((await adapter.inspect(second.run_id, nativeSessionId)).tokens, { input: 5 });
});

test('keeps legacy session counters, unreported usage, malformed receipts and requested models unknown', async () => {
  const scoped = { object: 'hermes.run', run_id: nativeRunId, session_id: nativeSessionId, status: 'completed',
    output: 'ok', model: 'request', admission_id: 'c'.repeat(32), execution_generation: 1 };
  const usage = { input_tokens: 9, output_tokens: 2, total_tokens: 11 };
  for (const overrides of [{ usage, admission_id: undefined }, { usage, execution_generation: 0 },
    { usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } }, { usage: {} }, { usage: { ...usage, total_tokens: 12 } },
    { usage: { ...usage, input_tokens: -1 } }, { usage: { ...usage, output_tokens: '2' } },
    { session_usage: usage }, { usage, status: 'running' }]) {
    const { adapter } = harness({ status: 200, data: { ...scoped, ...overrides } });
    const inspected = await adapter.inspect(nativeRunId, nativeSessionId);
    assert.equal(inspected.tokens, undefined);
    assert.equal(inspected.model, undefined);
  }
});

test('rejects deleted IDs, conflicting run identities, plaintext remote origins and redirects', async () => {
  const { requests, adapter } = harness(
    { status: 409, data: { error: { code: 'session_deleted', message: 'private diagnostics' } } },
    { status: 200, data: { run_id: nativeRunId, session_id: 'unrelated', status: 'running' } },
    { status: 307, data: { message: 'private diagnostics' } },
  );
  assert.throws(() => new HermesAdapter({ origin: 'http://192.0.2.42:10010', token: 'synthetic' }), { code: 'invalid_origin' });
  assert.throws(() => new HermesAdapter({ origin: 'https://example.test/../', token: 'synthetic' }), { code: 'invalid_origin' });
  await assert.rejects(adapter.attach(nativeSessionId), { code: 'conflict', status: 409, message: 'conflict' });
  await assert.rejects(adapter.inspect(nativeRunId, nativeSessionId), { code: 'identity_mismatch', status: 200 });
  await assert.rejects(adapter.start(input), { code: 'redirect_rejected', status: 307 });
  assert.equal(requests.length, 3);
});

test('bounds streamed JSON bytes and respects cancellation during the response body', async () => {
  const { adapter } = harness({ status: 201, raw: Buffer.alloc(2 * 1024 * 1024 + 1) }, { status: 200, hold: true });
  await assert.rejects(adapter.attach(nativeSessionId), { code: 'response_too_large', status: 201 });
  const cancellation = new AbortController();
  const pending = adapter.inspect(nativeRunId, nativeSessionId, cancellation.signal);
  cancellation.abort('private reason');
  await assert.rejects(pending, { code: 'aborted', message: 'aborted' });
});

function eventFrame(seq: number, event: string, fields: Record<string, unknown> = {}): string {
  return `id: ${seq}\ndata: ${JSON.stringify({ event, run_id: nativeRunId, seq, ...fields })}\n\n`;
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

test('follows native events and resumes from the committed cursor, including zero', async () => {
  const delta = Buffer.from(eventFrame(1, 'message.delta', { delta: '到' }).replaceAll('\n', '\r\n'));
  const split = delta.indexOf(Buffer.from('到')) + 1;
  const { requests, streams, adapter } = harness(
    { status: 200, sse: [': open\n\n', eventFrame(0, 'tool.started', { tool: 'read_file', tool_call_id: 'c0' })] },
    { status: 200, sse: [delta.subarray(0, split), delta.subarray(split), ': keepalive\r\n\r\n',
      eventFrame(2, 'tool.completed', { tool: 'read_file', tool_call_id: 'c0' }),
      eventFrame(3, 'run.completed', { output: '到' }), ': stream closed\n\n'] },
    { status: 200, sse: [': open\n\n: stream closed\n\n'] },
  );
  for await (const first of adapter.followEvents(nativeRunId, null)) {
    assert.deepEqual(first, { event: 'tool.started', run_id: nativeRunId, seq: 0, tool: 'read_file', tool_call_id: 'c0' });
    break;
  }
  assert.equal(streams[0]?.destroyed, true);
  const resumed = await collect(adapter.followEvents(nativeRunId, 0));
  assert.deepEqual(resumed.map(event => [event.seq, event.event]), [[1, 'message.delta'], [2, 'tool.completed'], [3, 'run.completed']]);
  assert.equal(resumed[0]?.delta, '到');
  assert.deepEqual(await collect(adapter.followEvents(nativeRunId, 3)), []);
  assert.deepEqual(requests.map(request => [request.method, request.path]), Array(3).fill(['GET', `/v1/runs/${nativeRunId}/events`]));
  assert.deepEqual(requests.map(({ headers }) => headers), [null, 0, 3].map(after => ({
    accept: 'text/event-stream', authorization: 'Bearer synthetic-test-token',
    ...(after === null ? {} : { 'last-event-id': String(after) }),
  })));
});

test('reports retention gaps, invalid cursors, conflicting run IDs, and incomplete wire frames', async () => {
  const cases = [
    { wire: [`data: ${JSON.stringify({ event: 'replay.truncated', run_id: nativeRunId, oldest_retained_seq: 2 })}\n\n`], code: 'replay_truncated' },
    { wire: [eventFrame(1, 'tool.started')], code: 'event_gap' },
    { wire: [eventFrame(0, 'tool.started'), eventFrame(0, 'tool.completed')], code: 'event_gap' },
    { wire: [eventFrame(0, 'tool.started', { seq: 7 })], code: 'invalid_response' },
    { wire: [eventFrame(0, 'message.delta', { run_id: 'different' })], code: 'identity_mismatch' },
    { wire: [eventFrame(0, 'run.completed')], code: 'network_error' },
    { wire: ['id: 0\ndata: {'], code: 'network_error' },
    { wire: [Buffer.alloc(256 * 1024 + 1, 65)], code: 'response_too_large' },
  ];
  for (const { wire, code } of cases) {
    const { adapter } = harness({ status: 200, sse: wire });
    await assert.rejects(collect(adapter.followEvents(nativeRunId, null)), { code, message: code });
  }
});

test('closes cancelled subscriptions and refuses redirects, depleted run streams, or non-SSE responses', async () => {
  const { requests, streams, adapter } = harness({ status: 200, sse: [], hold: true },
    { status: 307, sse: [] }, { status: 404, sse: [] }, { status: 200, data: { status: 'completed' } });
  const controller = new AbortController();
  const following = collect(adapter.followEvents(nativeRunId, 2, controller.signal));
  await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort('private token');
  await assert.rejects(following, { code: 'aborted', message: 'aborted' });
  assert.equal(streams[0]?.destroyed, true);
  for (const code of ['redirect_rejected', 'not_found', 'invalid_response']) {
    await assert.rejects(collect(adapter.followEvents(nativeRunId, 2)), { code, message: code });
  }
  for (const cursor of [-1, 1.5, NaN]) {
    await assert.rejects(collect(adapter.followEvents(nativeRunId, cursor)), { code: 'invalid_input' });
  }
  await assert.rejects(collect(adapter.followEvents(nativeRunId, null, controller.signal)), { code: 'aborted' });
  assert.equal(requests.length, 4);
});

test('report a Hermes model guard refusal without forwarding the provider error body',async()=>{
  const refusal={run_id:nativeRunId,session_id:nativeSessionId,status:'failed',error:'422 harniqo_model_mismatch private-test-detail'};
  const {adapter}=harness({status:200,data:refusal},{status:200,data:{...refusal,error:'422 other'}});
  assert.deepEqual(await adapter.inspect(nativeRunId,nativeSessionId),
    {nativeRunId,nativeSessionId,status:'failed',diagnostic:'model_mismatch'});
  assert.deepEqual(await adapter.inspect(nativeRunId,nativeSessionId),{nativeRunId,nativeSessionId,status:'failed'});
});

test('resume acknowledges only the exact unknown Hermes admission and never replays its prompt', async () => {
  const binding = { admission_id: 'c'.repeat(32), execution_generation: 3 };
  const run = { object:'hermes.run', run_id:nativeRunId, session_id:nativeSessionId, status:'unknown', ...binding };
  const receipt = { run_id:nativeRunId, ref:{session_id:nativeSessionId}, ...binding, status:'terminal', outcome:'interrupted' };
  const response = (data:object) => ({status:200, data});
  const {adapter, requests} = harness(response(run), response(receipt), response({...run,status:'interrupted'}));
  const signal=AbortSignal.timeout(5000);
  assert.ok(await adapter.acknowledgeInterruption(nativeRunId,nativeSessionId,signal));
  assert.ok(await adapter.acknowledgeInterruption(nativeRunId,nativeSessionId,signal));
  assert.deepEqual(requests.map(r=>r.method),['GET','POST','GET']);
  assert.equal(requests[1]?.path,'/v1/runs/'+nativeRunId+'/resolve-unknown');
  assert.deepEqual(requests[1]?.body,binding);
  for (const patch of [{session_id:'other'}, {run_id:'wrong'}, {status:'running'}, {status:'queued'},
    {execution_generation:0}, {admission_id:null}, {object:'other'}]) {
    const invalid=harness(response({...run,...patch}));
    assert.equal(await invalid.adapter.acknowledgeInterruption(nativeRunId,nativeSessionId,signal),false);
    assert.equal(invalid.requests.length,1);
  }
  for (const patch of [{execution_generation:4}, {admission_id:'d'.repeat(32)}, {ref:{}}, {outcome:'completed'}]) {
    const invalid=harness(response(run),response({...receipt,...patch}));
    assert.equal(await invalid.adapter.acknowledgeInterruption(nativeRunId,nativeSessionId,signal),false);
  }
});
