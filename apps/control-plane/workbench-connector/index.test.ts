import assert from 'node:assert/strict';
import { contractValidator } from '../../../packages/contracts/validation.ts';
import validLog from '../../../packages/contracts/native-log.generated.mjs';
import { execFileSync } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { TLSSocket } from 'node:tls';
import type { AssignmentIdentity } from '../workbench-execution/index.ts';
import { OpenClawAdapter } from '../../../packages/adapters/openclaw/adapter.ts';
import { Transcript, token, model } from '../../runner/hermes-connector/openclaw.fixture.ts';
import { createHermesConnector, loadHermesConnector } from './index.ts';
import { HERMES_CONNECTOR_MAX_BYTES, HERMES_CONNECTOR_PATH, parseConnectorRequest, parseConnectorResponse } from './protocol.ts';

let directory: string;
let ca: Buffer;
let serverCert: Buffer;
let serverKey: Buffer;
let clientCert: Buffer;
let clientKey: Buffer;
const origin = 'https://127.0.0.1:10084';
const controller = new AbortController();
const identity: AssignmentIdentity = {
  organizationId: randomUUID(), projectId: randomUUID(), principalId: randomUUID(), runId: randomUUID(),
  commandId: randomUUID(), attemptId: randomUUID(), workspaceId: randomUUID(), executionTargetId: randomUUID(),
  deploymentRevisionId: randomUUID(), configurationRevisionId: randomUUID(), inputSnapshotId: randomUUID(),
  budgetPolicyId: randomUUID(), runtimeInstanceId: randomUUID(), harnessReleaseId: randomUUID(), platformEpoch: randomUUID(),
  instanceGeneration: 1, leaseGeneration: 2, nativeSessionId: 'harniqo_' + randomUUID(),
};
const nativeRunId = 'run_' + 'a'.repeat(32);
const answer = 'persisted native reply';

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'harniqo-connector-client-'));
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'ignore', timeout: 15_000 });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'ca.key'),
    '-out', join(directory, 'ca.pem'), '-days', '1', '-subj', '/CN=Connector test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  for (const [name, eku] of [['server', 'serverAuth'], ['client', 'clientAuth']]) {
    openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, name + '.key'),
      '-out', join(directory, name + '.csr'), '-subj', '/CN=' + name);
    const extensions = join(directory, name + '.ext');
    await writeFile(extensions, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage='
      + eku + '\nsubjectAltName=IP:127.0.0.1\n');
    openssl('x509', '-req', '-in', join(directory, name + '.csr'), '-CA', join(directory, 'ca.pem'),
      '-CAkey', join(directory, 'ca.key'), '-CAcreateserial', '-out', join(directory, name + '.pem'),
      '-days', '1', '-extfile', extensions);
  }
  const files = await Promise.all([
    'ca.pem', 'server.pem', 'server.key', 'client.pem', 'client.key',
  ].map(file => readFile(join(directory, file))));
  ca = files[0]!;
  serverCert = files[1]!;
  serverKey = files[2]!;
  clientCert = files[3]!;
  clientKey = files[4]!;
});

