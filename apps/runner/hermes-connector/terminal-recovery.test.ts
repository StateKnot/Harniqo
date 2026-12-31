import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createHermesConnector } from '../../control-plane/workbench-connector/index.ts';
import type { AssignmentIdentity } from '../../control-plane/workbench-execution/index.ts';
import { initializeConnectorState, openHermesConnector } from './index.ts';
import type { HermesConnectorOptions } from './index.ts';
import { ConnectorJournal } from './journal.ts';

const port = Number(process.env.HARNIQO_TERMINAL_RECOVERY_TEST_PORT ?? 10086);
assert.ok(Number.isInteger(port) && port >= 10000 && port <= 10100);
let directory: string;
let ca: Buffer, cert: Buffer, key: Buffer, clientCert: Buffer, clientKey: Buffer;
before(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'harniqo-terminal-recovery-')));
  const path = (name: string) => join(directory, name);
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'ignore', timeout: 5000 });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', path('ca.key'),
    '-out', path('ca.pem'), '-subj', '/CN=Terminal recovery test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  for (const [name, usage] of [['server', 'serverAuth'], ['client', 'clientAuth']]) {
    openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', path(name + '.key'),
      '-out', path(name + '.csr'), '-subj', '/CN=' + name);
    await writeFile(path(name + '.ext'), 'basicConstraints=critical,CA:FALSE\n'
      + 'keyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=' + usage + '\nsubjectAltName=IP:127.0.0.1\n');
    openssl('x509', '-req', '-in', path(name + '.csr'), '-CA', path('ca.pem'), '-CAkey', path('ca.key'),
      '-CAcreateserial', '-out', path(name + '.pem'), '-days', '1', '-extfile', path(name + '.ext'));
  }
  [ca, cert, key, clientCert, clientKey] = await Promise.all(
    ['ca.pem', 'server.pem', 'server.key', 'client.pem', 'client.key'].map(name => readFile(path(name))),
  ) as [Buffer, Buffer, Buffer, Buffer, Buffer];
});
after(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

async function fixture(withFiles: boolean, status: 'completed' | 'failed' | 'running' | 'queued') {
  const root = join(directory, randomUUID()); const state = join(root, 'state'); const workspace = join(root, 'workspace');
  await mkdir(state, { recursive: true, mode: 0o700 }); await mkdir(workspace, { mode: 0o700 });
  initializeConnectorState(state);
  const identity = Object.fromEntries(['organizationId', 'projectId', 'principalId', 'runId', 'commandId', 'attemptId',
    'workspaceId', 'executionTargetId', 'deploymentRevisionId', 'configurationRevisionId', 'inputSnapshotId',
    'budgetPolicyId', 'runtimeInstanceId', 'harnessReleaseId', 'platformEpoch'].map(name => [name, randomUUID()])) as unknown as AssignmentIdentity;
  Object.assign(identity, { instanceGeneration: 1, leaseGeneration: 1, nativeSessionId: 'harniqo_' + randomUUID() });
  const binding = Object.fromEntries(Object.entries(identity).filter(([name]) =>
    !['runId', 'commandId', 'attemptId', 'leaseGeneration', 'nativeSessionId', 'inputSnapshotId'].includes(name))) as HermesConnectorOptions['binding'];
  const nativeRunId = 'run_' + 'e'.repeat(32);
  const counts = { authorize: 0, attach: 0, start: 0, inspect: 0, reply: 0, stop: 0 };
  const current = { resume: false, matches: true, acknowledged: 0, deadline: false, expired: false, nativeAlive: true, loseStop: false, stopAllowed: true };
  const profile: HermesConnectorOptions = {
    tls: { ca, cert, key }, controllerFingerprint256: new X509Certificate(clientCert).fingerprint256,
    binding, stateDirectory: state, ...(withFiles ? { workspaceDirectory: workspace } : {}),
    authority: {
      async ready() { return !current.expired; },
      async authorize() { counts.authorize++; assert.equal(current.expired, false, 'recovery cannot call execution authorize');
        return { expiresAt: Date.now() + 30_000 }; },
      async deadlineStopped(actual) { assert.deepEqual(actual,identity); return current.deadline; },
      async authorizeStop() { return current.stopAllowed ? { expiresAt: Date.now() + 30_000 } : null; },
      async hasNativeSession() { assert.ok(current.resume); return true; },
      async retireUnstarted() { assert.ok(current.resume); return true; },
      async confirmTerminal() { assert.fail('recovery must use the existing stop authority'); },
      async requestStop(a, id) {
        assert.deepEqual(a, identity); assert.equal(id, nativeRunId); counts.stop++; current.nativeAlive = false;
        if (current.loseStop) { current.loseStop = false; throw new Error('lost stopped-resource receipt'); }
        return { nativeRunId, writerExited: true };
      },
    },
    hermes: {
      async verifyHistory(session, expected) {
        assert.ok(current.resume);
        assert.equal(session, identity.nativeSessionId);
        const turns = [...expected];
        assert.equal(turns.length, 1);
        return current.matches && turns[0]!.matchesInput('one exact run');
      },
      async acknowledgeInterruption(id, session) {
        assert.equal(id, nativeRunId); assert.equal(session, identity.nativeSessionId);
        current.acknowledged++;
        return true;
      },
      async attach(nativeSessionId) { counts.attach++; return { nativeSessionId }; },
      async start() { counts.start++; return { nativeRunId, replayed: false }; },
      async inspect(id, nativeSessionId) {
        counts.inspect++; if (!current.nativeAlive) throw new Error('native API stopped');
        return status === 'completed' ? { nativeRunId: id, nativeSessionId, status, output: 'verified native reply', model: 'native-reported' }
          : { nativeRunId: id, nativeSessionId, status };
      },
      async readReply() { counts.reply++; if (!current.nativeAlive) throw new Error('native history stopped'); return 'verified native reply'; },
    },
  };
  let running: ReturnType<typeof openHermesConnector> | undefined;
  const listen = async () => {
    running = openHermesConnector(profile);
    await new Promise<void>((resolve, reject) => { running!.server.once('error', reject); running!.server.listen(port, '127.0.0.1', resolve); });
  };
  await listen();
  const open = createHermesConnector({ origin: 'https://127.0.0.1:' + port, ca, cert: clientCert, key: clientKey });
  const signal = AbortSignal.timeout(10_000);
  await open.ready(signal);
  const execution = await open(identity, signal); assert.ok(execution);
  if (execution.files) {
    await execution.files.prepare({ snapshotId: identity.inputSnapshotId, files: [] }, signal);
    await execution.files.seal(signal);
  }
  await execution.hermes.attach(identity.nativeSessionId, undefined, signal);
  const payload = { nativeSessionId: identity.nativeSessionId, text: 'one exact run', idempotencyKey: identity.attemptId };
  await execution.hermes.start(payload, signal);
  return { identity, nativeRunId, counts, current, execution, open, signal, payload, workspace, state,
    async restart() { await running!.close(); await listen(); }, async close() { await running?.close(); } };
}

test('mTLS replays a natural result before stop confirmation after expiry and publishes the same stopped files', { timeout: 15_000 }, async () => {
  const f = await fixture(true, 'completed');
  try {
    const bytes = Buffer.from('frozen output after writer exit');
    const artifact = { uploadId: randomUUID(), filename: 'result.txt', mediaType: 'text/plain', byteSize: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') };
    const outputs = join(f.workspace, 'harniqo-run-' + f.identity.attemptId, 'outputs');
    await writeFile(join(outputs, artifact.uploadId + '.data'), bytes);
    await writeFile(join(outputs, artifact.uploadId + '.json'), JSON.stringify(artifact));
    const observed = await f.execution.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal);
    assert.equal(observed.status, 'completed'); if (observed.status !== 'completed') assert.fail();
    assert.equal(await f.execution.hermes.readReply(observed, f.signal), 'verified native reply');
    const prior = { ...f.counts };
    f.current.expired = true; f.current.nativeAlive = false; f.current.deadline = true;
    await f.restart();
    assert.equal((await f.open.ready(f.signal)).ready, false);
    const recovered = await f.open(f.identity, f.signal); assert.ok(recovered?.files);
    assert.equal(await recovered.assertLive(f.signal), true);
    assert.deepEqual(await recovered.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal), observed);
    assert.equal(await recovered.hermes.readReply(observed, f.signal), 'verified native reply');
    for (const patch of [{ commandId: randomUUID() }, { inputSnapshotId: randomUUID() }]) {
      await assert.rejects(f.open({ ...f.identity, ...patch }, f.signal), { code: 'identity_mismatch' });
    }
    await assert.rejects(recovered.hermes.inspect('run_' + 'f'.repeat(32), f.identity.nativeSessionId, f.signal));
    await assert.rejects(recovered.hermes.inspect(f.nativeRunId, 'different-session', f.signal));
    await assert.rejects(recovered.hermes.attach(f.identity.nativeSessionId, undefined, f.signal));
    await assert.rejects(recovered.hermes.start(f.payload, f.signal));
    f.current.stopAllowed = false;
    await assert.rejects(recovered.confirmTerminal(f.nativeRunId, f.signal), { code: 'access_denied' });
    f.current.stopAllowed = true; f.current.loseStop = true;
    await assert.rejects(recovered.confirmTerminal(f.nativeRunId, f.signal));
    await f.restart();
    const stopped = await f.open(f.identity, f.signal); assert.ok(stopped?.files);
    const proof = await stopped.confirmTerminal(f.nativeRunId, f.signal);
    assert.deepEqual(proof, { nativeRunId: f.nativeRunId, writerExited: true }, 'native model is not invented served-model proof');
    assert.deepEqual(await stopped.files.listArtifacts(f.signal), { files: [artifact] });
    assert.equal((await stopped.files.readArtifact(artifact.uploadId, 0, f.signal)).data, bytes.toString('base64'));
    f.current.stopAllowed = false;
    await f.restart();
    const replay = await f.open(f.identity, f.signal); assert.ok(replay?.files);
    assert.deepEqual(await replay.confirmTerminal(f.nativeRunId, f.signal), proof);
    assert.deepEqual(await replay.files.listArtifacts(f.signal), { files: [artifact] });
    assert.equal((await replay.files.readArtifact(artifact.uploadId, 0, f.signal)).data, bytes.toString('base64'));
    assert.deepEqual({ ...f.counts, stop: prior.stop }, prior, 'only exact stop attempts occurred during recovery');
    assert.equal(f.counts.stop, 2);
  } finally { await f.close(); }
});

