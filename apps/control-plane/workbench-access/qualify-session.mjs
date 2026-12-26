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

const issuer = 'https://127.0.0.1:10055/realms/harniqo';
const protocol = issuer + '/protocol/openid-connect/';
const browser = fileURLToPath(new URL('../../../deploy/identity/test-browser.mjs', import.meta.url));
const database = { host: '127.0.0.1', port: 10083, database: 'harniqo_session_test',
  user: 'postgres', password: process.env.HARNIQO_TEST_SESSION_PASSWORD, connectionTimeoutMillis: 3000 };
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
      const child = spawn(process.execPath, [browser, url], { stdio: 'ignore', timeout: 20000 });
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
    body: new URLSearchParams({ client_id: 'harniqo-desktop', ...values }),
  });
}

async function nextChange(desktop) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const timeout = setTimeout(() => reject(new Error('session_timeout')), 15000);
  desktop.watch(resolve);
  try { return await promise; }
  finally { clearTimeout(timeout); desktop.detach(); }
}

let step = 'isolated schema';
try {
  assert.ok(database.password && process.env.HARNIQO_TEST_SHORT_SESSION === '1');
  const metadata = JSON.parse(await readFile(process.env.HARNIQO_TEST_DISCOVERY_FILE, 'utf8'));
  assert.equal(metadata.issuer, issuer);
  assert.equal(metadata.client_id, 'harniqo-desktop');
  await admin.connect();
  await admin.query('CREATE ROLE harniqo_control NOLOGIN NOSUPERUSER NOBYPASSRLS');
  for (const file of ['../workbench-store/001-first-run.sql', './002-external-identities.sql']) {
    await admin.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  assert.equal((await sql`SELECT current_user AS role`.execute(db)).rows[0].role, 'harniqo_control');

  step = 'PKCE and workbench authorization';
  const initial = await login(metadata);
  const organizationId = randomUUID(), principalId = randomUUID();
  const authenticate = createWorkbenchAccess(db, {
    organizationId, issuer, jwksUri: initial.provider.jwks_uri, audience: 'harniqo-workbench',
    desktopClientId: metadata.client_id, algorithm: 'RS256', accessTokenProfile: 'keycloak',
  });
  await admin.query('INSERT INTO harniqo.external_identities VALUES ($1,$2,$3,$4,true)',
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

  step = 'permission withdrawal';
  await admin.query('UPDATE harniqo.external_identities SET enabled=false WHERE principal_id=$1', [principalId]);
  for (const phase of [undefined, 'recheck']) {
    await assert.rejects(authenticate(bearer(rotated), phase), { code: 'FORBIDDEN' });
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
} catch (error) {
  // No provider payloads, tokens, subject identifiers or database URLs in evidence.
  const line = error.stack?.match(/qualify-session[.]mjs:(\d+)/)?.[1];
  console.error('FAIL ' + step + ' at line ' + (line ?? 'unknown'));
  process.exitCode = 1;
} finally {
  await db.destroy();
  await admin.end();
}