after(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

type ResponseMode = 'normal' | 'mismatched_identity' | 'redirect' | 'oversize' | 'stall' | 'denied'
  | 'hash_mismatch' | 'invalid_error';

test('the mTLS connector drives exact assignment operations and fails closed on changed identity, redirects and size', async t => {
  let mode: ResponseMode = 'normal';
  const calls: string[] = [];
  const clientFingerprint = new X509Certificate(clientCert).fingerprint256;
  const server = createServer({ ca, cert: serverCert, key: serverKey, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
    const socket = req.socket;
    assert.ok(socket instanceof TLSSocket);
    assert.equal(socket.authorized, true);
    assert.equal(socket.getPeerCertificate().fingerprint256, clientFingerprint);
    assert.equal(req.url, HERMES_CONNECTOR_PATH);
    assert.equal(req.method, 'POST');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = parseConnectorRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    calls.push(message.operation);
    if (mode === 'redirect') { res.writeHead(302, { location: origin + '/unexpected' }).end(); return; }
    if (mode === 'denied') { res.writeHead(403).end(); return; }
    if (mode === 'hash_mismatch' || mode === 'invalid_error') {
      res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({
        error: 'identity_mismatch', ...(mode === 'invalid_error' ? { detail: 'unexpected' } : {}),
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'oversize') { res.end(' '.repeat(HERMES_CONNECTOR_MAX_BYTES + 1)); return; }
    if (mode === 'stall') { res.write('{'); return; }
    const result = {
      prepare_inputs: { files: [] }, write_input: { offset: 0 }, seal_inputs: { sealed: true },
      list_artifacts: { files: [] }, read_artifact: { data: '' },
      ack_artifacts: { acknowledged: true, reclaimed: false },
      open: { allowed: true }, assert_live: { live: true }, has_native_session: { exists: true },
      attach: { nativeSessionId: identity.nativeSessionId }, start: { nativeRunId, replayed: false },
      lookup_start: { nativeRunId }, respond_approval: { resolved: true }, answer_question: { resolved: true },
      read_native_events: { nativeRunId, page: { events: [], state: 'closed' } },
      inspect: { nativeRunId, nativeSessionId: identity.nativeSessionId, status: 'completed', output: answer },
      read_reply: { reply: answer }, confirm_terminal: { proof: { nativeRunId, writerExited: true, servedModel: 'fixture-model' } },
      request_stop: { proof: { nativeRunId, writerExited: true } },
    }[message.operation];
    res.end(JSON.stringify({ version: 1, assignment: { ...message.assignment,
      ...(mode === 'mismatched_identity' ? { leaseGeneration: 999 } : {}) }, result }));
  });
  t.after(async () => { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(10084, '127.0.0.1', resolve); });
  const connector = createHermesConnector({ origin, ca, cert: clientCert, key: clientKey });
  assert.deepEqual(await connector.lookupStart(identity, 'a'.repeat(64), controller.signal), { nativeRunId });
  assert.deepEqual(calls, ['lookup_start']);
  const execution = await connector(identity, controller.signal);
  assert.ok(execution);
  assert.deepEqual(execution.identity, identity);
  assert.equal(Object.isFrozen(execution.identity), true);
  assert.equal(await execution.assertLive(controller.signal), true);
  assert.equal(await execution.hasNativeSession(controller.signal), true);
  assert.deepEqual(await execution.hermes.attach(identity.nativeSessionId), { nativeSessionId: identity.nativeSessionId });
  assert.deepEqual(await execution.hermes.start({ nativeSessionId: identity.nativeSessionId, text: 'instruction', idempotencyKey: identity.attemptId }),
    { nativeRunId, replayed: false });
  const run = await execution.hermes.inspect(nativeRunId, identity.nativeSessionId);
  assert.equal(run.status, 'completed');
  if (run.status !== 'completed') assert.fail('completion expected');
  assert.equal(await execution.hermes.readReply(run), answer);
  assert.deepEqual(await execution.confirmTerminal(nativeRunId, controller.signal), { nativeRunId, writerExited: true, servedModel: 'fixture-model' });
  assert.deepEqual(await execution.requestStop(nativeRunId, controller.signal), { nativeRunId, writerExited: true });
  assert.deepEqual(calls, ['lookup_start', 'open', 'assert_live', 'has_native_session', 'attach', 'start', 'inspect', 'read_reply', 'confirm_terminal', 'request_stop']);
  const beforeBadRequest = calls.length;
  await assert.rejects(execution.hermes.start({ nativeSessionId: identity.nativeSessionId, text: 'instruction', idempotencyKey: randomUUID() }),
    { code: 'invalid_request' });
  assert.equal(calls.length, beforeBadRequest);
  await assert.rejects(connector.lookupStart(identity, 'A'.repeat(64), controller.signal), { code: 'invalid_request' });
  assert.equal(calls.length, beforeBadRequest);
  mode = 'mismatched_identity';
  await assert.rejects(execution.assertLive(controller.signal), { code: 'identity_mismatch' });
  await assert.rejects(connector.lookupStart(identity, 'a'.repeat(64), controller.signal), { code: 'identity_mismatch' });
  mode = 'hash_mismatch';
  await assert.rejects(connector.lookupStart(identity, 'a'.repeat(64), controller.signal), { code: 'identity_mismatch' });
  mode = 'invalid_error';
  await assert.rejects(connector.lookupStart(identity, 'a'.repeat(64), controller.signal), { code: 'invalid_response' });
  mode = 'redirect';
  await assert.rejects(execution.assertLive(controller.signal), { code: 'invalid_response' });
  mode = 'oversize';
  await assert.rejects(execution.assertLive(controller.signal), { code: 'invalid_response' });
  mode = 'denied';
  await assert.rejects(execution.assertLive(controller.signal), { code: 'access_denied' });
  mode = 'stall';
  const short = createHermesConnector({ origin, ca, cert: clientCert, key: clientKey, timeoutMs: 50 });
  await assert.rejects(short(identity, controller.signal), { code: 'timeout' });
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(connector(identity, cancelled.signal), { code: 'aborted' });
});

test('cold OpenClaw session creation can outlast a normal RPC, but obeys caller and explicit timeouts',async t=>{
  let attachments=0;
  const session='agent:main:harniqo-'+randomUUID();
  const assignment={...identity,nativeSessionId:session};
  const gateway=new Transcript();
  gateway.key=session;
  gateway.createDelayMs=8300;
  const stateDirectory=await realpath(await mkdtemp(join(directory,'cold-')));
  const adapter=new OpenClawAdapter({binding:assignment,stateDirectory,origin:'http://127.0.0.1:10016',
    socket:gateway.create,token,model,timeoutMs:90000});
  t.after(()=>adapter.close());
  const server=createServer({ca,cert:serverCert,key:serverKey,requestCert:true,rejectUnauthorized:true},async(req,res)=>{
    assert.equal(req.url,'/connector/v1/openclaw');
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(chunk as Buffer);
    const message=parseConnectorRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    assert.ok(message.operation==='open'||message.operation==='attach');
    const reply=()=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
      version:1,assignment:message.assignment,result:message.operation==='open'?{allowed:true}:{nativeSessionId:session},
    }));
    if(message.operation==='open') return reply();
    if(++attachments===1) {
      try {
        assert.deepEqual(await adapter.attach(session),{nativeSessionId:session});
        reply();
      } catch { res.writeHead(502).end(); }
    } // Later requests deliberately stall until the caller cancels them.
  });
  t.after(async()=>{await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});});
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(10084,'127.0.0.1',resolve);});
  const config={origin,ca,cert:clientCert,key:clientKey,harness:'openclaw' as const};
  const run=await createHermesConnector(config)(assignment,AbortSignal.timeout(25_000));
  assert.ok(run);
  assert.deepEqual(await run.hermes.attach(session),{nativeSessionId:session});
  assert.equal(attachments,1);
  assert.equal(gateway.calls.filter(method=>method==='sessions.create').length,1);
  await assert.rejects(run.hermes.attach(session,undefined,AbortSignal.timeout(100)),{code:'aborted'});
  const shorter=await createHermesConnector({...config,timeoutMs:250})(assignment,controller.signal);
  assert.ok(shorter);
  await assert.rejects(shorter.hermes.attach(session),{code:'timeout'});
});