test('text-only failed, unknown and missing-reply outcomes remain exact after expiry', { timeout: 15_000 }, async t => {
  for (const status of ['failed', 'running', 'completed'] as const) await t.test(status, async () => {
    const f = await fixture(false, status);
    try {
      const observed = await f.execution.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal);
      const before = f.counts.authorize;
      f.current.expired = true; f.current.nativeAlive = false;
      await f.restart();
      const recovered = await f.open(f.identity, f.signal); assert.ok(recovered); assert.equal(recovered.files, undefined);
      if (status === 'failed') {
        assert.deepEqual(await recovered.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal), observed);
        assert.deepEqual(await recovered.confirmTerminal(f.nativeRunId, f.signal), { nativeRunId: f.nativeRunId, writerExited: true });
      } else {
        if (status === 'running') await assert.rejects(recovered.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal));
        else {
          assert.equal(observed.status, 'completed'); if (observed.status !== 'completed') assert.fail();
          await assert.rejects(recovered.hermes.readReply(observed, f.signal));
        }
        assert.equal(await recovered.confirmTerminal(f.nativeRunId, f.signal), null);
        assert.equal(f.counts.stop, 0);
        await f.close();
        const ledger = new ConnectorJournal(f.state);
        try { assert.equal(ledger.read(f.identity)?.observedRun?.status, status); assert.equal(ledger.read(f.identity)?.phase, 'running'); }
        finally { ledger.close(); }
      }
      assert.equal(f.counts.authorize, before); assert.equal(f.counts.start, 1); assert.equal(f.counts.attach, 1);
    } finally { await f.close(); }
  });
});

