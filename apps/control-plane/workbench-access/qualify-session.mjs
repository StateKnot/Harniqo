// Run only via deploy/identity/qualify-session.sh with a new, disposable database.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { signIn } from '../../desktop/.test-build/src/main/oidc.js';
import { DesktopLogin } from '../../desktop/.test-build/src/main/login-session.js';
import { DesktopWorkbench } from '../../desktop/.test-build/src/main/workbench.js';
import { createWorkbenchAccess } from './index.ts';

const external = process.env.HARNIQO_TEST_EXTERNAL_SESSION === '1';
const receiptApp = process.env.HARNIQO_TEST_RECEIPT_APP;
const observed = {posts:0, lookups:0};
const site = process.env.HARNIQO_TEST_SITE;
const issuer = 'https://127.0.0.1:10055/realms/' + (external ? 'company' : 'harniqo');
const clientId = external ? 'company-native' : 'harniqo-desktop';
const protocol = issuer + '/protocol/openid-connect/';
const browser = fileURLToPath(new URL('../../../deploy/identity/test-browser.mjs', import.meta.url));
const database = { host: '127.0.0.1', port: 10083, database: external ? 'harniqo' : 'harniqo_session_test',
  user: external ? 'harniqo_admin' : 'postgres', password: process.env.HARNIQO_TEST_SESSION_PASSWORD, connectionTimeoutMillis: 3000 };
delete process.env.HARNIQO_TEST_SESSION_PASSWORD;
const admin = new pg.Client(database);
const db = new Kysely({ dialect: new PostgresDialect({ pool: new pg.Pool({
  ...database, options: '-c role=harniqo_control',
}) }) });

async function login(metadata) {
  let done;
  try {
    const session = await signIn(metadata, async url => {
      assert.equal(new URL(url).origin, new URL(issuer).origin);
      const child = spawn(process.execPath, [browser, url], { stdio: ['ignore','ignore','pipe'], timeout: 20000 });
      child.stderr.on('data', chunk => {
        const safe = String(chunk).match(/^Browser check failed at (startup|target|socket|browser_exited|authorization|submit|callback) line (\d+|unknown)\n$/);
        if (safe) console.error(safe[0].trim());
        else if (/ENOTEMPTY/.test(chunk)) console.error('Browser profile cleanup failed');
      });
      done = once(child, 'close').catch(() => [-1]);
    }, AbortSignal.timeout(25000), fetch, 10058);
    assert.ok(session.refreshToken && session.expiresAt <= Date.now() + 11000);
    assert.equal(session.provider.token_endpoint, protocol + 'token');
    assert.equal(session.provider.revocation_endpoint, protocol + 'revoke');
    assert.equal(session.provider.jwks_uri, protocol + 'certs');
    return session;
  } finally {
    if (done) {
      const [status] = await done;
      assert.equal(status, 0);
    }
  }
}

async function post(endpoint, values) {
  return fetch(protocol + endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({ client_id: clientId, ...values }),
  });
}

async function nextChange(desktop) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const timeout = setTimeout(() => reject(new Error('session_timeout')), 15000);
  desktop.watch(resolve);
  try { return await promise; }
  finally { clearTimeout(timeout); desktop.detach(); }
}

let http, https, api, client, stream, files;
const origin = 'https://127.0.0.1:10057';
async function serve(metadata,profile) {
  const { loadWorkbench } = await import('../workbench-runtime.ts');
  const { createControlPlane } = await import('../discovery.ts');
  if (process.env.HARNIQO_TEST_EXTERNAL_FILES === '1') {
    const { qualifyDownload } = await import('./qualify-download.mjs');
    files = await qualifyDownload(site);
  }
  api = await loadWorkbench(metadata, site + '/workbench.json', site + '/control.database-url', files?.path);
  const tls = { key: await readFile(process.env.HARNIQO_TEST_KEY_FILE), cert: await readFile(process.env.HARNIQO_TEST_CERT) };
  http = createControlPlane(metadata, null);
  https = createControlPlane(metadata, tls, api);
  if (receiptApp) {
    const { disconnectReceipt } = await import('./qualify-receipt.mjs');
    disconnectReceipt(https, observed, api.platform, admin, profile);
  }
  await http.listen({ host: '127.0.0.1', port: 10056 });
  await https.listen({ host: '127.0.0.1', port: 10057 });
  for (const url of ['http://127.0.0.1:10056', origin]) {
    const response = await fetch(url + '/v1/auth/discovery', { redirect: 'error' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), metadata);
  }
  const blocked = await fetch('http://127.0.0.1:10056/v1/workbench/deployments', { redirect: 'error' });
  assert.equal(blocked.status, 404);
  await blocked.body.cancel();
  console.log('PASS external site published the registered issuer and client on HTTP and HTTPS');
}

