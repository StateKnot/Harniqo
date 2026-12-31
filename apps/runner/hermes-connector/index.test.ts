import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHermesConnector } from '../../control-plane/workbench-connector/index.ts';
import type { AssignmentIdentity } from '../../control-plane/workbench-execution/index.ts';
import { initializeConnectorState, openHermesConnector } from './index.ts';
import type { ConnectorBinding, ConnectorAuthority, HermesConnectorOptions } from './index.ts';
import { OpenClawAdapter } from '../../../packages/adapters/openclaw/adapter.ts';
import { Transcript, token, model, session as gatewaySession } from './openclaw.fixture.ts';
import { ConnectorJournal } from './journal.ts';
import { hermesFileContext } from './files.ts';
import { HermesAdapter, HermesAdapterError } from '../../../packages/adapters/hermes/adapter.ts';
import { outputGuard, protectPage } from './output-credentials.ts';
import { readNativeEventPage } from './events.ts';

test('native events withhold split credential rows across replay cursors',()=>{
  const secrets=['secret-value'];
  const safe={seq:0,text:'ordinary text'};
  const part={seq:1,text:'echo: secr'};
  const tool={seq:2,start:{name:'lookup',id:'call'}};
  for (const state of ['more','idle','unavailable','truncated'] as const) {
    assert.deepEqual(protectPage({events:[safe,part,tool],state},secrets),{state,events:[safe]});
  }
  assert.deepEqual(protectPage({events:[part,tool,{seq:3,text:'et-value'}],state:'closed'},secrets),
    {state:'unavailable',events:[]});
  assert.deepEqual(protectPage({events:[{seq:0,start:{name:'lookup',id:secrets[0]!}}],state:'closed'},secrets),
    {state:'unavailable',events:[]});
  const clean={events:[part,tool,{seq:3,text:'et ingredient'}],state:'closed' as const};
  assert.deepEqual(protectPage(clean,secrets),clean);
  assert.deepEqual(protectPage({events:[part],state:'more'},secrets),{state:'unavailable',events:[]});
});

test('native page reading bounds rows, escaped bytes and observation time, and preserves gaps after a prefix', async () => {
  const id = 'run_' + 'a'.repeat(32);
  const signal = AbortSignal.timeout(5000);
  const many: Pick<HermesAdapter, 'followEvents'> = {
    async *followEvents(run_id, after) {
      for (let seq = (after ?? -1) + 1; seq < 35; seq++) yield { run_id, seq, event: 'tool.started', preview: 'private' };
    },
  };
  const first = await readNativeEventPage(many, id, null, signal);
  assert.deepEqual(first, { state: 'more', events: Array.from({ length: 32 }, (_, seq) => ({ seq })) });
  assert.deepEqual(await readNativeEventPage(many, id, 31, signal), { state: 'closed', events: [{ seq: 32 }, { seq: 33 }, { seq: 34 }] });
  const boundary: Pick<HermesAdapter, 'followEvents'> = {
    async *followEvents(run_id) { yield {run_id,seq:32768,event:'message.delta',delta:'past limit'}; },
  };
  assert.deepEqual(await readNativeEventPage(boundary,id,32767,signal),{state:'closed',events:[{seq:32768}]});
  const large: Pick<HermesAdapter, 'followEvents'> = {
    async *followEvents(run_id) {
      for (let seq = 0; seq < 2; seq++) yield { run_id, seq, event: 'message.delta', delta: '\n'.repeat(65536) };
    },
  };
  const bounded = await readNativeEventPage(large, id, null, signal);
  assert.equal(bounded.state, 'more');
  assert.equal(bounded.events.length, 1);
  assert.deepEqual(bounded.events[0], { seq: 0, text: '\n'.repeat(65536), record:{run_id:id,seq:0,event:'message.delta'} });
  for (const [error, state] of [['replay_truncated', 'truncated'], ['network_error', 'unavailable'], ['not_found', 'unavailable']] as const) {
    const source: Pick<HermesAdapter, 'followEvents'> = { async *followEvents(run_id) {
      yield { run_id, seq: 0, event: 'reasoning.available', text: 'private' };
      throw new HermesAdapterError(error);
    } };
    assert.deepEqual(await readNativeEventPage(source, id, null, signal), { events: [{ seq: 0 }], state });
  }
  const timed = async (opens: boolean) => readNativeEventPage({
    async *followEvents(_runId, _cursor, effective, onOpen) {
      if (opens) onOpen?.();
      assert.ok(effective);
      await delay(5000, undefined, { signal: effective });
    },
  }, id, null, signal);
  assert.deepEqual(await Promise.all([timed(true), timed(false)]),
    [{ state: 'idle', events: [] }, { state: 'unavailable', events: [] }]);
});

