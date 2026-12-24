import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadS3ObjectStore, ObjectStoreError } from './object-store.ts';

const key = `harniqo/${randomUUID()}/${randomUUID()}/${randomUUID()}/${randomUUID()}`;
const credentials = { region: 'test-region-1', bucket: 'test-assets', accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key', sessionToken: 'test-session-token' };
const sha = (body: Uint8Array | string) => createHash('sha256').update(body).digest('hex');
const alive = () => new AbortController().signal;
async function* chunks(body: Buffer) { for (let offset = 0; offset < body.length; offset += 8192) yield body.subarray(offset, offset + 8192); }
async function collect(body: AsyncIterable<Uint8Array>) {
  const result: Uint8Array[] = [];
  for await (const chunk of body) result.push(chunk);
  return Buffer.concat(result);
}
async function fixture(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'harniqo-s3-'));
  const server = createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    Promise.resolve(handler(req, res)).catch(() => res.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const config = { ...credentials, endpoint: `http://127.0.0.1:${address.port}` };
  const path = join(directory, 's3.json');
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  const store = await loadS3ObjectStore(path);
  return { store, path, config, directory, async close() {
    store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  } };
}

// Independently recompute SigV4 from actual HTTP headers and payload, not SDK mocks.
function verifySignature(request: IncomingMessage, body: Buffer) {
  const auth = request.headers.authorization ?? '';
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
  assert(match, 'authenticated SigV4 request');
  assert.equal(match[1], credentials.accessKeyId);
  const scope = match[2]!;
  const signed = match[3]!;
  assert.equal(request.headers['x-amz-security-token'], credentials.sessionToken);
  const date = request.headers['x-amz-date'];
  assert.equal(typeof date, 'string');
  const url = new URL(request.url!, 'http://test.invalid');
  const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  const query = [...url.searchParams.entries()].sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv))
    .map(([name, value]) => `${encode(name)}=${encode(value)}`).join('&');
  const headers = signed.split(';').map((name) => `${name}:${String(request.headers[name]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const contentHash = String(request.headers['x-amz-content-sha256']);
  assert.equal(contentHash, sha(body));
  const canonical = [request.method, url.pathname, query, headers, signed, contentHash].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha(canonical)].join('\n');
  const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();
  let signingKey: Buffer = Buffer.from(`AWS4${credentials.secretAccessKey}`);
  for (const component of scope.split('/')) signingKey = hmac(signingKey, component);
  assert.equal(match[4], createHmac('sha256', signingKey).update(toSign).digest('hex'));
}

test('S3 HTTP wire: signed immutable binary put, streamed get, empty object and delete', async (t) => {
  const objects = new Map<string, Buffer>();
  const failures: unknown[] = [];
  const methods: string[] = [];
  const f = await fixture(async (req, res) => {
    try {
      const body = await collect(req);
      verifySignature(req, body);
      methods.push(req.method!);
      const path = new URL(req.url!, 'http://test.invalid').pathname;
      assert.match(path, /^\/test-assets\/harniqo\//);
      if (req.method === 'PUT') {
        assert.equal(req.headers['if-none-match'], '*');
        assert.equal(req.headers['content-length'], String(body.length));
        assert.equal(req.headers['x-amz-checksum-sha256'], Buffer.from(sha(body), 'hex').toString('base64'));
        assert.equal(req.headers['x-amz-meta-sha256'], sha(body));
        objects.set(path, body);
        res.end();
      } else if (req.method === 'GET') {
        const stored = objects.get(path)!;
        res.setHeader('Content-Length', stored.length);
        res.end(stored);
      } else { objects.delete(path); res.statusCode = 204; res.end(); }
    } catch (error) { failures.push(error); res.statusCode = 500; res.end(); }
  });
  t.after(() => f.close());
  for (const body of [Buffer.from(Array.from({ length: 262145 }, (_, i) => i % 256)), Buffer.alloc(0)]) {
    const objectKey = `${key.slice(0, key.lastIndexOf('/') + 1)}${randomUUID()}`;
    await f.store.put(objectKey, chunks(body), body.length, sha(body), alive());
    assert.deepEqual(await collect(await f.store.get(objectKey, alive())), body);
    await f.store.remove(objectKey, alive());
  }
  assert.deepEqual(failures, []);
  assert.deepEqual(methods, ['PUT', 'GET', 'DELETE', 'PUT', 'GET', 'DELETE']);
  assert.equal(objects.size, 0);
});

test('S3 rejects unsafe configuration and arbitrary keys before network access', async (t) => {
  let requests = 0;
  const f = await fixture((_req, res) => { requests++; res.end(); });
  t.after(() => f.close());
  for (const endpoint of ['file:///etc/passwd', 'https://user:password@example.test', 'https://example.test/path', 'https://example.test?redirect=1']) {
    await writeFile(f.path, JSON.stringify({ ...f.config, endpoint }));
    await assert.rejects(loadS3ObjectStore(f.path), { code: 'invalid_configuration' });
  }
  await writeFile(f.path, JSON.stringify({ ...f.config, unknown: 'value' }));
  await assert.rejects(loadS3ObjectStore(f.path), { code: 'invalid_configuration' });
  await writeFile(f.path, JSON.stringify({ ...f.config, secretAccessKey: '' }));
  await assert.rejects(loadS3ObjectStore(f.path), { code: 'invalid_configuration' });
  await writeFile(f.path, JSON.stringify(f.config));
  const link = join(f.directory, 'link.json');
  await symlink(f.path, link);
  await assert.rejects(loadS3ObjectStore(link), { code: 'invalid_configuration' });
  if (process.platform !== 'win32') {
    await chmod(f.path, 0o644);
    await assert.rejects(loadS3ObjectStore(f.path), { code: 'invalid_configuration' });
  }
  await assert.rejects(loadS3ObjectStore('relative.json'), { code: 'invalid_configuration' });
  for (const invalid of ['../../etc/passwd', `${key}/original-name.txt`, key.toUpperCase(), 'harniqo/user/file']) {
    await assert.rejects(f.store.get(invalid, alive()), { code: 'invalid_object' });
    await assert.rejects(f.store.remove(invalid, alive()), { code: 'invalid_object' });
    await assert.rejects(f.store.put(invalid, chunks(Buffer.alloc(0)), 0, sha(''), alive()), { code: 'invalid_object' });
  }
  assert.equal(requests, 0);
});

test('S3 provider failures are sanitized; redirects and streaming retries are disabled', async (t) => {
  let status = 307;
  let requests = 0;
  const f = await fixture(async (req, res) => {
    requests++;
    await collect(req);
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Location', `${f.config.endpoint}/should-never-follow`);
    res.setHeader('x-amz-bucket-region', 'different-region');
    res.end(`<Error><Code>SecretLeak</Code><Message>${credentials.secretAccessKey}</Message></Error>`);
  });
  t.after(() => f.close());
  for (const [httpStatus, code] of [[307, 'unavailable'], [500, 'unavailable'], [404, 'not_found'], [412, 'conflict']] as const) {
    status = httpStatus;
    await assert.rejects(f.store.get(key, alive()), (error: unknown) => {
      assert(error instanceof ObjectStoreError);
      assert.equal(error.code, code);
      assert(!String(error.stack).includes(credentials.secretAccessKey));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  status = 500;
  await assert.rejects(f.store.put(key, chunks(Buffer.from('hello')), 5, sha('hello'), alive()), { code: 'unavailable' });
  assert.equal(requests, 5);
});

test('S3 abort cancels before headers, active response body and close cancels unconsumed body', async (t) => {
  const observed = Promise.withResolvers<void>();
  let response: ServerResponse | undefined;
  const f = await fixture((_req, res) => { response = res; observed.resolve(); });
  t.after(() => f.close());
  const controller = new AbortController();
  const pending = f.store.get(key, controller.signal);
  await observed.promise;
  controller.abort();
  await assert.rejects(pending, { code: 'aborted' });

  const second = Promise.withResolvers<ServerResponse>();
  const responses: ServerResponse[] = [];
  const g = await fixture((_req, res) => { responses.push(res); res.write('first'); second.resolve(res); });
  t.after(() => g.close());
  const active = new AbortController();
  const body = await g.store.get(key, active.signal);
  const res = await second.promise;
  const disconnected = once(res, 'close');
  const iterator = body[Symbol.asyncIterator]();
  assert.equal(Buffer.from((await iterator.next()).value!).toString(), 'first');
  active.abort();
  await assert.rejects(iterator.next(), { code: 'aborted' });
  await disconnected;
  assert(response);
  const unused = await g.store.get(key, alive());
  const returned = once(responses.at(-1)!, 'close');
  await unused[Symbol.asyncIterator]().return?.();
  await returned;
  const unconsumed = await g.store.get(key, alive());
  g.store.close();
  await assert.rejects(collect(unconsumed), { code: 'aborted' });
  await assert.rejects(g.store.get(key, alive()), { code: 'unavailable' });
});

test('S3 rejects incomplete, excessive or digest-mismatched upload streams', async (t) => {
  const f = await fixture(async (req, res) => { await collect(req); res.end(); });
  t.after(() => f.close());
  const data = Buffer.from('hello');
  for (const [size, digest] of [[6, sha(data)], [4, sha(data)], [5, sha('wrong')]] as const) {
    await assert.rejects(f.store.put(key, chunks(data), size, digest, alive()), { code: 'invalid_object' });
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.store.put(key, chunks(data), 5, sha(data), controller.signal), { code: 'aborted' });
});

test('S3 total deadline remains active after response headers resolve', async (t) => {
  const f = await fixture((_req, res) => { res.write('first'); });
  t.after(() => f.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const iterator = (await f.store.get(key, alive()))[Symbol.asyncIterator]();
  assert.equal(Buffer.from((await iterator.next()).value!).toString(), 'first');
  t.mock.timers.tick(10 * 60_000);
  await assert.rejects(iterator.next(), { code: 'aborted' });
});