// Cut a real HTTPS subscription immediately after the accepted event. No
// worker runs here, so recovery must not depend on another state transition.
function interruptSubscription() {
  const cursors = [];
  return {
    cursors,
    async open(url, init) {
      cursors.push(new Headers(init.headers).get('last-event-id'));
      const response = await fetch(url, { ...init, signal: AbortSignal.any([init.signal, AbortSignal.timeout(6000)]) });
      if (cursors.length > 1) return response;
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      let wire = '';
      try {
        while (!wire.includes('id: 1\n') || !wire.endsWith('\n\n')) {
          const part = await reader.read();
          assert.ok(!part.done && wire.length < 65536);
          wire += Buffer.from(part.value).toString('latin1');
        }
      } finally { await reader.cancel(); }
      return new Response(Buffer.from(wire, 'latin1'), { headers: response.headers });
    },
  };
}

let step = 'isolated schema';
async function qualify() {
  assert.ok(database.password && process.env.HARNIQO_TEST_SHORT_SESSION === '1');
  const metadata = JSON.parse(await readFile(process.env.HARNIQO_TEST_DISCOVERY_FILE, 'utf8'));
  assert.equal(metadata.issuer, issuer);
  assert.equal(metadata.client_id, clientId);
  await admin.connect();
  if (external) {
    step = 'external site launch';
    const published = JSON.parse(await readFile(site + '/discovery.json', 'utf8'));
    assert.deepEqual(published, metadata);
    // No worker is started. This disposable target exercises intake and
    // revocation on an accepted command without executing a model.
    const { seedDatabase, validateSeed } = await import('../../../deploy/workbench/bootstrap.mjs');
    const seed = JSON.parse(await readFile(site + '/seed.json', 'utf8'));
    seed.profile = JSON.parse(await readFile(site + '/profile.json', 'utf8'));
    validateSeed(seed);
    await serve(published,seed.profile);
    await seedDatabase(admin, seed);
    const { registerFixture } = await import('../workbench-store/runtime-catalog.integration.ts');
    const { organizationId, projectId, sessionId, deploymentRevisionId, harnessReleaseId } = seed.profile;
    const owner = new URL((await readFile(site + '/migrator.database-url', 'utf8')).trim());
    const release = await registerFixture(owner, { harness_release_id: harnessReleaseId, adapter_release_id: randomUUID(),
      image_digest: 'sha256:' + 'b'.repeat(64) }, 'dedicated', [organizationId, projectId, sessionId, deploymentRevisionId]);
    await admin.query(`UPDATE harniqo.hermes_execution_bindings SET ready_until=now()+interval '60 seconds'
      WHERE runtime_instance_id=$1`, [seed.profile.runtimeInstanceId]);
    if (files) await admin.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=$1', [sessionId]);
    if (receiptApp) {
      step = 'installed receipt recovery';
      const { qualifyReceipt } = await import('./qualify-receipt.mjs');
      let targets;
      if (process.env.HARNIQO_TEST_RECEIPT_MODE === '--installed-matrix') {
        step = 'installed experiment matrix';
        const { prepareMatrix } = await import('./qualify-matrix.mjs');
        targets = await prepareMatrix(admin, owner, seed, release);
      }
      return qualifyReceipt(admin, seed.profile, observed, browser, receiptApp, targets);
    }
  } else {
    await admin.query('CREATE ROLE harniqo_control NOLOGIN NOSUPERUSER NOBYPASSRLS');
    for (const file of ['../workbench-store/001-first-run.sql', './002-external-identities.sql']) {
      await admin.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
  }
  assert.equal((await sql`SELECT current_user AS role`.execute(db)).rows[0].role, 'harniqo_control');

  step = 'PKCE and workbench authorization';
  const initial = await login(metadata);
  const { organizationId, projectId, principalId } = external
    ? JSON.parse(await readFile(site + '/profile.json', 'utf8'))
    : { organizationId: randomUUID(), principalId: randomUUID() };
  const authenticate = external ? api.authenticate : createWorkbenchAccess(db, {
    organizationId, issuer, jwksUri: initial.provider.jwks_uri, audience: 'harniqo-workbench',
    desktopClientId: metadata.client_id, algorithm: 'RS256', accessTokenProfile: 'keycloak',
  });
  if (!external) await admin.query('INSERT INTO harniqo.external_identities VALUES ($1,$2,$3,$4,true)',
    [issuer, initial.account.subject, organizationId, principalId]);
  const bearer = session => 'Bearer ' + session.accessToken;
  assert.equal((await authenticate(bearer(initial))).principalId, principalId);
  console.log('PASS PKCE, real JWKS, workbench audience and PostgreSQL identity');

  step = 'automatic rotation';
  const hints = [];
  const desktop = new DesktopLogin(initial, metadata, async (url, init) => {
    const response = await fetch(url, init);
    if (String(url) === protocol + 'revoke' && response.ok) {
      hints.push(new URLSearchParams(init.body).get('token_type_hint'));
    }
    return response;
  });
  const account = await nextChange(desktop);
  const rotated = await desktop.current();
  assert.ok(account && account.subject === initial.account.subject && account.expiresAt > initial.expiresAt);
  assert.ok(rotated?.refreshToken && rotated.refreshToken !== initial.refreshToken && rotated.accessToken !== initial.accessToken);
  assert.equal((await authenticate(bearer(rotated))).principalId, principalId);
  console.log('PASS idle refresh rotated both tokens and preserved principal');

  let submission;
  if (external) {
    step = 'authorized HTTPS project directory';
    let replay;
    const interruption = files ? undefined : interruptSubscription();
    const transport = (url, init) => {
      if (interruption && url.pathname.endsWith('/stream')) return interruption.open(url, init);
      if (files && url.pathname.endsWith('/content') && (init.method ?? 'GET') === 'GET') return files.download(url, init);
      if (init.method === 'POST' && url.pathname.endsWith('/runs')) {
        assert.equal(url.origin, origin);
        replay = (fresh = false) => fetch(url, { ...init, signal: AbortSignal.timeout(3000),
          headers: fresh ? { ...init.headers, 'idempotency-key': randomUUID() } : init.headers });
      }
      return fetch(url, init);
    };
    client = new DesktopWorkbench(origin, rotated.accessToken, rotated.expiresAt, transport,
      { appVersion: api.platform.software_version, sourceCommit: api.platform.build_id }, undefined, desktop);
    const result = await client.listWorkbenchProjects(undefined);
    assert.deepEqual(result, { ok: true, projects: [organizationId + '/' + projectId], nextCursor: null });
    assert.deepEqual(await client.managementProjects(undefined), { ok: true, projects: [projectId], nextCursor: null });
    const page = await client.list();
    assert.ok(page.ok && page.deployments.length === 1);
    const target = page.deployments[0];
    const key = randomUUID();
    step = 'desktop command intake';
    const handles = files ? await files.choose(client, target.id) : [];
    const submit = () => client.start(target.id, 'External login admission check', key, handles, target.sessionId);
    const receipt = await submit();
    assert.ok(receipt.ok);
    assert.equal((await submit()).run.id, receipt.run.id);
    const repeated = await replay();
    assert.equal(repeated.status, 202);
    assert.equal((await repeated.json()).run_id, receipt.run.id);
    if (interruption) {
      step = 'idle subscription recovery';
      const reader = randomUUID();
      const read = () => client.follow(receipt.run.id, reader);
      const accepted = await read();
      assert.partialDeepStrictEqual(accepted, { ok: true, run: { state: 'accepted' } });
      assert.deepEqual(await read(), { ok: false, error: 'business_unavailable' });
      const resumed = performance.now();
      assert.deepEqual(await read(), accepted);
      assert.deepEqual(interruption.cursors, ['0', '1']);
      client.unfollow(reader);
      console.log('PASS idle subscription recovered at cursor 1 after ' + Math.ceil(performance.now() - resumed) + ' ms without another event');
    }
    step = 'active HTTPS subscription';
    const { openEventProbe } = await import('../workbench-stream.integration.ts');
    const streamUrl = origin + '/v1/organizations/' + organizationId + '/projects/' + projectId + '/runs/' + receipt.run.id + '/stream';
    stream = await openEventProbe(streamUrl, rotated.accessToken);
    assert.equal((await stream.event()).seq, 1);
    submission = { submit, replay, streamUrl };
    step = 'authorized input download';
    await files?.begin(client, receipt.run.id);
    console.log('PASS one accepted command, same receipt on replay, first stream event (no worker)');
    console.log('PASS desktop handshake and authorized project via HTTPS after rotation');
  }

  step = 'permission withdrawal';
  const withdrawn = performance.now();
  const change = await admin.query('UPDATE harniqo.external_identities SET enabled=false WHERE principal_id=$1', [principalId]);
  assert.equal(change.rowCount, 1);
  for (const phase of [undefined, 'recheck']) {
    await assert.rejects(authenticate(bearer(rotated), phase), { code: 'FORBIDDEN' });
  }
  if (external) {
    const { submit, replay, streamUrl } = submission;
    assert.equal((await client.listWorkbenchProjects(undefined)).error, 'access_denied');
    assert.equal((await client.managementProjects(undefined)).error, 'access_denied');
    assert.equal((await client.list()).error, 'access_denied');
    assert.equal((await submit()).error, 'access_denied');
    for (const fresh of [false, true]) {
      const rejected = await replay(fresh);
      assert.equal(rejected.status, 403);
      await rejected.body.cancel();
    }
    const reconnect = await fetch(streamUrl, { headers: { authorization: bearer(rotated), 'last-event-id': '1' },
      redirect: 'error', signal: AbortSignal.timeout(3000) });
    assert.equal(reconnect.status, 403);
    await reconnect.body.cancel();
    await stream.expectClosed();
    await files?.verify(withdrawn, rotated.accessToken);
    const elapsed = Math.ceil(performance.now() - withdrawn);
    assert.ok(elapsed < 5000 && Date.now() < rotated.expiresAt);
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM harniqo.runs')).rows[0].count, 1);
    console.log('PASS denied project, deployment, new command, command replay and resubscription, active stream closed within ' + elapsed + ' ms');
  }
  console.log('PASS live mapping withdrawal refused admission and recheck before token expiry');

  step = 'desktop logout';
  assert.equal(await desktop.logout(), 'revoked');
  assert.deepEqual(hints.sort(), ['access_token', 'refresh_token']);
  assert.ok(!await desktop.current());
  const denied = await post('token', { grant_type: 'refresh_token', refresh_token: rotated.refreshToken });
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error, 'invalid_grant');
  console.log('PASS logout revoked credentials, renewal rejected by issuer');

  step = 'independent provider revocation';
  const second = await login(metadata);
  await admin.query('UPDATE harniqo.external_identities SET enabled=true WHERE principal_id=$1', [principalId]);
  assert.equal((await authenticate(bearer(second))).principalId, principalId);
  let refreshStatus;
  const idle = new DesktopLogin(second, metadata, async (url, init) => {
    const response = await fetch(url, init);
    if (String(url) === protocol + 'token') refreshStatus = response.status;
    return response;
  });
  let requests = 0;
  const workbench = new DesktopWorkbench('https://127.0.0.1:10057', second.accessToken, second.expiresAt,
    async () => { requests++; throw new Error('unexpected traffic'); },
    { appVersion: '0.1.0', sourceCommit: '0'.repeat(40) }, undefined, idle);
  const revoked = await post('revoke', { token_type_hint: 'refresh_token', token: second.refreshToken });
  assert.equal(revoked.status, 200);
  assert.equal(await nextChange(idle), undefined);
  assert.equal(refreshStatus, 400);
  for (let i = 0; i < 2; i++) assert.equal((await workbench.list()).error, 'sign_in_required');
  assert.equal(requests, 0);
  workbench.close();
  console.log('PASS external revocation ended idle desktop session, no further directory traffic');

  step = 'natural expiry';
  await delay(Math.max(0, initial.expiresAt + 5500 - Date.now()));
  await assert.rejects(authenticate(bearer(initial)), { code: 'UNAUTHENTICATED' });
  console.log('PASS expired access rejected after verifier clock tolerance');
}

try {
  await qualify();
} catch (error) {
  // No provider payloads, tokens, subject identifiers or database URLs in evidence.
  const line = error.stack?.match(/qualify-(?:session|download|receipt|matrix)[.]mjs:\d+/)?.[0];
  console.error('FAIL ' + step + ' at line ' + (line ?? 'unknown'));
  process.exitCode = 1;
} finally {
  await stream?.close().catch(() => {});
  client?.close();
  await http?.close();
  await https?.close();
  files?.close();
  await api?.close();
  await db.destroy();
  await admin.end();
}