test('mTLS server binds one workspace and preserves an uncertain native start across restart', { timeout: 20_000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'harniqo-connector-server-')));
  await chmod(directory, 0o700);
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'ignore', timeout: 5000 });
  const material = (name: string) => join(directory, name);
  const identity: AssignmentIdentity = {
    organizationId: randomUUID(), projectId: randomUUID(), principalId: randomUUID(),
    runId: randomUUID(), commandId: randomUUID(), attemptId: randomUUID(), workspaceId: randomUUID(),
    executionTargetId: randomUUID(), deploymentRevisionId: randomUUID(), configurationRevisionId: randomUUID(),
    inputSnapshotId: randomUUID(), budgetPolicyId: randomUUID(), runtimeInstanceId: randomUUID(),
    harnessReleaseId: randomUUID(), platformEpoch: randomUUID(), instanceGeneration: 1,
    leaseGeneration: 1, nativeSessionId: 'harniqo_' + randomUUID(),
  };
  const guarded=outputGuard('native-marker',Buffer.alloc(32,42),false);
  const scoped={...identity,configurationSha256:'1'.repeat(64)};
  const permit=guarded.secrets(scoped).at(-1)!;
  assert.notEqual(permit,guarded.secrets({...scoped,leaseGeneration:2}).at(-1));
  assert.equal(protectPage({events:[{seq:0,text:permit}],state:'closed'},guarded.secrets(scoped)).state,'unavailable');
  assert.ok(outputGuard('native-marker','provider-marker',true).sensitive(Buffer.from('opencode:native-marker').toString('base64')));
  const { runId: _run, commandId: _command, attemptId: _attempt, leaseGeneration: _lease,
    nativeSessionId: _session, ...binding } = identity;
  let available = true;
  let starts = 0;
  let authorizations = 0;
  let running: ReturnType<typeof openHermesConnector> | undefined;
  try {
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', material('ca.key'), '-out', material('ca.pem'), '-subj', '/CN=Connector test CA',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
    for (const [name, usage] of [['server', 'serverAuth'], ['client', 'clientAuth']]) {
      openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', material(name + '.key'),
        '-out', material(name + '.csr'), '-subj', '/CN=' + name);
      await writeFile(material(name + '.ext'), 'basicConstraints=critical,CA:FALSE\n'
        + 'keyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=' + usage + '\nsubjectAltName=IP:127.0.0.1\n');
      openssl('x509', '-req', '-in', material(name + '.csr'), '-CA', material('ca.pem'), '-CAkey', material('ca.key'),
        '-CAcreateserial', '-out', material(name + '.pem'), '-days', '1', '-extfile', material(name + '.ext'));
    }
    const [ca, cert, key, clientCert, clientKey] = await Promise.all(
      ['ca.pem', 'server.pem', 'server.key', 'client.pem', 'client.key'].map(name => readFile(material(name))),
    );
    const state = material('state');
    await mkdir(state, { mode: 0o700 });
    initializeConnectorState(state);
    const authority: ConnectorAuthority = {
      async ready() { return available; },
      async configurationDigest() { return 'a'.repeat(64); },
      async authorize() { authorizations++; return available ? { expiresAt: Date.now() + 30_000 } : null; },
      async authorizeStop() { return null; },
      async requestStop() { return null; },
      async hasNativeSession() { return true; },
      async confirmTerminal() { return null; },
    };
    const profile: HermesConnectorOptions = {
      tls: { ca: ca!, cert: cert!, key: key! },
      controllerFingerprint256: new X509Certificate(clientCert!).fingerprint256,
      binding: binding as ConnectorBinding, stateDirectory: state, authority,
      hermes: {
        async attach(nativeSessionId) { return { nativeSessionId }; },
        async start() { starts++; throw new Error('native response was lost'); },
        async inspect() { assert.fail('native ID was never confirmed'); },
        async readReply() { assert.fail('native ID was never confirmed'); },
      },
    };
    const open = createHermesConnector({ origin: 'https://127.0.0.1:10085', ca: ca!, cert: clientCert!, key: clientKey! });
    for (const capability of ['authorizeStop', 'requestStop']) {
      assert.throws(() => openHermesConnector({ ...profile,
        authority: { ...authority, [capability]: undefined } as unknown as ConnectorAuthority,
      }), { code: 'invalid_configuration' }, 'missing stop capability must fail before opening the journal or listener');
    }
    const listen = async () => {
      running = openHermesConnector(profile);
      await new Promise<void>(resolve => running!.server.listen(10085, '127.0.0.1', resolve));
    };
    await listen();
    const signal = AbortSignal.timeout(10_000);
    const {components,...ready} = await open.ready(signal);
    const digest = async (url: URL) => createHash('sha256').update(await readFile(url)).digest('hex');
    assert.deepEqual(components,{
      agent:{component:'execution_agent',software_version:'0.1.0',supported_contract_versions:['0.1.0'],
        build_id:await digest(new URL('index.ts',import.meta.url))},
      adapter:{component:'adapter',software_version:'0.1.0',supported_contract_versions:['0.1.0'],
        build_id:await digest(new URL('../../../packages/adapters/hermes/adapter.ts',import.meta.url))},
    });
    assert.deepEqual(ready, { binding, ready: true, acceptsInputs: false, configurationSha256:'a'.repeat(64) });
    assert.equal(await open({ ...identity, workspaceId: randomUUID() }, signal), null);
    const session = await open(identity, signal);
    assert.ok(session);
    assert.equal(await session.assertLive(signal), true);
    assert.deepEqual(await session.hermes.attach(identity.nativeSessionId, undefined, signal), { nativeSessionId: identity.nativeSessionId });
    const payload = { nativeSessionId: identity.nativeSessionId, text: 'first command', idempotencyKey: identity.attemptId };
    const requestSha256 = createHash('sha256').update(JSON.stringify([
      payload.nativeSessionId, payload.text, payload.idempotencyKey,
    ])).digest('hex');
    assert.deepEqual(await open.lookupStart(identity, requestSha256, signal), { nativeRunId: null });
    await assert.rejects(session.hermes.start(payload, signal));
    assert.equal(starts, 1);
    await running!.close();
    await listen();
    const beforeLookup = authorizations;
    assert.deepEqual(await open.lookupStart(identity, requestSha256, signal), { nativeRunId: null });
    await assert.rejects(open.lookupStart(identity, '0'.repeat(64), signal), { code: 'identity_mismatch' });
    assert.equal(authorizations, beforeLookup);
    const recovered = await open(identity, signal);
    assert.ok(recovered);
    await assert.rejects(recovered.hermes.start(payload, signal));
    assert.equal(starts, 1);
    const other = { ...identity, runId: randomUUID(), commandId: randomUUID(), attemptId: randomUUID(), leaseGeneration: 2 };
    assert.equal(await open(other, signal), null);
    available = false;
    assert.deepEqual(await open.ready(signal), { binding, ready: false, acceptsInputs: false, components });
    assert.equal(await recovered.assertLive(signal), false);
    await assert.rejects(recovered.hasNativeSession(signal), { code: 'access_denied' });
    const beforeUnknownLookup = authorizations;
    assert.deepEqual(await open.lookupStart(other, requestSha256, signal), { nativeRunId: null });
    assert.equal(authorizations, beforeUnknownLookup);

    // Stop control remains scoped to an existing assignment when native health
    // disappears. A lost stop receipt must recover without another native start.
    await running!.close();
    const ledger = new ConnectorJournal(state);
    assert.equal(ledger.read(other), undefined, 'unknown lookup must not admit an assignment');
    ledger.close();
    await t.test('Hermes continuation checks earlier turns after restart and cannot recreate a session',async()=>{
      const dir=material('hermes-resume'),workspaceDirectory=material('hermes-inputs');
      await mkdir(workspaceDirectory,{mode:0o700});
      await mkdir(dir,{mode:0o700});
      initializeConnectorState(dir);
      const db=new ConnectorJournal(dir);
      const {nativeSessionId}=identity;
      const history=[];
      for (const [assignment,output] of [[identity,'第一轮'],[other,'第二轮']] as const) {
        const nativeRunId='run_'+assignment.attemptId.replaceAll('-','');
        const startHash=createHash('sha256').update(JSON.stringify([nativeSessionId,'重复',assignment.attemptId])).digest('hex');
        assert.ok(db.admit(assignment));
        db.update({assignment,phase:'terminal',nativeRunId,startHash,reply:output,
          observedRun:{nativeSessionId,nativeRunId,status:'completed',output}});
        history.push({role:'user',content:'重复'+hermesFileContext(assignment)},{role:'assistant',content:output});
      }
      db.close();
      const messages=history.slice();
      let posts=0, retired=0;
      const api=createHttpServer((req,res)=>{
        if(req.method!=='GET') posts++;
        res.writeHead(200,{'content-type':'application/json'});
        res.end(JSON.stringify({session_id:nativeSessionId,data:messages.map((m,i)=>({...m,id:i+1})),pagination:{limit:32,order:'oldest',offset:0,returned:messages.length}}));
      });
      await new Promise<void>(resolve=>api.listen(10087,'127.0.0.1',resolve));
      const config={...profile,stateDirectory:dir,workspaceDirectory,hermes:new HermesAdapter({origin:'http://127.0.0.1:10087',token:'fixture'}),
        authority:{...authority,async authorize(){return {expiresAt:Date.now()+5000};},async retireUnstarted(){retired++;return true;}}};
      const third={...other,attemptId:randomUUID(),runId:randomUUID(),commandId:randomUUID(),leaseGeneration:3};
      let server=openHermesConnector(config);
      try {
        await new Promise<void>(resolve=>server.server.listen(10085,'127.0.0.1',resolve));
        const execution=await open(third,signal);
        assert.ok(execution);
        assert.equal(await execution.hasNativeSession(signal),true);
        await server.close();
        server=openHermesConnector(config);
        await new Promise<void>(resolve=>server.server.listen(10085,'127.0.0.1',resolve));
        messages.splice(1,1);
        assert.equal(await execution.hasNativeSession(signal),false,'earlier Hermes reply missing');
        assert.equal(await execution.hasNativeSession(signal),false);
        assert.equal(retired,1);
        await assert.rejects(execution.hermes.attach(nativeSessionId,undefined,signal));
        assert.equal(posts,0);
        messages.splice(0,messages.length,...history);
        const fourth=await open({...third,attemptId:randomUUID(),runId:randomUUID(),commandId:randomUUID(),leaseGeneration:4},signal);
        assert.ok(fourth);
        assert.ok(await fourth.hasNativeSession(signal));
        await fourth.hermes.attach(nativeSessionId,undefined,signal);
        assert.equal(posts,0);
      } finally {
        await server.close();
        await new Promise<void>(resolve=>api.close(()=>resolve()));
      }
    });
    for (const protectedOutputs of [false,true]) await t.test('OpenClaw isolates mTLS, attachment and output approval='+protectedOutputs,async()=>{
      const dir=material('openclaw-state-'+protectedOutputs), workspace=material('openclaw-workspace-'+protectedOutputs);
      await mkdir(dir,{mode:0o700});
      await mkdir(workspace,{mode:0o700});
      initializeConnectorState(dir);
      const source=new Transcript();
      const policy=protectedOutputs?{outputApproval:true as const}:{};
      if (protectedOutputs) { source.approveOutputs=true; source.scopes.push('operator.approvals'); }
      const adapter=new OpenClawAdapter({...policy,binding,stateDirectory:dir,origin:'http://127.0.0.1:10016',token,model,
        timeoutMs:90000,socket:source.create});
      const grant=async()=>({expiresAt:Date.now()+30000});
      const server=openHermesConnector({...profile,stateDirectory:dir,workspaceDirectory:workspace,harness:'openclaw',hermes:adapter,
        authority:{...authority,ready:async()=>true,authorize:grant,authorizeStop:grant,authorizeInteraction:grant}});
      try {
        await new Promise<void>(resolve=>server.server.listen(10085,'127.0.0.1',resolve));
        const target={origin:'https://127.0.0.1:10085',ca:ca!,cert:clientCert!,key:clientKey!,harness:'openclaw' as const};
        const oc=createHermesConnector({...target,...policy});
        await assert.rejects(createHermesConnector({...target,...(!protectedOutputs?{outputApproval:true}:{})}).ready(signal));
        await assert.rejects(open.ready(signal));
        assert.equal((await oc.ready(signal)).acceptsInputs,true);
        const assignment={...identity,nativeSessionId:gatewaySession};
        assert.equal(await oc({...assignment,principalId:randomUUID()},signal),null);
        const execution=await oc(assignment,signal);
        assert.ok(execution?.files && execution.readNativeEvents);
        const uploadId=randomUUID();
        await execution.files.prepare({snapshotId:identity.inputSnapshotId,files:[{uploadId,filename:'test.txt',byteSize:1,
          mediaType:'text/plain',sha256:createHash('sha256').update('x').digest('hex')}]},signal);
        await execution.files.write(uploadId,0,'eA==',signal);
        await execution.files.seal(signal);
        await execution.hermes.attach(gatewaySession,undefined,signal);
        const command={nativeSessionId:gatewaySession,text:'整理附件',idempotencyKey:identity.attemptId};
        const {nativeRunId}=await execution.hermes.start(command,signal);
        const attempt=join(workspace,'harniqo-run-'+identity.attemptId);
        assert.equal(await readFile(join(attempt,'inputs',uploadId),'utf8'),'x');
        assert.match(JSON.stringify(source.messages),/manifest\.json/u);
        assert.match(JSON.stringify(source.messages),/Do not write files for a reply-only task\./u);
        if (protectedOutputs) {
          assert.match(JSON.stringify(source.messages),/harniqo_write_output/u);
          source.requireOutput('结果.txt','receipt');
          const pending=await execution.hermes.inspect(nativeRunId,gatewaySession,signal);
          assert.ok(pending.status==='waiting_for_approval' && pending.approval);
          await execution.hermes.respondApproval!(nativeRunId,gatewaySession,pending.approval,'allow',Date.now()+5000,signal);
          assert.equal(source.decisions[0]?.decision,'allow-once');
        } else assert.doesNotMatch(JSON.stringify(source.messages),/harniqo_write_output/u);
        await writeFile(join(attempt,'outputs','结果.txt'),'receipt');
        source.chat('delta',1,{deltaText:'已整理'});
        source.chat('final',2);
        source.active=false;
        source.messages.push({role:'assistant',provider:'harniqo',model,content:'已整理',
          usage:{totalTokens:5,input:1,output:2,cacheRead:2,cacheWrite:0}});
        const observed=await execution.hermes.inspect(nativeRunId,gatewaySession,signal);
        assert.ok(observed.status==='completed');
        assert.deepEqual(observed.tokens,{input:3,output:2,total:5});
        assert.equal(await execution.hermes.readReply(observed,signal),'已整理');
        assert.equal((await execution.readNativeEvents(nativeRunId,null,signal)).events[0]?.text,'已整理');
        if (protectedOutputs) {
          await writeFile(join(attempt,'outputs','结果.txt'),'changed');
          await assert.rejects(execution.files.listArtifacts(signal));
          await writeFile(join(attempt,'outputs','结果.txt'),'receipt');
        }
        const {files}=await execution.files.listArtifacts(signal);
        assert.equal(files[0]?.filename,'结果.txt');
        assert.equal(files[0]?.sha256,createHash('sha256').update('receipt').digest('hex'));
        assert.equal((await execution.files.readArtifact(files[0]!.uploadId,0,signal)).data,Buffer.from('receipt').toString('base64'));
      } finally { await server.close(); adapter.close(); }
    });
    const stopState = material('stop-state');
    await mkdir(stopState, { mode: 0o700 });
    initializeConnectorState(stopState);
    const nativeRunId = 'run_' + 'a'.repeat(32);
    const eventCursors: (string | undefined)[] = [];
    const source = createHttpServer((req, res) => {
      assert.equal(req.method, 'GET');
      assert.equal(req.url, `/v1/runs/${nativeRunId}/events`);
      assert.equal(req.headers.authorization, 'Bearer synthetic-event-token');
      const cursor = req.headers['last-event-id'] as string | undefined;
      if (cursor === '5') {
        res.writeHead(501);
        res.end('private gateway detail');
        return;
      }
      eventCursors.push(cursor);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': open\n\n');
      const raw = [{ event: 'tool.started', tool: 'read_file', tool_call_id: 'call-1', preview: 'private' },
        { event: 'message.delta', delta: '正在读取', preview: 'private' },
        { event: 'tool.completed', tool_call_id: 'call-1', duration: 0.191, error: false, result: 'private' },
        { event: 'tool.started', tool: 'private preview', tool_call_id: 'bad', preview: 'private' },
        { event: 'reasoning.available', text: 'private reasoning' },
        { event: 'tool.completed', duration: 0.3, error: true, preview: 'private' }];
      for (const [seq, event] of raw.entries()) if (seq > Number(cursor ?? -1)) {
        res.write(`id: ${seq}\ndata: ${JSON.stringify({ run_id: nativeRunId, seq, ...event })}\n\n`);
      }
      res.end(': stream closed\n\n');
    });
    t.after(() => new Promise<void>(resolve => { source.close(() => resolve()); source.closeAllConnections(); }));
    await new Promise<void>((resolve, reject) => { source.once('error', reject); source.listen(10087, '127.0.0.1', resolve); });
    const nativeEvents = new HermesAdapter({ origin: 'http://127.0.0.1:10087', token: 'synthetic-event-token' });
    let nativeRunning = true;
    let inspectUnsupported = false;
    let pending = false;
    const decisions: string[] = [];
    const details = [identity.attemptId, 'report.txt', 'text/plain', 1, 'f'.repeat(64)];
    const approval = { attemptId: identity.attemptId, promptId: 'a'.repeat(32), generation: 3,
      filename: 'report.txt', mediaType: 'text/plain', byteSize: 1, contentSha256: 'f'.repeat(64),
      parametersSha256: createHash('sha256').update(JSON.stringify(details)).digest('hex') };
    let executionAllowed = true;
    let stopAllowed = true;
    let stopCalls = 0;
    let nativeStarts = 0;
    let attaches = 0;
    let executionExpiresAt = Date.now() + 30_000;
    let stopAuthorizations = 0;
    let dropNextStartResponse = false;
    let completes = false;
    let loseStopReceipt = true;
    let nativeStalled = false;
    let nativeCancelled = false;
    const metering = { input: 17, output: 3, total: 20 };
    const stopProfile: HermesConnectorOptions = {
      ...profile, stateDirectory: stopState, outputSecrets:outputGuard('native-marker','provider-marker',false).secrets,
      authority: {
        async authorize() { authorizations++; return executionAllowed && nativeRunning ? { expiresAt: executionExpiresAt } : null; },
        async authorizeInteraction() { return executionAllowed ? { expiresAt: executionExpiresAt } : null; },
        async authorizeStop() { stopAuthorizations++; return stopAllowed ? { expiresAt: Date.now() + 30_000 } : null; },
        async hasNativeSession() { return true; },
        async confirmTerminal() { return { nativeRunId, writerExited: true }; },
        async requestStop(_assignment, stoppedRunId) {
          stopCalls++;
          nativeRunning = false;
          if (loseStopReceipt) { loseStopReceipt = false; throw new Error('lost host stop response'); }
          return { nativeRunId: stoppedRunId, writerExited: true };
        },
      },
      hermes: {
        async attach(nativeSessionId) { attaches++; return { nativeSessionId }; },
        followEvents: nativeEvents.followEvents.bind(nativeEvents),
        async start() { nativeStarts++; return { nativeRunId, replayed: false }; },
        async inspect(id, nativeSessionId, operationSignal) {
          if (inspectUnsupported) throw new HermesAdapterError('unsupported_operation',405);
          if (!nativeRunning) throw new Error('native process is gone');
          if (nativeStalled) await new Promise<never>((_resolve, reject) => {
            operationSignal!.throwIfAborted();
            operationSignal!.addEventListener('abort', () => reject(new Error('native API stalled')), { once: true });
          });
          if (pending) return { nativeRunId: id, nativeSessionId, status: 'waiting_for_approval', approval };
          if (nativeCancelled) return { nativeRunId: id, nativeSessionId, status: 'cancelled', tokens: metering, model: 'served' };
          return completes ? { nativeRunId: id, nativeSessionId, status: 'completed', output: 'finished before stop' }
            : { nativeRunId: id, nativeSessionId, status: 'running' };
        },
        async respondApproval(_id, _session, _approval, decision) {
          decisions.push(decision);
          pending = false;
          return { resolved: true };
        },
        async readReply() { return 'finished before stop'; },
      },
    };
    const listenStop = async () => {
      running = openHermesConnector(stopProfile);
      running.server.on('request', (_request, reply) => {
        if (!dropNextStartResponse) return;
        dropNextStartResponse = false;
        // Destroy the transport only when the response is ready to send: start
        // has returned and its native ID has already been committed to SQLite.
        reply.end = () => { reply.destroy(); return reply; };
      });
      await new Promise<void>(resolve => running!.server.listen(10085, '127.0.0.1', resolve));
    };
    await listenStop();
    const legacyCall = (path: string, body?: unknown) => new Promise<unknown>((resolve, reject) => {
      const request = httpsRequest('https://127.0.0.1:10085' + path,
        { ca: ca!, cert: clientCert!, key: clientKey!, signal, agent: false, method: body ? 'POST' : 'GET',
          headers: { 'content-type': 'application/json' } }, async res => {
          try {
            const chunks: Buffer[] = [];
            for await (const chunk of res) chunks.push(chunk as Buffer);
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (error) { reject(error); }
        });
      request.once('error', reject);
      request.end(body ? JSON.stringify(body) : undefined);
    });
    const legacyReady = await legacyCall('/connector/v1/ready');
    assert.deepEqual(legacyReady, { version: 1, binding, ready: false, acceptsInputs: false });
    assert.equal((await open.ready(signal)).supportsNativeEvents, true);
    const stopping = await open(identity, signal);
    assert.ok(stopping?.readNativeEvents);
    await assert.rejects(stopping.readNativeEvents(nativeRunId, null, signal), { code: 'access_denied' });
    await stopping.hermes.attach(identity.nativeSessionId, undefined, signal);
    dropNextStartResponse = true;
    await assert.rejects(stopping.hermes.start(payload, signal), { code: 'unavailable' });
    await running!.close();
    await listenStop();
    executionExpiresAt = Date.now() - 1;
    const beforeReceiptLookup = authorizations;
    assert.deepEqual(await open.lookupStart(identity, requestSha256, signal), { nativeRunId });
    assert.deepEqual(await open.lookupStart(other, requestSha256, signal), { nativeRunId: null });
    await assert.rejects(open.lookupStart(identity, '0'.repeat(64), signal), { code: 'identity_mismatch' });
    await assert.rejects(open.lookupStart({ ...identity, commandId: randomUUID() }, requestSha256, signal),
      { code: 'identity_mismatch' });
    await assert.rejects(open.lookupStart({ ...identity, workspaceId: randomUUID() }, requestSha256, signal),
      { code: 'access_denied' });
    assert.equal(authorizations, beforeReceiptLookup, 'lookup must not renew or allocate execution grants');
    assert.equal(stopAuthorizations, 0);
    assert.equal(nativeStarts, 1);
    assert.equal(attaches, 1);
    executionExpiresAt = Date.now() + 30_000;
    const beforeReading = authorizations;
    await assert.rejects(stopping.readNativeEvents('run_' + 'b'.repeat(32), null, signal), { code: 'identity_mismatch' });
    stopAllowed = false;
    await assert.rejects(stopping.readNativeEvents(nativeRunId, null, signal), { code: 'access_denied' });
    stopAllowed = true;
    assert.deepEqual(await stopping.readNativeEvents(nativeRunId, null, signal), { state: 'closed', events: [
      { seq: 0, start: { id: 'call-1', name: 'read_file' },
        record:{run_id:nativeRunId,seq:0,event:'tool.started',tool:'read_file',tool_call_id:'call-1'} },
      { seq: 1, text: '正在读取', record:{run_id:nativeRunId,seq:1,event:'message.delta'} },
      { seq: 2, tool: { id: 'call-1', elapsedMs: 191, outcome: 'succeeded' },
        record:{run_id:nativeRunId,seq:2,event:'tool.completed',tool_call_id:'call-1',error:false,duration:0.191} }, { seq: 3 }, { seq: 4 }, { seq: 5 }] });
    assert.deepEqual(await stopping.readNativeEvents(nativeRunId, 2, signal), { state: 'closed', events: [{ seq: 3 }, { seq: 4 }, { seq: 5 }] });
    await assert.rejects(stopping.readNativeEvents(nativeRunId, 5, signal),
      {code: 'unsupported_operation', message: 'unsupported_operation'});
    assert.deepEqual(eventCursors, [undefined, '2']);
    assert.equal(authorizations, beforeReading, 'event reads never create an execution grant');
    inspectUnsupported = true;
    await assert.rejects(stopping.hermes.inspect(nativeRunId, identity.nativeSessionId, signal),
      { code: 'unsupported_operation', message: 'unsupported_operation' });
    inspectUnsupported = false;
    assert.equal(nativeStarts, 1);
    pending = true;
    const respond = (changes = {}, expires = Date.now() + 10_000) => stopping.hermes.respondApproval!(
      nativeRunId, identity.nativeSessionId, { ...approval, ...changes }, 'deny', expires, signal);
    await assert.rejects(respond(), { code: 'access_denied' });
    const waiting = await stopping.hermes.inspect(nativeRunId, identity.nativeSessionId, signal);
    assert.ok(waiting.status === 'waiting_for_approval');
    assert.deepEqual(waiting.approval, approval);
    await assert.rejects(respond({ filename: 'other.txt' }), { code: 'invalid_request' });
    await assert.rejects(respond({ generation: 4 }), { code: 'access_denied' });
    await assert.rejects(respond({}, Date.now() - 1), { code: 'invalid_request' });
    executionAllowed = false;
    await assert.rejects(respond(), { code: 'access_denied' });
    executionAllowed = true;
    assert.deepEqual(await respond(), { resolved: true });
    await assert.rejects(respond(), { code: 'access_denied' });
    assert.deepEqual(decisions, ['deny']);
    await assert.rejects(stopping.requestStop('run_' + 'b'.repeat(32), signal));
    assert.equal(stopCalls, 0);
    stopAllowed = false;
    await assert.rejects(stopping.requestStop(nativeRunId, signal), { code: 'access_denied' });
    assert.equal(stopCalls, 0);
    stopAllowed = true;
    nativeCancelled = true;
    assert.deepEqual((await stopping.hermes.inspect(nativeRunId, identity.nativeSessionId, signal)).tokens, metering);
    nativeStalled = true;
    await assert.rejects(stopping.requestStop(nativeRunId, signal));
    assert.equal(stopCalls, 1);
    await running!.close();
    await listenStop();
    const stopRecovery = await open(identity, signal);
    assert.ok(stopRecovery);
    assert.equal(await stopRecovery.assertLive(signal), true);
    await assert.rejects(stopRecovery.hermes.start(payload, signal));
    assert.deepEqual(await stopRecovery.requestStop(nativeRunId, signal), { nativeRunId, writerExited: true });
    assert.equal(nativeStarts, 1);
    const cancelledRun = { nativeRunId, nativeSessionId: identity.nativeSessionId, status: 'cancelled', model: 'served' };
    assert.deepEqual(await stopRecovery.hermes.inspect(nativeRunId, identity.nativeSessionId, signal), { ...cancelledRun, tokens: metering });
    assert.deepEqual(await legacyCall('/connector/v1/hermes', { version: 1, operation: 'inspect', assignment: identity,
      payload: { nativeRunId, nativeSessionId: identity.nativeSessionId } }), { version: 1, assignment: identity, result: cancelledRun });
    assert.deepEqual(await stopping.readNativeEvents(nativeRunId, 2, signal), { state: 'unavailable', events: [] });
    assert.deepEqual(eventCursors, [undefined, '2'], 'stopped execution never contacts the native API');
    stopAllowed = false;
    assert.deepEqual(await stopRecovery.requestStop(nativeRunId, signal), { nativeRunId, writerExited: true });
    assert.equal(stopCalls, 2);
    const beforeTerminalLookup = authorizations;
    assert.deepEqual(await open.lookupStart(identity, requestSha256, signal), { nativeRunId });
    assert.equal(authorizations, beforeTerminalLookup);

    // A native completion discovered by the stop request wins over cancellation.
    nativeRunning = true;
    nativeStalled = false;
    nativeCancelled = false;
    stopAllowed = true;
    completes = true;
    const finishing = await open(other, signal);
    assert.ok(finishing);
    await finishing.hermes.attach(other.nativeSessionId, undefined, signal);
    // Use a distinct native ID for the next immutable assignment.
    const secondNativeId = 'run_' + 'c'.repeat(32);
    stopProfile.hermes.start = async () => ({ nativeRunId: secondNativeId, replayed: false });
    stopProfile.authority.confirmTerminal = async () => ({ nativeRunId: secondNativeId, writerExited: true });
    await finishing.hermes.start({ ...payload, idempotencyKey: other.attemptId }, signal);
    executionAllowed = false;
    assert.equal(await finishing.requestStop(secondNativeId, signal), null);
    assert.equal(nativeRunning, false);
    const finished = await finishing.hermes.inspect(secondNativeId, other.nativeSessionId, signal);
    assert.equal(finished.status, 'completed');
    if (finished.status !== 'completed') assert.fail('natural completion is retained');
    assert.equal(await finishing.hermes.readReply(finished, signal), 'finished before stop');
    assert.ok(await finishing.confirmTerminal(secondNativeId, signal));
    assert.equal(await finishing.requestStop(secondNativeId, signal), null);
    assert.equal(stopCalls, 3);

    // A completed native outcome with an unavailable verified reply stays
    // completed-without-reply, even though the owned writer is safely stopped.
    nativeRunning = true;
    executionAllowed = true;
    const missingReplyIdentity = { ...other, runId: randomUUID(), commandId: randomUUID(),
      attemptId: randomUUID(), leaseGeneration: 3 };
    const thirdNativeId = 'run_' + 'd'.repeat(32);
    stopProfile.hermes.start = async () => ({ nativeRunId: thirdNativeId, replayed: false });
    stopProfile.hermes.readReply = async () => { throw new Error('history unavailable'); };
    const missingReply = await open(missingReplyIdentity, signal);
    assert.ok(missingReply);
    await missingReply.hermes.attach(missingReplyIdentity.nativeSessionId, undefined, signal);
    await missingReply.hermes.start({ ...payload, idempotencyKey: missingReplyIdentity.attemptId }, signal);
    executionAllowed = false;
    assert.equal(await missingReply.requestStop(thirdNativeId, signal), null);
    assert.equal(nativeRunning, false);
    const observed = await missingReply.hermes.inspect(thirdNativeId, missingReplyIdentity.nativeSessionId, signal);
    assert.equal(observed.status, 'completed');
    if (observed.status !== 'completed') assert.fail('missing reply is not cancellation');
    assert.equal(await missingReply.hermes.readReply(observed, signal), undefined);
    assert.ok(await missingReply.confirmTerminal(thirdNativeId, signal));
    // The connector must never persist or replay a credential-bearing native output.
    const blockedIdentity={...missingReplyIdentity,runId:randomUUID(),commandId:randomUUID(),
      attemptId:randomUUID(),leaseGeneration:4};
    const blockedId='run_'+'e'.repeat(32);
    nativeRunning=true;
    executionAllowed=true;
    stopProfile.hermes.start=async()=>({nativeRunId:blockedId,replayed:false});
    stopProfile.hermes.inspect=async(nativeRunId,nativeSessionId)=>({nativeRunId,nativeSessionId,
      status:'completed',output:'result: provider-marker',tokens:metering});
    const blocked=await open(blockedIdentity,signal);
    assert.ok(blocked);
    await blocked.hermes.attach(blockedIdentity.nativeSessionId,undefined,signal);
    await blocked.hermes.start({...payload,idempotencyKey:blockedIdentity.attemptId},signal);
    const refused=await blocked.hermes.inspect(blockedId,blockedIdentity.nativeSessionId,signal);
    assert.deepEqual(refused,{nativeRunId:blockedId,nativeSessionId:blockedIdentity.nativeSessionId,
      status:'failed',tokens:metering});
    assert.ok(await blocked.confirmTerminal(blockedId,signal));
    await running!.close();
    const checkedJournal=new ConnectorJournal(stopState);
    try { assert.ok(!JSON.stringify(checkedJournal.read(blockedIdentity)).includes('provider-marker')); }
    finally { checkedJournal.close(); }

    // Actual mTLS file operations bind a dynamic frozen snapshot to this same
    // assignment and native start; artifacts remain readable after host stop.
    const fileState = material('file-state'); const fileWorkspace = material('file-workspace');
    await mkdir(fileState, { mode: 0o700 }); await mkdir(fileWorkspace, { mode: 0o700 });
    initializeConnectorState(fileState);
    const home=material('file-home');
    await mkdir(home,{mode:0o700});
    const fileIdentity = { ...identity, inputSnapshotId: randomUUID() };
    const bytes = Buffer.from('uploaded input bytes');
    const inputFile = { uploadId: randomUUID(), filename: 'input.txt', mediaType: 'text/plain', byteSize: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') };
    let sentText = ''; let fileStarts = 0; let dropFileAck = false;
    const fileProfile: HermesConnectorOptions = { ...profile, outputSecrets:outputGuard('native-marker','provider-marker',false).secrets,
      stateDirectory: fileState, workspaceDirectory: fileWorkspace, responseSource:async()=>({home,expected:'gateway-group'}),
      authority: { async ready() { return true; }, async authorize() { return { expiresAt: Date.now() + 30_000 }; },
        async authorizeStop() { return { expiresAt: Date.now() + 30_000 }; },
        async requestStop() { return { nativeRunId, writerExited: true }; },
        async hasNativeSession() { return true; }, async confirmTerminal() { return { nativeRunId, writerExited: true }; } },
      hermes: { async attach(nativeSessionId) { return { nativeSessionId }; },
        async start(input) { sentText = input.text; fileStarts++; return { nativeRunId, replayed: false }; },
        async inspect(id, nativeSessionId) { return { nativeRunId: id, nativeSessionId, status: 'completed', output: 'file done' }; },
        async readReply() { return 'file done'; } },
    };
    const listenFiles = async () => {
      running = openHermesConnector(fileProfile);
      running.server.on('request', (_request, reply) => {
        if (!dropFileAck) return;
        dropFileAck = false;
        reply.end = () => { reply.destroy(); return reply; };
      });
      await new Promise<void>(resolve => running!.server.listen(10085, '127.0.0.1', resolve));
    };
    await listenFiles();
    await Promise.resolve();

    assert.equal((await open.ready(signal)).acceptsInputs, true);
    let fileExecution = await open(fileIdentity, signal);
    assert.ok(fileExecution?.files);
    const manifest = { snapshotId: fileIdentity.inputSnapshotId, files: [inputFile] };
    await fileExecution.files.prepare(manifest, signal);
    await fileExecution.files.write(inputFile.uploadId, 0, bytes.toString('base64'), signal);
    await fileExecution.files.seal(signal);
    await fileExecution.hermes.attach(fileIdentity.nativeSessionId, undefined, signal);
    await fileExecution.hermes.start(payload, signal);
    assert.equal(fileStarts, 1);
    assert.match(sentText, new RegExp(fileIdentity.attemptId));
    assert.match(sentText, new RegExp(fileIdentity.inputSnapshotId));
    await assert.rejects(open({ ...fileIdentity, inputSnapshotId: randomUUID() }, signal));
    // A rejected native health probe blocks admission. It must not erase
    // file capabilities or strand the already-started writer.
    fileProfile.authority.ready = async () => { throw new Error('native health fault'); };
    assert.partialDeepStrictEqual(await open.ready(signal), { ready: false, acceptsInputs: true });
    fileExecution = await open(fileIdentity, signal, 'existing');
    assert.ok(fileExecution?.files);
    await writeFile(join(home,'harniqo-response-model.json'),
      JSON.stringify({attemptId:fileIdentity.attemptId,model:'gateway-group'}),{mode:0o600});
    const observedFile = await fileExecution.hermes.inspect(nativeRunId, fileIdentity.nativeSessionId, signal);
    assert.equal(observedFile.status, 'completed');
    assert.equal(observedFile.model,'gateway-group');
    await rm(join(home,'harniqo-response-model.json'));
    assert.equal((await fileExecution.hermes.inspect(nativeRunId,fileIdentity.nativeSessionId,signal)).model,'gateway-group');
    if (observedFile.status !== 'completed') assert.fail();
    await fileExecution.hermes.readReply(observedFile, signal);
    const output = { ...inputFile, uploadId: randomUUID(), filename: 'result.txt' };
    const outdir = join(fileWorkspace, 'harniqo-run-' + identity.attemptId, 'outputs');
    await writeFile(join(outdir, output.uploadId + '.data'), bytes);
    await writeFile(join(outdir, output.uploadId + '.json'), JSON.stringify(output));
    assert.deepEqual(await fileExecution.files.listArtifacts(signal), { files: [output] });
    assert.deepEqual(await fileExecution.confirmTerminal(nativeRunId, signal), { nativeRunId, writerExited: true });
    assert.equal((await fileExecution.files.readArtifact(output.uploadId, 0, signal)).data, bytes.toString('base64'));
    // Stop alone retained everything. The controller has now completed actual
    // publication and loses the ACK response after the connector persisted it.
    await writeFile(join(outdir, output.uploadId + '.data'), 'unpublished mutation');
    dropFileAck = true;
    await assert.rejects(fileExecution.files.acknowledgeArtifacts([output], signal), { code: 'unavailable' });
    await access(outdir);
    assert.equal(await fileExecution.confirmTerminal(nativeRunId, signal).then(proof => proof?.writerExited), true,
      'failed cleanup must never overwrite terminal proof');
    await writeFile(join(outdir, output.uploadId + '.data'), bytes);
    await running!.close(); await listenFiles();
    const recoveredFiles = await open(fileIdentity, signal); assert.ok(recoveredFiles?.files);
    assert.deepEqual(await recoveredFiles.files.acknowledgeArtifacts([output], signal), { acknowledged: true, reclaimed: true });
    await assert.rejects(access(outdir), { code: 'ENOENT' });
    assert.deepEqual(await recoveredFiles.files.listArtifacts(signal), { files: [output] });
    await assert.rejects(recoveredFiles.files.readArtifact(output.uploadId, 0, signal));
    await assert.rejects(recoveredFiles.files.prepare(manifest, signal));
    assert.deepEqual(await open.lookupStart(fileIdentity, requestSha256, signal), { nativeRunId });
    assert.equal(fileStarts, 1);

    const exposed={...fileIdentity,runId:randomUUID(),commandId:randomUUID(),attemptId:randomUUID(),leaseGeneration:2};
    const exposedId='run_'+'f'.repeat(32);
    fileProfile.hermes.start=async()=>({nativeRunId:exposedId,replayed:false});
    fileProfile.authority.requestStop=async()=>({nativeRunId:exposedId,writerExited:true,servedModel:'native-marker'});
    const publishing=await open(exposed,signal);
    assert.ok(publishing?.files);
    await publishing.files.prepare({...manifest,files:[]},signal);
    await publishing.files.seal(signal);
    await publishing.hermes.attach(exposed.nativeSessionId,undefined,signal);
    await publishing.hermes.start({...payload,idempotencyKey:exposed.attemptId},signal);
    const observedOutput=await publishing.hermes.inspect(exposedId,exposed.nativeSessionId,signal);
    if (observedOutput.status!=='completed') assert.fail();
    await publishing.hermes.readReply(observedOutput,signal);
    const leakedPath=join(fileWorkspace,'harniqo-run-'+exposed.attemptId,'outputs',output.uploadId);
    await writeFile(leakedPath+'.data',bytes);
    await writeFile(leakedPath+'.json',JSON.stringify({...output,filename:'provider-marker.txt'}));
    assert.deepEqual(await publishing.confirmTerminal(exposedId,signal),{nativeRunId:exposedId,writerExited:true});
    await assert.rejects(publishing.files.listArtifacts(signal),{message:'file_boundary'});
    await assert.rejects(publishing.files.readArtifact(output.uploadId,0,signal));
  } finally {
    await running?.close();
    await rm(directory, { force: true, recursive: true });
  }
});
