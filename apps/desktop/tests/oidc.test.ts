import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { get } from 'node:http';
import { test } from 'node:test';
import { DesktopLogin } from '../src/main/login-session.js';
import { browserAuthorization, signIn } from '../src/main/oidc.js';

const issuer = 'https://identity.example.invalid/realms/harniqo';
const clientId = 'harniqo-desktop';

function visitCallback(url: URL): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const request = get(url, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
      response.once('error', reject);
    });
    request.once('error', reject);
    request.setTimeout(2000, () => request.destroy(new Error('callback timed out')));
  });
}

const loginCases = [
  { name: 'wrong state is rejected, signed refresh succeeds and a changed subject is denied', signatureValid: true },
  { name: 'an ID token with an invalid signature cannot sign in', signatureValid: false },
];

for (const { name, signatureValid } of loginCases) test(name, async t => {
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  let authorizationUrl: URL | undefined;
  let exchanged = 0;
  let refreshed = 0;
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + 300;

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    assert.equal(options?.redirect, 'manual');
    switch (String(input)) {
      case issuer + '/.well-known/openid-configuration':
        return Response.json({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/jwks',
          id_token_signing_alg_values_supported: ['ES256'],
        });
      case issuer + '/jwks':
        return Response.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'ES256' }] });
      case issuer + '/token': {
        assert(authorizationUrl);
        assert.equal(options?.method, 'POST');
        assert(options?.body instanceof URLSearchParams);
        if (options.body.get('grant_type') === 'refresh_token') {
          assert.equal(options.body.get('refresh_token'),'initial');
          refreshed++;
        } else {
          assert.equal(options.body.get('code'), 'correct-code');
          assert.equal(options.body.get('client_id'), clientId);
          assert.equal(options.body.get('redirect_uri'), authorizationUrl.searchParams.get('redirect_uri'));
          const challenge = createHash('sha256').update(options.body.get('code_verifier') ?? '').digest('base64url');
          assert.equal(challenge, authorizationUrl.searchParams.get('code_challenge'));
          exchanged++;
        }
        const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'fixture' })).toString('base64url');
        const claims = Buffer.from(JSON.stringify({
          iss: issuer, aud: clientId, sub: refreshed > 1 ? 'other' : 'account-42', name: '测试账号',
          iat: issuedAt, exp: expiresAt, nonce: authorizationUrl.searchParams.get('nonce'),
        })).toString('base64url');
        const signature = sign('sha256', Buffer.from(header + '.' + claims), {
          key: keys.privateKey, dsaEncoding: 'ieee-p1363',
        });
        if (!signatureValid) signature[0] = signature[0]! ^ 1;
        return Response.json({
          access_token: refreshed ? 'new-token' : 'access-token', token_type: 'Bearer', refresh_token:'initial',
          id_token: header + '.' + claims + '.' + signature.toString('base64url'),
        });
      }
      default:
        throw new Error('unexpected endpoint');
    }
  });

  const browse = async (url: string) => {
    authorizationUrl = new URL(url);
    assert.equal(authorizationUrl.origin + authorizationUrl.pathname, issuer + '/authorize');
    assert.equal(authorizationUrl.searchParams.get('code_challenge_method'), 'S256');
    assert(authorizationUrl.searchParams.get('nonce'));
    const redirect = new URL(authorizationUrl.searchParams.get('redirect_uri') ?? '');
    assert.equal(redirect.hostname, '127.0.0.1');
    assert.equal(redirect.protocol, 'http:');
    if (signatureValid) assert.equal(redirect.port, '10098');
    assert.equal(redirect.pathname, '/oauth/callback');
    redirect.searchParams.set('code', 'wrong-code');
    redirect.searchParams.set('state', 'wrong-state');
    assert.equal(await visitCallback(redirect), 400);
    assert.equal(exchanged, 0);
    redirect.searchParams.set('code', 'correct-code');
    redirect.searchParams.set('state', authorizationUrl.searchParams.get('state') ?? '');
    assert.equal(await visitCallback(redirect), 200);
  };
  let browserActivity: Promise<void> | undefined;
  const login = signIn({ issuer, client_id: clientId, required_scopes: ['openid', 'profile'] }, url => {
    browserActivity = browse(url);
    return browserActivity;
  }, AbortSignal.timeout(5000), fetch, signatureValid ? 10098 : 10099);

  if (signatureValid) {
    const session = await login;
    assert.deepEqual(session.account, { issuer, subject: 'account-42', displayName: '测试账号', expiresAt: expiresAt * 1000 });
    assert.equal(session.accessToken, 'access-token');
    assert.equal(session.expiresAt, expiresAt * 1000);
    const rotate = () => new DesktopLogin({...session, expiresAt: 0}, {issuer, client_id:clientId, required_scopes:['openid']},fetch).current();
    assert.equal((await rotate())?.accessToken,'new-token');
    assert.equal(await rotate(),undefined);
    assert.equal(refreshed,2);
  } else {
    await assert.rejects(login, { code: 'oidc_token_rejected' });
  }
  await browserActivity;
  assert.equal(exchanged, 1);
});

test('a reused loopback port refuses a previous login callback without consuming the new attempt', async () => {
  let prior: URL | undefined;
  for (const code of ['first-code', 'second-code']) {
    let activity: Promise<void> | undefined;
    const browse = async (raw: string) => {
      const auth = new URL(raw);
      const redirect = new URL(auth.searchParams.get('redirect_uri')!);
      redirect.searchParams.set('state', auth.searchParams.get('state')!);
      redirect.searchParams.set('code', code);
      if (prior) {
        assert.equal(prior.origin, redirect.origin);
        assert.equal(await visitCallback(prior), 400);
      }
      assert.equal(await visitCallback(redirect), 200);
      prior = redirect;
    };
    const result = await browserAuthorization({issuer}, {client_id: clientId}, new URL(issuer + '/authorize'),
      url => activity = browse(url), AbortSignal.timeout(5000), '/oauth/callback', 10098);
    await activity;
    assert.equal(result.parameters.get('code'), code);
  }
});