test('TLS identity, client authentication and secret files are enforced before a connector grant', async t => {
  let applicationCalls = 0;
  const server = createServer({ ca, cert: serverCert, key: serverKey, requestCert: true, rejectUnauthorized: true }, (_req, res) => {
    applicationCalls++;
    res.writeHead(500).end();
  });
  t.after(async () => { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(10084, '127.0.0.1', resolve); });
  assert.throws(() => createHermesConnector({ origin: 'http://127.0.0.1:10084', ca, cert: clientCert, key: clientKey }),
    { code: 'invalid_configuration' });
  const wrongHost = createHermesConnector({ origin: 'https://localhost:10084', ca, cert: clientCert, key: clientKey });
  await assert.rejects(wrongHost(identity, controller.signal), { code: 'tls_rejected' });
  await assert.rejects(wrongHost.lookupStart(identity, 'a'.repeat(64), controller.signal), { code: 'tls_rejected' });
  const anonymous = new Promise((resolve, reject) => {
    const outgoing = request(origin, { ca, rejectUnauthorized: true, method: 'POST', agent: false }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    outgoing.once('error', reject);
    outgoing.end('{}');
  });
  await assert.rejects(anonymous);
  assert.equal(applicationCalls, 0);
  const unsafeKeyPath = join(directory, 'unsafe.key');
  await writeFile(unsafeKeyPath, clientKey, { mode: 0o600 });
  await chmod(unsafeKeyPath,0o644); // Exercise the unsafe mode even with umask 077.
  assert.equal((await stat(unsafeKeyPath)).mode & 0o777,0o644);
  await assert.rejects(loadHermesConnector({ origin, caFile: join(directory, 'ca.pem'), certFile: join(directory, 'client.pem'), keyFile: unsafeKeyPath }),
    { code: 'invalid_configuration' });
});

test('mTLS readiness requires publication ACK protocol before accepting file execution', async t => {
  const binding = Object.fromEntries(Object.entries(identity).filter(([key]) =>
    !['runId', 'commandId', 'attemptId', 'leaseGeneration', 'nativeSessionId', 'inputSnapshotId'].includes(key)));
  let capability: Record<string, unknown> = {};
  const server = createServer({ ca, cert: serverCert, key: serverKey, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.method === 'GET') {
      assert.equal(req.url, '/connector/v1/ready');
      assert.equal(req.headers['x-harniqo-event-protocol'], '3');
      assert.equal(req.headers['x-harniqo-configuration-proof'], '1');
      res.end(JSON.stringify({ version: 1, binding, ready: true, ...capability }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = parseConnectorRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    assert.equal(message.operation, 'open');
    res.end(JSON.stringify({ version: 1, assignment: message.assignment, result: { allowed: true } }));
  });
  t.after(async () => { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(10084, '127.0.0.1', resolve); });
  const connector = createHermesConnector({ origin, ca, cert: clientCert, key: clientKey });
  for (const legacyText of [{}, { acceptsInputs: false }]) {
    capability = legacyText;
    assert.deepEqual(await connector.ready(controller.signal), { binding, ready: true, acceptsInputs: false });
    assert.equal((await connector(identity, controller.signal))?.files, undefined);
    assert.equal((await connector(identity, controller.signal))?.readNativeEvents, undefined);
  }
  capability = { configurationSha256:'malformed' };
  await assert.rejects(connector.ready(controller.signal), {code:'invalid_response'});
  capability = { acceptsInputs: true, fileProtocolVersion: 2 };
  // A running Attempt can be polled while the background heartbeat is still negotiating.
  const [status, active] = await Promise.all([connector.ready(controller.signal), connector(identity, controller.signal)]);
  assert.deepEqual(status, { binding, ready: true, acceptsInputs: true });
  assert.ok(active?.files?.acknowledgeArtifacts);
  for (const fileSupport of [false, true]) {
    capability = { eventProtocolVersion: 3, acceptsInputs: fileSupport, ...(fileSupport ? { fileProtocolVersion: 2 } : {}) };
    assert.deepEqual(await connector.ready(controller.signal), { binding, ready: true, acceptsInputs: fileSupport, supportsNativeEvents: true });
    const handle = await connector(identity, controller.signal);
    assert.ok(handle?.readNativeEvents);
    assert.equal(!!handle.files, fileSupport);
  }
  for (const unsupported of [{ acceptsInputs: true }, { acceptsInputs: true, fileProtocolVersion: 1 }, { eventProtocolVersion: 1 }]) {
    capability = unsupported;
    await Promise.all([
      assert.rejects(connector.ready(controller.signal), { code: 'invalid_response' }),
      assert.rejects(connector(identity, controller.signal), { code: 'unavailable' }),
    ]);
    await assert.rejects(connector(identity, controller.signal), { code: 'unavailable' },
      'an unverified file capability must not finalize a Run as text-only');
  }
});

test('native event pages bind their run and exact cursor and reject private fields or invalid payloads', () => {
  const message = { version: 1, assignment: identity, operation: 'read_native_events' as const, payload: { nativeRunId, after: 1 } };
  const page = { events: [{ seq: 2, text: '好' }, { seq: 3 }], state: 'idle' };
  const envelope = { version: 1, assignment: identity, result: { nativeRunId, page } };
  assert.deepEqual(parseConnectorRequest(message), message);
  assert.deepEqual(parseConnectorResponse(message, envelope), envelope.result);
  for (const payload of [{ nativeRunId }, { nativeRunId, after: -1 }, { nativeRunId, after: 1, raw: true }, { nativeRunId: nativeRunId + '\n', after: null }]) {
    assert.throws(() => parseConnectorRequest({ ...message, payload }), { code: 'invalid_request' });
  }
  assert.throws(() => parseConnectorResponse(message, { ...envelope, result: { nativeRunId: 'run_' + 'b'.repeat(32), page } }),
    { code: 'identity_mismatch' });
  for (const invalid of [{ ...page, raw: 'private' }, { state: 'more', events: [] }, { ...page, state: 'done' },
    { ...page, events: [{ seq: 1 }] }, { ...page, events: [{ seq: 2 }, { seq: 4 }] },
    { ...page, events: [{ seq: 2, text: 'hi', preview: 'private' }] }, { ...page, events: [{ seq: 2, text: '\u0000' }] },
    ...[{run_id:'run_'+'b'.repeat(32)},{seq:7},{preview:'private'},{event:'tool.started'}].map(patch =>
      ({ ...page, events:[{seq:2,text:'hi',record:{run_id:nativeRunId,seq:2,event:'message.delta',...patch}}] })),
    { ...page, events: [{ seq: 2, start: { id: 'x', name: 'read', preview: 'private' } }] },
    { ...page, events: [{ seq: 2, child: { id: 'x', status: 'started', goal: 'private' } }] },
    { ...page, events: [{ seq: 2, child: { id: 'x', status: 'private' } }] },
    { ...page, events: [{ seq: 2, tool: { id: 'x', outcome: 'failed', elapsedMs: 1, args: {} } }] },
    { ...page, events: Array.from({ length: 33 }, (_, index) => ({ seq: index + 2 })) },
    { ...page, events: Array.from({ length: 3 }, (_, index) => ({ seq: index + 2, text: '\n'.repeat(65536) })) }]) {
    assert.throws(() => parseConnectorResponse(message, { ...envelope, result: { nativeRunId, page: invalid } }), { code: 'invalid_response' });
  }
});

test('start receipt lookup validates the exact digest request and native identity response', () => {
  const message = { version: 1, assignment: identity, operation: 'lookup_start' as const,
    payload: { requestSha256: 'a'.repeat(64) } };
  assert.deepEqual(parseConnectorRequest(message), message);
  for (const payload of [{}, { requestSha256: null }, { requestSha256: 'A'.repeat(64) },
    { requestSha256: 'a'.repeat(63) }, { requestSha256: 'a'.repeat(65) },
    { requestSha256: 'a'.repeat(64) + '\n' },
    { requestSha256: 'a'.repeat(64), text: 'extra' }]) {
    assert.throws(() => parseConnectorRequest({ ...message, payload }), { code: 'invalid_request' });
  }
  for (const result of [{ nativeRunId }, { nativeRunId: null }]) {
    assert.deepEqual(parseConnectorResponse(message, { version: 1, assignment: identity, result }), result);
  }
  for (const result of [{}, { nativeRunId: '' }, { nativeRunId: 'other' }, { nativeRunId: 1 }, { nativeRunId: nativeRunId + '\n' },
    { nativeRunId: null, replayed: true }]) {
    assert.throws(() => parseConnectorResponse(message, { version: 1, assignment: identity, result }),
      { code: 'invalid_response' });
  }
});

test('metered inspect accepts terminal scoped counts and excludes raw model usage data', () => {
  const request = { version: 1, operation: 'inspect' as const, assignment: identity, payload: { nativeRunId, nativeSessionId: identity.nativeSessionId } };
  const run = { nativeRunId, nativeSessionId: identity.nativeSessionId, status: 'failed', model: 'measured-v1' };
  for (const tokens of [{ input: 1 }, { input: 5, output: 7, total: 12 }]) {
    const result = { ...run, tokens };
    assert.deepEqual(parseConnectorResponse(request, { version: 1, assignment: identity, result }), result);
  }
  for (const result of [{ ...run, tokens: { total: 0 } }, { ...run, tokens: { input: 1, output: 2, total: 4 } },
    { ...run, tokens: { input: 3, total: 2 } }, { ...run, tokens: { output: 0.2 } }, { ...run, tokens: {} },
    { ...run, status: 'running', tokens: { input: 1 } }, { ...run, runtime: { private: 'unpublished' } }]) {
    assert.throws(() => parseConnectorResponse(request, { version: 1, assignment: identity, result }), { code: 'invalid_response' });
  }
});

test('a negative continuation lookup requires proof of unstarted grant retirement', () => {
  const request = parseConnectorRequest({ version:1, assignment:identity, operation:'has_native_session', payload:{} });
  const envelope = { version:1, assignment:identity };
  for (const result of [{exists:false}, {exists:false,retired:false}, {exists:true,retired:true}]) {
    assert.throws(()=>parseConnectorResponse(request,{...envelope,result}),{code:'invalid_response'});
  }
  const result = {exists:false,retired:true};
  assert.deepEqual(parseConnectorResponse(request,{...envelope,result}),result);
});

test('guest native log validator matches canonical draft 2020-12 records and strict boundaries',()=>{
  const canonical=contractValidator('HermesLogRecord');
  const base={run_id:'run_'+'a'.repeat(32),seq:32767};
  for (const variant of [
    {event:'message.delta'},
    {event:'tool.started',tool:'read',tool_call_id:'🙂'.repeat(256)},
    {event:'tool.completed',tool_call_id:'call',error:false,duration:604800},
    {event:'subagent.start',subagent_id:'a'},
    {event:'subagent.complete',subagent_id:'a',status:'failed'},
  ]) {
    const good={...base,...variant};
    assert.ok(validLog(good) && canonical(good));
    for (const bad of [{seq:32768},{seq:-1},{seq:0.1},{run_id:'invalid'},{unknown:true},
      {event:'other'},{tool_call_id:'🙂'.repeat(257)},{tool_call_id:'a\u0001'},{duration:Infinity}]) {
      const value={...good,...bad};
      assert.equal(canonical(value),false);
      assert.equal(validLog(value),false);
    }
  }
});

test('preserve only guarded model failures for Hermes and OpenClaw session bindings',()=>{
  for (const prefix of ['harniqo_','agent:main:harniqo-']) {
    const nativeSessionId=prefix+randomUUID();
    const assignment={...identity,nativeSessionId};
    const parse=(diagnostic:string,status='failed')=>parseConnectorResponse(
      {assignment,operation:'inspect',payload:{nativeRunId}},
      {version:1,assignment,result:{nativeRunId,nativeSessionId,status,diagnostic}});
    assert.equal(parse('model_mismatch').status,'failed');
    assert.throws(()=>parse('model_mismatch','cancelled'));
    assert.throws(()=>parse('file_boundary'));
  }
});