test('a host-enforced deadline survives connector restart and a lost stop acknowledgement without another start', async () => {
  const f = await fixture(false, 'running');
  try {
    await f.execution.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal);
    f.current.expired = true; f.current.nativeAlive = false; f.current.deadline = true;
    await f.restart();
    const recovered = await f.open(f.identity, f.signal); assert.ok(recovered);
    const result = { nativeRunId:f.nativeRunId, nativeSessionId:f.identity.nativeSessionId,
      status:'failed', diagnostic:'execution_deadline' };
    assert.deepEqual(await recovered.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal), result);
    f.current.loseStop = true;
    await assert.rejects(recovered.confirmTerminal(f.nativeRunId, f.signal));
    await f.restart();
    const replay = await f.open(f.identity, f.signal); assert.ok(replay);
    assert.deepEqual(await replay.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal), result);
    assert.deepEqual(await replay.confirmTerminal(f.nativeRunId, f.signal), { nativeRunId:f.nativeRunId, writerExited:true });
    assert.equal(f.counts.start, 1);
    assert.equal(f.counts.stop, 2);
  } finally { await f.close(); }
});

test('host exit cannot settle a queued admission which could still dispatch on native restart', async () => {
  const f = await fixture(false, 'queued');
  try {
    assert.equal((await f.execution.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal)).status, 'queued');
    f.current.expired = true; f.current.nativeAlive = false; f.current.deadline = true;
    await f.restart();
    const recovered = await f.open(f.identity, f.signal); assert.ok(recovered);
    await assert.rejects(recovered.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal));
    assert.equal(await recovered.confirmTerminal(f.nativeRunId, f.signal), null);
    assert.equal(f.counts.stop, 0);
  } finally { await f.close(); }
});

test('only a new admission with verified history can close the prior deadline in Hermes', async t => {
  for (const matches of [false, true]) await t.test('history matches=' + matches, async () => {
    const f = await fixture(false, 'running');
    try {
      await f.execution.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal);
      f.current.deadline = true; f.current.nativeAlive = false;
      await f.execution.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal);
      assert.ok(await f.execution.confirmTerminal(f.nativeRunId, f.signal));
      await f.restart();
      assert.equal(f.current.acknowledged, 0);
      f.current.resume = true; f.current.matches = matches;
      const next = await f.open({ ...f.identity, runId: randomUUID(), commandId: randomUUID(),
        attemptId: randomUUID(), leaseGeneration: 2 }, f.signal);
      assert.ok(next);
      assert.equal(await next.hasNativeSession(f.signal), matches);
      assert.equal(f.current.acknowledged, matches ? 1 : 0);
      assert.equal(f.counts.start, 1);
    } finally { await f.close(); }
  });
});

test('cancelled writer needs a verified interruption before continuing its session', async t => {
  for (const matches of [false, true]) await t.test('history matches=' + matches, async () => {
    const f = await fixture(false, 'running');
    try {
      await f.execution.hermes.inspect(f.nativeRunId, f.identity.nativeSessionId, f.signal);
      assert.ok(await f.execution.requestStop(f.nativeRunId, f.signal));
      await f.restart();
      assert.equal(f.current.acknowledged, 0);
      f.current.resume = true; f.current.matches = matches;
      const next = await f.open({ ...f.identity, runId: randomUUID(), commandId: randomUUID(),
        attemptId: randomUUID(), leaseGeneration: 2 }, f.signal);
      assert.ok(next);
      assert.equal(await next.hasNativeSession(f.signal), matches);
      assert.equal(f.current.acknowledged, matches ? 1 : 0);
      assert.equal(f.counts.start, 1);
    } finally { await f.close(); }
  });
});
