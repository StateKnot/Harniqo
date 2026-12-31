import assert from 'node:assert/strict';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { memberToken, revokeMemberTokens, storeMemberCode } from './mcp-oauth.ts';
import { mcpDigest } from './mcp.ts';
import { after, before, test } from 'node:test';
import { createServer, request as httpsRequest } from 'node:https';
import { mkdtemp, readFile, realpath, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Writable } from 'node:stream';
import type { Duplex } from 'node:stream';
import type { IncomingHttpHeaders } from 'node:http';
import { UpstreamTransport, EgressTransportError } from './transport.ts';
import { completionCeiling, listenGuestEgress } from './guest-ingress.ts';
import type { GuestIngressOptions } from './guest-ingress.ts';
import { AddressPolicy, canonicalAddress, PolicyError } from './policy.ts';
import type { Destination, Limits, Route, ExchangeRequest, TransportOptions } from './types.ts';

let folder: string;
let ca: Buffer;
let keyBytes: Buffer;
const port = 10040;
let serviceReads=0;
let serviceKey='test-only';
let serviceAccess:{scope:string;digest:string;binding:string;singleUse?:string};
function serviceGrant(route:{organization_id:string;project_id:string;endpoint_ref:string;secret_ref:string;secret_version:number}) {
  const hash=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
  const fingerprint=hash(new X509Certificate(ca).raw);
  const scope='secret/data/harniqo/mcp-services/'+[route.organization_id,route.project_id,route.endpoint_ref,
    route.secret_ref,route.secret_version].join('/');
  const binding=hash(scope+'/'+fingerprint);
  serviceAccess={scope,digest:mcpDigest(route),binding};
  return {kind:'harniqo.openbao.mcp-service.v1',fingerprint,binding,ca:ca.toString(),origin:'https://localhost:'+port};
}
const secretVersions = new Map<string,{version:number;value:any}>();
const personalPolicy=()=>({client_id:'desktop',authorization_endpoint:'https://localhost:'+port+'/authorize',
  revocation_endpoint:'https://localhost:'+port+'/revoke',token_endpoint:'https://localhost:'+port+'/token',scopes:['reports.read'],ca:ca.toString(),private_addresses:['127.0.0.1','::1']});
const sockets = new Set<Duplex>();
const seen: { method: string | undefined; path: string | undefined; body: Buffer; headers: IncomingHttpHeaders; socket: Duplex }[] = [];
let server: ReturnType<typeof createServer>;
const operations: Route['operations'] = ['/ok', '/error', '/sse', '/echo-header', '/echo-body', '/echo-encoded', '/redirect', '/large', '/chunked-large', '/idle', '/stream-idle', '/upgrade']
  .flatMap(path => [{ method: 'GET' as const, path }, { method: 'POST' as const, path }]);

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'harniqo-egress-tls-'));
  await chmod(folder, 0o700);
  const key = join(folder, 'key.pem'); const cert = join(folder, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  await chmod(key, 0o600); await chmod(cert, 0o600);
  ca = await readFile(cert);
  keyBytes = await readFile(key);
  await writeFile(join(folder,'gateway.pem'),ca,{mode:0o600});
  await writeFile(join(folder,'gateway.key'),keyBytes,{mode:0o600});
  server = createServer({ key: keyBytes, cert: ca }, (request, response) => {
    const parts: Buffer[] = [];
    request.on('data', chunk => parts.push(Buffer.from(chunk)));
    request.on('end', () => {
      if (request.url==='/v1/auth/harniqo-gateway/login') {
        assert.equal(JSON.parse(Buffer.concat(parts).toString()).name,serviceAccess.binding);
        serviceAccess.singleUse=randomUUID();
        response.setHeader('content-type','application/json');
        response.end(JSON.stringify({auth:{client_token:serviceAccess.singleUse,lease_duration:60,
          policies:['harniqo-mcp-service-'+createHash('sha256').update(serviceAccess.scope).digest('hex')]}}));
        return;
      }
      if (request.url?.startsWith('/v1/secret/data/harniqo/mcp-services/')) {
        assert.equal(request.method,'GET');
        assert.equal(request.url,'/v1/'+serviceAccess.scope);
        assert.ok(serviceAccess.singleUse);
        assert.equal(request.headers.authorization,'Bearer '+serviceAccess.singleUse);
        delete serviceAccess.singleUse;
        serviceReads++;
        response.setHeader('content-type','application/json');
        response.end(JSON.stringify({data:{metadata:{version:1},data:{route_sha256:serviceAccess.digest,key:serviceKey}}}));
        return;
      }
      seen.push({ method: request.method, path: request.url, body: Buffer.concat(parts), headers: request.headers, socket: request.socket });
      if (request.url?.startsWith('/v1/secret/data/harniqo/mcp/')) {
        if(request.headers.authorization!=='Bearer store-only'){response.writeHead(403);response.end();return;}
        const previous=secretVersions.get(request.url);
        response.setHeader('content-type','application/json');
        if(request.method==='GET'){
          response.end(JSON.stringify({data:{data:previous?.value,metadata:{version:previous?.version}}}));return;
        }
        const {options,data}=JSON.parse(Buffer.concat(parts).toString());
        if(options.cas!==(previous?.version??0)){response.writeHead(400);response.end('{}');return;}
        const version=options.cas+1;
        secretVersions.set(request.url,{version,value:data});
        response.end(JSON.stringify({data:{version}}));return;
      }
      if(request.url==='/revoke') {
        response.writeHead(200);response.end();return;
      }
      if(request.url==='/token'){
        const form=new URLSearchParams(Buffer.concat(parts).toString());
        const refresh=form.get('refresh_token');
        if(refresh==='revoked'){response.writeHead(400);response.end('{}');return;}
        response.setHeader('content-type','application/json');
        response.end(JSON.stringify({access_token:refresh ? 'renewed-only' : 'member-only',token_type:'Bearer',
          refresh_token:refresh ? 'rotated' : 'renew-me',scope:form.get('code')==='extra' ? 'reports.read admin' : 'reports.read',
          expires_in:3600}));return;
      }
      if (request.url === '/mcp') {
        const message = JSON.parse(Buffer.concat(parts).toString('utf8'));
        const reply = (result: object) => JSON.stringify({ jsonrpc:'2.0', id:message.id, result });
        if (!['Bearer test-only','Bearer renewed-only'].includes(request.headers.authorization??'')) { response.writeHead(401); response.end(); return; }
        if (message.method === 'initialize') {
          response.writeHead(200, { 'content-type':'application/json', 'mcp-session-id':'local-session' });
          response.end(reply({ serverInfo:{name:'reports',version:'1.0.0'},protocolVersion:'2025-11-25',capabilities:{tools:{}} }));
        } else if (message.method === 'notifications/initialized') {
          response.writeHead(202); response.end();
        } else if (message.method === 'tools/list') {
          const tool = { name:message.params.cursor ? 'lookup' : 'export', description:'private tool text',inputSchema:{type:'object'} };
          response.writeHead(200, { 'content-type':'text/event-stream; charset=utf-8' });
          response.end('event: message\r\ndata: ' + reply({ tools:[tool], ...(!message.params.cursor && {nextCursor:'more'}) }) + '\r\n\r\n');
        } else if (message.method==='tools/call') {
          if (message.params.arguments.drop) { response.destroy(); return; }
          response.writeHead(200,{'content-type':'application/json'});
          response.end(reply({content:[{type:'text',text:'found'}],_meta:{private:'ignored'}}));
        } else { response.writeHead(400); response.end(); }
        return;
      }
      if (request.url?.startsWith('/echo-')) {
        const key=request.headers.authorization?.slice(7) ?? String(request.headers['x-api-key'] ?? request.headers['api-key']);
        if (request.url==='/echo-header') response.writeHead(401,{'x-debug-context':'input='+key});
        else if (request.url==='/echo-encoded') response.writeHead(200,{'content-encoding':'gzip'});
        else {
          response.writeHead(429,{'content-type':'application/json'});
          response.write('{"message":"upstream rejected '+key.slice(0,5));
          setTimeout(()=>response.end(key.slice(5)+'"}'),15);
          return;
        }
        response.end('hidden');
        return;
      }
      if (request.url === '/redirect') { response.writeHead(302, { location: 'https://elsewhere.invalid/ok' }); response.end('redirect'); }
      else if (request.url === '/error') {
        response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3',
          connection: 'keep-alive, x-hop', 'x-hop': 'removed', 'set-cookie': 'removed', 'x-api-key': 'removed' });
        response.end('{"error":"rate_limit"}');
      } else if (request.url === '/sse') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id':'private' });
        response.write('data: first\n\n');
        setTimeout(() => response.end('data: [DONE]\n\n'), 15);
      } else if (request.url === '/large') { response.writeHead(200, { 'content-length': '128' }); response.end('x'.repeat(128)); }
      else if (request.url === '/chunked-large') { response.writeHead(200); response.write('x'.repeat(64)); setTimeout(() => response.end('y'.repeat(64)), 10); }
      else if (request.url === '/idle') { /* Client must end this request by its deadline. */ }
      else if (request.url === '/stream-idle') { response.writeHead(200); response.write('first'); }
      else if (request.url === '/upgrade') { response.writeHead(101, { connection: 'Upgrade', upgrade: 'test' }); response.end(); }
      else { response.writeHead(200, { 'content-type': 'application/octet-stream' }); response.end(Buffer.concat(parts).length ? Buffer.concat(parts) : Buffer.from('ok')); }
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
});
after(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(folder, { recursive: true, force: true });
});

function route(changes: Partial<Route> = {}): Route {
  return { id: 'fixture', origin: 'https://localhost:' + port, operations, secretRef: 'provider/test',
    privateAddressExceptions: ['127.0.0.1', '::1'], ca, ...changes };
}
function transport(limits: Partial<Limits> = {}, options: Partial<TransportOptions> = {}): UpstreamTransport {
  return new UpstreamTransport({ routes: [route()], getSecret: async () => ({ authorization: 'Bearer fixture-only-value' }),
    limits: { idleTimeoutMs: 300, totalTimeoutMs: 2000, ...limits }, ...options });
}
function destination(delay = 0): Destination & { chunks: Buffer[]; status: number | null; headers: Record<string, string | string[]> } {
  const chunks: Buffer[] = [];
  const value = { chunks, status: null as number | null, headers: {} as Record<string, string | string[]>,
    body: new Writable({ write(chunk: Buffer, _encoding, callback) { chunks.push(Buffer.from(chunk)); setTimeout(callback, delay); } }),
    onHeaders(status: number, headers: Readonly<Record<string, string | string[]>>) { value.status = status; value.headers = { ...headers }; } };
  return value;
}
const input = (path = '/ok', body = Buffer.alloc(0)): ExchangeRequest => ({ routeId: 'fixture', method: 'POST', path, body, headers: { 'content-type': 'application/json' } });
async function errorCode(task: Promise<unknown>, code: string) {
  await assert.rejects(task, error => error instanceof EgressTransportError && error.code === code);
}
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 20));

test('real TLS preserves exact request/SSE bytes, hostname and fresh provider credentials', async () => {
  let version = 0;
  const client = transport({}, { getSecret: async () => ({ authorization: 'Bearer version-' + ++version }) });
  const first = destination(); const body = Buffer.from('{"model":"fixed","messages":[]}');
  const receipt = await client.exchange(input('/ok', body), first);
  assert.equal(receipt.outcome, 'completed'); assert.equal(receipt.requestExposure, 'may_have_been_sent');
  assert.deepEqual(Buffer.concat(first.chunks), body); assert.equal(first.status, 200);
  assert.equal(seen.at(-1)?.headers.authorization, 'Bearer version-1'); assert.equal(seen.at(-1)?.headers.host, 'localhost:' + port);
  const socket = seen.at(-1)?.socket;
  const second = destination(10); await client.exchange(input('/sse'), second);
  assert.equal(Buffer.concat(second.chunks).toString(), 'data: first\n\ndata: [DONE]\n\n');
  assert.equal(seen.at(-1)?.headers.authorization, 'Bearer version-2'); assert.notEqual(seen.at(-1)?.socket, socket);
  assert.equal(second.headers['mcp-session-id'], undefined);
  assert.equal(second.body.writableFinished, true);
});

test('upstream credentials cannot be echoed into downstream headers, split error streams or receipts', async () => {
  for (const header of ['authorization','x-api-key','api-key']) {
    const key='fixture-only-value';
    const client=transport({}, {getSecret:async()=>({[header]:header==='authorization'?'Bearer '+key:key})});
    for (const path of ['/echo-header','/echo-body','/echo-encoded']) {
      const sink=destination();
      await assert.rejects(client.exchange(input(path),sink),error=>{
        assert.ok(error instanceof EgressTransportError);
        assert.equal(error.code,path==='/echo-encoded'?'response_encoding_rejected':'response_credential_rejected');
        assert.ok(!JSON.stringify(error).includes(key));
        return true;
      });
      assert.ok(!JSON.stringify(sink.headers).includes(key));
      assert.ok(!Buffer.concat(sink.chunks).includes(key.slice(0,5)));
    }
    const safe=destination();
    const payload=Buffer.from('a harmless near match fixture-only-valu');
    await client.exchange(input('/ok',payload),safe);
    assert.deepEqual(Buffer.concat(safe.chunks),payload);
  }
});

test('request operation/body/header rejection happens before DNS or provider access', async () => {
  let calls = 0;
  const client = transport({ maxRequestBytes: 8 }, { resolve: async () => { calls++; return []; }, getSecret: async () => { calls++; return {}; } });
  for (const header of ['authorization', 'host', 'connection', 'proxy-authorization', 'mcp-session-id', 'mcp-protocol-version', 'x-unknown']) {
    await errorCode(client.exchange({ ...input(), headers: { [header]: 'not-forwarded' } }, destination()), 'request_header_rejected');
  }
  await errorCode(client.exchange(input('/ok', Buffer.alloc(9)), destination()), 'request_body_too_large');
  await errorCode(client.exchange(input('https://elsewhere.invalid/'), destination()), 'request_operation_invalid');
  await errorCode(client.exchange(input('/not-configured'), destination()), 'request_not_allowed');
  await assert.rejects(client.exchange({ ...input(), routeId: 'https://secret.invalid' }, destination()), error =>
    error instanceof EgressTransportError && error.code === 'route_unknown' && error.receipt.routeId === '');
  assert.equal(calls, 0);
});

test('mixed DNS answers, mapped IPv6 and deployment denials cannot be bypassed', async () => {
  const policy = new AddressPolicy([]);
  for (const address of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '100.64.0.1', '192.0.2.1', '198.18.0.1', '::1', 'fe80::1', 'fc00::1', '64:ff9b::a00:1', '2001:db8::1', '2002::1', '3fff::1']) {
    const value = canonicalAddress(address);
    assert.throws(() => policy.checkAll([value], new Set()), PolicyError);
  }
  assert.throws(() => canonicalAddress('::ffff:1.1.1.1'), PolicyError);
  assert.throws(() => canonicalAddress('fe80::1%lo0'), PolicyError);
  assert.throws(() => policy.exceptions(['169.254.169.254']), PolicyError);
  let secretCalls = 0;
  const client = transport({}, { routes: [route({ privateAddressExceptions: [] })],
    resolve: async () => [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }],
    getSecret: async () => { secretCalls++; return {}; } });
  await errorCode(client.exchange(input(), destination()), 'address_denied'); assert.equal(secretCalls, 0);
  assert.throws(() => transport({}, { deniedCidrs: ['127.0.0.0/8'] }), PolicyError);
  const blocked = new AddressPolicy(['2600:1234::/32']);
  assert.throws(() => blocked.checkAll([canonicalAddress('2600:1234::1')], new Set()), PolicyError);
});

test('TLS name and CA errors fail with no raw exception, URL or secret in receipts', async () => {
  const previous = seen.length;
  const wrongName = transport({}, { routes: [route({ origin: 'https://wrong.invalid:' + port })], resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
  await errorCode(wrongName.exchange(input(), destination()), 'upstream_failed');
  const { ca: _omitted, ...withoutCA } = route();
  const wrongCA = transport({}, { routes: [withoutCA] });
  await assert.rejects(wrongCA.exchange(input(), destination()), error => {
    assert.ok(error instanceof EgressTransportError);
    assert.equal(error.code, 'upstream_failed');
    assert.ok(!JSON.stringify(error).includes('fixture-only-value')); assert.ok(!JSON.stringify(error).includes('localhost'));
    return true;
  });
  assert.equal(seen.length, previous);
});

test('redirects and upgrades are refused; native provider errors remain transparent', async () => {
  const previous = seen.length; const client = transport();
  await errorCode(client.exchange(input('/redirect'), destination()), 'upstream_redirect_rejected');
  assert.equal(seen.length, previous + 1);
  await errorCode(client.exchange(input('/upgrade'), destination()), 'upstream_upgrade_rejected');
  const sink = destination(); const receipt = await client.exchange(input('/error'), sink);
  assert.equal(receipt.upstreamStatus, 429); assert.equal(receipt.outcome, 'completed');
  assert.equal(Buffer.concat(sink.chunks).toString(), '{"error":"rate_limit"}');
  assert.equal(sink.headers['retry-after'], '3');
  for (const field of ['connection', 'x-hop', 'set-cookie', 'x-api-key']) assert.equal(sink.headers[field], undefined);
});

test('response byte ceilings abort before declared oversize or during chunked transfer', async () => {
  const client = transport({ maxResponseBytes: 100 }); const large = destination();
  await errorCode(client.exchange(input('/large'), large), 'response_too_large'); assert.equal(large.status, null);
  const chunked = destination();
  await errorCode(client.exchange(input('/chunked-large'), chunked), 'response_too_large'); assert.equal(chunked.body.destroyed, true);
});

test('idle/deadline and active cancellation close work without claiming no upstream spend', async () => {
  await errorCode(transport({ idleTimeoutMs: 30 }).exchange(input('/idle'), destination()), 'idle_timeout');
  const sink = destination(); await errorCode(transport({ idleTimeoutMs: 30 }).exchange(input('/stream-idle'), sink), 'idle_timeout');
  assert.equal(sink.body.destroyed, true);
  const controller = new AbortController(); const task = transport().exchange(input('/stream-idle'), destination(), controller.signal);
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(task, error => error instanceof EgressTransportError && error.code === 'aborted' && error.receipt.requestExposure === 'may_have_been_sent');
});

test('timed-out uncancellable dependency retains its permit until settlement, then cannot dial late', async () => {
  let release!: (value: { address: string; family: 4 }[]) => void;
  let calls = 0; const previous = seen.length;
  const client = transport({ maxConcurrent: 1, totalTimeoutMs: 100 }, { resolve: async () => {
    calls++; if (calls === 1) return await new Promise(resolve => { release = resolve; });
    return [{ address: '127.0.0.1', family: 4 }];
  } });
  await errorCode(client.exchange(input(), destination()), 'total_timeout');
  await errorCode(client.exchange(input(), destination()), 'concurrency_exceeded');
  assert.equal(calls, 1); release([{ address: '127.0.0.1', family: 4 }]); await tick();
  assert.equal(seen.length, previous);
  await client.exchange(input(), destination()); assert.equal(seen.length, previous + 1);
});

test('body/method/path and destination are snapshotted before asynchronous resolution', async () => {
  let release!: (value: { address: string; family: 4 }[]) => void;
  const client = transport({}, { resolve: async () => await new Promise(resolve => { release = resolve; }) });
  const body = Buffer.from('before');
  const request = { ...input('/ok', body) }; const sink = destination();
  const target = { onHeaders: sink.onHeaders, body: sink.body };
  const task = client.exchange(request, target);
  request.path = 'https://elsewhere.invalid/'; body.fill(120); target.body = destination().body;
  release([{ address: '127.0.0.1', family: 4 }]); await task;
  assert.equal(seen.at(-1)?.path, '/ok'); assert.equal(seen.at(-1)?.body.toString(), 'before');
  assert.equal(Buffer.concat(sink.chunks).toString(), 'before');
});

test('route configuration is frozen and origins/exceptions cannot express a general proxy', () => {
  for (const origin of ['http://localhost:' + port, 'https://provider.example:0', 'https://127.0.0.1:' + port, 'https://user:pass@localhost:' + port, 'https://localhost:' + port + '/path', 'https://localhost.:' + port]) {
    assert.throws(() => transport({}, { routes: [route({ origin })] }), PolicyError);
  }
  const first = transport(); const second = transport();
  assert.equal(first.configurationSha256, second.configurationSha256);
  assert.notEqual(first.configurationSha256, transport({ maxConcurrent: 1 }).configurationSha256);
});

test('uncancellable Secret lookup retains concurrency after outward cancellation and cannot dial late', async () => {
  let release!: (value: Record<string, string>) => void;
  let calls = 0; const previous = seen.length;
  const client = transport({ maxConcurrent: 1, totalTimeoutMs: 100 }, { getSecret: async () => {
    calls++; if (calls === 1) return await new Promise(resolve => { release = resolve; });
    return {};
  } });
  await errorCode(client.exchange(input(), destination()), 'total_timeout');
  await errorCode(client.exchange(input(), destination()), 'concurrency_exceeded');
  release({ authorization: 'Bearer settled-too-late' }); await tick();
  assert.equal(seen.length, previous);
  await client.exchange(input(), destination()); assert.equal(calls, 2);
});

test('already-aborted admission and invalid provider/header budgets never contact upstream', async () => {
  const previous = seen.length; let calls = 0;
  const controller = new AbortController(); controller.abort();
  const preAborted = transport({}, { resolve: async () => { calls++; return []; } });
  await errorCode(preAborted.exchange(input(), destination(), controller.signal), 'aborted'); assert.equal(calls, 0);
  await errorCode(transport({}, { getSecret: async () => ({ host: 'not-permitted' }) }).exchange(input(), destination()), 'secret_invalid');
  await errorCode(transport({}, { getSecret: async () => ({ authorization: 'Bearer bad\r\nheader' }) }).exchange(input(), destination()), 'secret_invalid');
  await errorCode(transport({ maxHeaderBytes: 128 }, { getSecret: async () => ({ authorization: 'x'.repeat(150) }) }).exchange(input(), destination()), 'request_headers_too_large');
  assert.equal(seen.length, previous);
});

test('async header callbacks cannot release a slot while their work is still unsettled', async () => {
  let finish!: () => void;
  const client = transport({ maxConcurrent: 1, totalTimeoutMs: 100 });
  const sink = destination();
  const target = { body: sink.body, onHeaders: async () => await new Promise<void>(resolve => { finish = resolve; }) };
  await errorCode(client.exchange(input(), target), 'total_timeout');
  await errorCode(client.exchange(input(), destination()), 'concurrency_exceeded');
  finish(); await tick();
  await client.exchange(input(), destination());
});

test('downstream failure and early close abort the provider stream with stable codes', async () => {
  const broken = { onHeaders: () => undefined, body: new Writable({ write(_chunk, _encoding, done) { done(new Error('private downstream detail')); } }) };
  await errorCode(transport().exchange(input('/sse'), broken), 'destination_failed');
  const early = destination(); const controller = new AbortController();
  const task = transport().exchange(input('/stream-idle'), early, controller.signal);
  setTimeout(() => early.body.destroy(), 20);
  await errorCode(task, 'destination_closed');
});

const guestPort = 10041;
const guestToken = 'fixture-execution-token';
const guestBody = Buffer.from('{"model":"fixed","messages":[]}');

function guestRequest(path: string, headers: Record<string, string | string[]> = {}, body = guestBody) {
  return new Promise<{ status: number | undefined; body: Buffer; retryAfter: string | undefined }>((resolve, reject) => {
    const request = httpsRequest({
      hostname: '127.0.0.1', port: guestPort, servername: 'localhost', ca, agent: false,
      method: 'POST', path, headers: { 'content-type': 'application/json', ...headers },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('error', reject);
      response.once('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks), retryAfter: response.headers['retry-after'] }));
    });
    request.setTimeout(4000, () => request.destroy(new Error('guest test timed out')));
    request.on('error', reject);
    request.end(body);
  });
}

function guestIngress(authorize: GuestIngressOptions['authorize'], upstream = transport()) {
  return listenGuestEgress({ host: '127.0.0.1', port: guestPort, key: keyBytes, cert: ca,
    transport: upstream, authorize });
}

test('guest ingress authenticates each native TLS request and forwards only the approved request', async t => {
  const start = seen.length;
  let admissions = 0;
  let secretReads = 0;
  const ingress = await guestIngress(async invocation => {
    admissions++;
    assert.equal(invocation.peerAddress, '127.0.0.1');
    assert.equal(invocation.headers.authorization, undefined);
    if (invocation.credential !== guestToken || invocation.path !== '/ok') return null;
    assert.deepEqual(invocation.body, guestBody);
    invocation.body.fill(0); // Authority cannot replace the exact bytes checked and sent.
    return { routeId: 'fixture', expiresAtMs: Date.now() + 5000, revoked: new AbortController().signal,
      confirmCurrent: async () => true };
  }, transport({}, { getSecret: async () => {
    secretReads++;
    return { authorization: 'Bearer fixture-only-value' };
  } }));
  t.after(() => ingress.close());
  const headers = { authorization: 'Bearer ' + guestToken };
  assert.equal((await guestRequest('/ok')).status, 401);
  assert.equal((await guestRequest('/ok', { authorization: 'Bearer other' })).status, 403);
  assert.equal((await guestRequest('/error', headers)).status, 403);
  assert.equal((await guestRequest('/ok', { ...headers, 'x-forwarded-for': '127.0.0.2' })).status, 400);
  assert.equal((await guestRequest('/ok', { authorization: ['Bearer ' + guestToken, 'Bearer other'] })).status, 400);
  assert.equal((await guestRequest('/ok', { ...headers, 'content-length': String(1024 * 1024 + 1) }, Buffer.alloc(0))).status, 413);
  assert.equal(seen.length, start);
  assert.equal(secretReads, 0);
  const allowed = await guestRequest('/ok', headers);
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.body, guestBody);
  assert.equal(seen.length, start + 1);
  assert.equal(secretReads, 1);
  assert.equal(seen.at(-1)?.headers.authorization, 'Bearer fixture-only-value');
  assert.equal(admissions, 3);
});

test('tool step requests terminate locally, including denials and authority errors', async t => {
  const start = seen.length;
  let admissions = 0;
  const ingress = await listenGuestEgress({ host: '127.0.0.1', port: guestPort, key: keyBytes, cert: ca,
    transport: transport(), normalizeJson: true, authorize: async () => { admissions++; return null; },
    reserveToolStep: async invocation => {
      if (invocation.credential === 'error') throw Error('unavailable');
      return invocation.credential === guestToken;
    } });
  t.after(() => ingress.close());
  for (const [token, status] of [[guestToken, 204], ['denied', 403], ['error', 503]] as const) {
    const result = await guestRequest('/harniqo/v1/tool-steps', { authorization: 'Bearer ' + token });
    assert.equal(result.status, status);
  }
  assert.equal(admissions, 0);
  assert.equal(seen.length, start);
});

test('chat caps reach the TLS upstream and denied requests never produce a transport receipt', async t => {
  let authorized = 0;
  const received:(number|null)[]=[];
  const ingress = await listenGuestEgress({ host: '127.0.0.1', port: guestPort, key: keyBytes, cert: ca,
    transport: transport(), normalizeJson: true, authorize: async invocation => {
      const completionTokens = completionCeiling(JSON.parse(invocation.body.toString()), 7);
      return completionTokens ? { routeId: 'fixture', expiresAtMs: Date.now() + 5000, revoked: new AbortController().signal,
        completionTokens, confirmCurrent: async () => ++authorized <= 4, responseReceived: async status => { received.push(status); } } : null;
    } });
  t.after(() => ingress.close());
  const start = seen.length;
  const invoke = (fields: object) => guestRequest('/ok', { authorization: 'Bearer ' + guestToken },
    Buffer.from(JSON.stringify({ model: 'test', ...fields })));
  assert.equal((await invoke({n:2})).status,403);
  assert.deepEqual(JSON.parse((await invoke({})).body.toString()),{model:'test',max_tokens:7});
  assert.deepEqual(JSON.parse((await invoke({max_tokens:2})).body.toString()),{model:'test',max_tokens:2});
  assert.deepEqual(JSON.parse((await invoke({max_completion_tokens:90})).body.toString()),{model:'test',max_completion_tokens:7});
  assert.equal((await guestRequest('/error',{authorization:'Bearer '+guestToken},Buffer.from('{"model":"test"}'))).status,429);
  assert.equal((await invoke({})).status,403);
  assert.equal(seen.length-start,4);
  assert.deepEqual(received,[200,200,200,429]);
});

test('guest keeps provider backoff and never confirms or repeats an unanswered model request', async t => {
  const start = seen.length;
  const authorized: string[] = [];
  const received: [string, number | null][] = [];
  const ingress = await guestIngress(async ({path,credential}) => credential !== guestToken ? null : {
    routeId: 'fixture', expiresAtMs: Date.now() + 5000, revoked: new AbortController().signal,
    confirmCurrent: async () => { authorized.push(path); return true; },
    responseReceived: async status => { received.push([path, status]); },
  });
  t.after(() => ingress.close());
  const headers = { authorization:'Bearer ' + guestToken };
  const limited = await guestRequest('/error', headers);
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfter, '3');
  assert.equal((await guestRequest('/idle', headers)).status, 502);
  assert.equal((await guestRequest('/ok', headers)).status, 200);
  await ingress.close();
  assert.deepEqual(authorized, ['/error','/idle','/ok']);
  assert.deepEqual(seen.slice(start).map(r => r.path), authorized);
  assert.deepEqual(received, [['/error',429],['/ok',200]]);
});

test('guest ingress fails closed on expired permits and current authority failures', async t => {
  const start = seen.length;
  let state: 'expired' | 'unavailable' | 'stale' | 'confirm_unavailable' = 'expired';
  let confirmations = 0;
  const ingress = await guestIngress(async () => {
    if (state === 'unavailable') throw new Error('private failure');
    return { routeId: 'fixture', revoked: new AbortController().signal,
      expiresAtMs: Date.now() + (state === 'expired' ? -100 : 5000),
      confirmCurrent: async () => {
        confirmations++;
        if (state === 'confirm_unavailable') throw new Error('private confirmation failure');
        return false;
      } };
  });
  t.after(() => ingress.close());
  const headers = { authorization: 'Bearer ' + guestToken };
  assert.equal((await guestRequest('/ok', headers)).status, 403);
  assert.equal(confirmations, 0);
  state = 'unavailable';
  const failure = await guestRequest('/ok', headers);
  assert.equal(failure.status, 503);
  assert.doesNotMatch(failure.body.toString(), /private|fixture/);
  state = 'stale';
  assert.equal((await guestRequest('/ok', headers)).status, 403);
  state = 'confirm_unavailable';
  assert.equal((await guestRequest('/ok', headers)).status, 503);
  assert.equal(confirmations, 2);
  assert.equal(seen.length, start);
});

test('guest revocation during secret lookup and final confirmation prevents a late dial', async t => {
  const start = seen.length;
  let revoked = new AbortController();
  let blockSecret = true;
  let secretStarted!: () => void;
  let finishSecret!: () => void;
  let confirmationStarted!: () => void;
  let finishConfirmation!: () => void;
  const inSecret = new Promise<void>(resolve => { secretStarted = resolve; });
  const secretGate = new Promise<void>(resolve => { finishSecret = resolve; });
  const inConfirmation = new Promise<void>(resolve => { confirmationStarted = resolve; });
  const confirmationGate = new Promise<void>(resolve => { finishConfirmation = resolve; });
  const upstream = transport({}, { getSecret: async () => {
    if (blockSecret) {
      secretStarted();
      await secretGate;
    }
    return {};
  } });
  const ingress = await guestIngress(async () => ({
    routeId: 'fixture', expiresAtMs: Date.now() + 5000, revoked: revoked.signal,
    confirmCurrent: async () => { confirmationStarted(); await confirmationGate; return true; },
  }), upstream);
  t.after(async () => { finishSecret(); finishConfirmation(); await ingress.close(); });
  const headers = { authorization: 'Bearer ' + guestToken };
  const first = guestRequest('/ok', headers);
  await Promise.race([inSecret, first.then(() => { throw new Error('unexpected early response'); })]);
  revoked.abort();
  assert.equal((await first).status, 403);
  finishSecret();
  revoked = new AbortController();
  blockSecret = false;
  const second = guestRequest('/ok', headers);
  await Promise.race([inConfirmation, second.then(() => { throw new Error('unexpected early response'); })]);
  revoked.abort();
  assert.equal((await second).status, 403);
  finishConfirmation();
  await tick();
  assert.equal(seen.length, start);
});

test('guest revocation terminates an active TLS stream and rejects the old permit on reconnect', async t => {
  const start = seen.length;
  const revoked = new AbortController();
  const ingress = await guestIngress(async () => ({
    routeId: 'fixture', expiresAtMs: Date.now() + 5000, revoked: revoked.signal,
    confirmCurrent: async () => !revoked.signal.aborted,
  }));
  t.after(() => ingress.close());
  const truncated = new Promise<Buffer>((resolve, reject) => {
    const request = httpsRequest({
      hostname: '127.0.0.1', port: guestPort, servername: 'localhost', ca, agent: false, method: 'POST',
      path: '/stream-idle', headers: { authorization: 'Bearer ' + guestToken },
    }, response => {
      let first: Buffer | undefined;
      response.once('data', chunk => { first = Buffer.from(chunk); revoked.abort(); });
      response.on('error', error => first ? resolve(first) : reject(error));
      response.once('end', () => reject(new Error('revocation must not look like a complete response')));
    });
    request.setTimeout(4000, () => request.destroy(new Error('guest test timed out')));
    request.on('error', reject);
    request.end();
  });
  assert.equal((await truncated).toString(), 'first');
  assert.equal((await guestRequest('/stream-idle', { authorization: 'Bearer ' + guestToken })).status, 403);
  assert.equal(seen.length, start + 1);
});

test('MCP installation rechecks scoped credentials, paged descriptors and server identity over pinned TLS', async () => {
  const { verifyInstallation } = await import(new URL('../../deploy/workbench/mcp.mjs',import.meta.url).href);
  const org=randomUUID(), project=randomUUID();
  const route={organization_id:org, project_id:project, endpoint_ref:randomUUID(), secret_ref:randomUUID(),
    secret_version:1, url:'https://localhost:'+port+'/mcp', ca:ca.toString(), private_addresses:['127.0.0.1','::1']};
  const binding={...route,grant:serviceGrant(route)};
  const spec={name:'reports',version:'1.0.0',credential_file:join(await realpath(folder),'service.json'),skills:[]};
  let valid=true;
  const inspect=(specification:object, credential:typeof route & {grant?:object;token?:string;oauth?:object}=binding, preview=false) =>
    verifyInstallation(org,project,'spec',async (file:string) => JSON.stringify(file==='spec' ? specification : credential),preview,
      async (...scope:unknown[])=>{
        assert.deepEqual(scope,[org,project,binding.secret_ref,credential.secret_version]);
        return valid;
      });
  const start=seen.length;
  const reads=serviceReads;
  valid=false;
  await assert.rejects(inspect(spec,binding,true),/mcp_grant_unavailable/);
  assert.equal(serviceReads,reads);
  assert.equal(seen.length,start);
  valid=true;
  const preview=await inspect(spec,binding,true);
  assert.deepEqual(preview.tools.map((t:{name:string})=>t.name),['export','lookup']);
  const pin=preview.tools[1];
  assert.equal(pin.sha256,mcpDigest({inputSchema:{type:'object'},name:'lookup',description:'private tool text'}));
  const approved={...spec,tools:[pin],route_sha256:preview.route_sha256};
  const manifest=await inspect(approved);
  assert.deepEqual(manifest.tools,[pin]);
  assert.doesNotMatch(JSON.stringify(manifest),/test-only|local-session|private tool text|localhost|CERTIFICATE/u);
  const handshake=['initialize','notifications/initialized','tools/list','tools/list'];
  assert.deepEqual(seen.slice(start).map(r=>JSON.parse(r.body.toString()).method),handshake.concat(handshake));
  for (const [i,r] of seen.slice(start).entries()) {
    assert.equal(r.headers['mcp-protocol-version'],'2025-11-25');
    assert.equal(r.headers['mcp-session-id'],i%4 ? 'local-session' : undefined);
    assert.equal(r.headers.accept,'application/json, text/event-stream');
  }
  const personal={...route,token:'test-only',oauth:personalPolicy()};
  const delegated=await inspect(spec,personal,true);
  assert.deepEqual(seen.slice(start+8).map(r=>JSON.parse(r.body.toString()).method),handshake);
  const afterPreview=seen.length;
  assert.deepEqual(delegated.oauth_scopes,['reports.read']);
  assert.notEqual(delegated.route_sha256,manifest.route_sha256);
  assert.doesNotMatch(JSON.stringify(delegated),/test-only|localhost|CERTIFICATE/u);
  await assert.rejects(inspect(approved,personal),/MCP_ROUTE_CHANGED/);
  personal.oauth.scopes.push('reports.read');
  await assert.rejects(inspect(spec,personal,true),/MCP_OAUTH_UNAVAILABLE/);
  await assert.rejects(inspect(approved,{...binding,project_id:randomUUID()}),/MCP_ROUTE_UNAVAILABLE/);
  await assert.rejects(inspect(approved,{...binding,secret_version:2}),/MCP_ROUTE_CHANGED/);
  await assert.rejects(inspect({...approved,tools:[pin,pin]}),/INVALID_MCP_TOOL_PINS/);
  assert.equal(seen.length,afterPreview);
  await assert.rejects(inspect(approved,{...binding,token:'invalid'}),/MCP_ROUTE_UNAVAILABLE/);
  await assert.rejects(inspect(approved,{...route,token:'test-only'}),/MCP_ROUTE_UNAVAILABLE/);
  await assert.rejects(inspect(spec,{...binding,url:binding.url+'-other'},true),/mcp_grant_unavailable/);
  assert.equal(seen.length,afterPreview);
  serviceKey='invalid';
  try { await assert.rejects(inspect(approved),/MCP_CREDENTIAL_REJECTED/); }
  finally { serviceKey='test-only'; }
  await assert.rejects(inspect({...approved,version:'1.1.0'}),/MCP_SERVER_MISMATCH/);
  await assert.rejects(inspect({...approved,tools:[{...pin,sha256:'f'.repeat(64)}]}),/MCP_TOOL_CHANGED/);
});

test('managed MCP uses a fresh Attempt grant, checks tool digest and revocation, and never retries an uncertain call', async t => {
  const {authorizeMcp}=await import(new URL('../control-plane/workspace-mcp.ts',import.meta.url).href);
  const {workspaceModelCredential}=await import(new URL('../runner/hermes-connector/workspace-credential.ts',import.meta.url).href);
  const dir=await realpath(folder);
  const route={guest:'127.0.0.1',endpointRef:randomUUID(),secretRef:randomUUID()};
  const key=Buffer.alloc(32,6);
  const org=randomUUID(), project=randomUUID(), installation=randomUUID();
  const scope={...route,organizationId:org,workspaceId:randomUUID(),runId:randomUUID(),attemptId:randomUUID(),
    runtimeInstanceId:randomUUID(),platformEpoch:randomUUID(),leaseGeneration:1,configurationSha256:'e'.repeat(64),expiresAtMs:Date.now()+60000};
  const credential=workspaceModelCredential(key,scope);
  const binding={organization_id:org,project_id:project,endpoint_ref:randomUUID(),secret_ref:randomUUID(),secret_version:1,
    url:'https://localhost:'+port+'/mcp',ca:ca.toString(),private_addresses:['127.0.0.1','::1']};
  const path=join(dir,binding.secret_ref+'.1.json');
  const projection={...binding,grant:serviceGrant(binding)};
  await writeFile(path,JSON.stringify(projection),{mode:0o600});
  const reads=serviceReads;
  const tool={name:'lookup',description:'private tool text',inputSchema:{type:'object'}};
  const spec={name:'reports',version:'1.0.0',protocol:'2025-11-25',route_sha256:mcpDigest(binding),
    endpoint_ref:binding.endpoint_ref,secret_ref:binding.secret_ref,secret_version:1,tools:[{name:tool.name,sha256:mcpDigest(tool)}]};
  const steps = new Set<string>();
  const budget={current:async()=>scope,mcpStep:async(attempt:string,id:string)=>{
    if(attempt!==scope.attemptId || steps.has(id)) return false;
    steps.add(id);return true;
  }};
  const calls=()=>seen.filter(r=>r.path==='/mcp' && JSON.parse(r.body.toString()).method==='tools/call');
  let revokeAfter=Infinity;
  const member={grantId:randomUUID(),principalId:randomUUID(),revisionId:randomUUID()};
  let delegated=false;
  const check=async(attempt:string,id:string,name:string)=>attempt===scope.attemptId && id===installation
    && name==='lookup' && seen.length<revokeAfter ? {organizationId:org,projectId:project,...(delegated ? {member} : {}),manifest:{...spec,manifest_sha256:mcpDigest(spec)}} : null;
  const gateway=await listenGuestEgress({host:route.guest,port:guestPort,key:keyBytes,cert:ca,transport:transport(),normalizeJson:true,
    authorize:async()=>{throw Error('unexpected model dispatch');},invokeMcp:authorizeMcp(route,key,budget,check,dir)});
  t.after(()=>gateway.close());
  const send=(changes:object={},token=credential)=>guestRequest('/harniqo/v1/mcp',{authorization:'Bearer '+token},
    Buffer.from(JSON.stringify({step_id:randomUUID(),installation_id:installation,tool:'lookup',action:'call',arguments:{n:1},...changes})));
  for(const invalid of [{tool:'export'},{installation_id:randomUUID()},{url:'https://other.invalid'}]) assert.equal((await send(invalid)).status,403);
  assert.equal((await send({},'a'.repeat(64))).status,403);
  assert.equal(steps.size,0);
  assert.equal(serviceReads,reads);
  await writeFile(path,JSON.stringify({...binding,token:'test-only'}));
  assert.equal(JSON.parse((await send()).body.toString()).error,'mcp_unavailable');
  await writeFile(path,JSON.stringify({...projection,token:'test-only'}));
  assert.equal(JSON.parse((await send()).body.toString()).error,'mcp_unavailable');
  assert.equal(serviceReads,reads);
  await writeFile(path,JSON.stringify(projection));
  const info=await send({action:'describe',arguments:undefined});
  assert.deepEqual(JSON.parse(info.body.toString()),tool);
  const step_id=randomUUID();
  const result=await send({step_id});
  assert.deepEqual(JSON.parse(result.body.toString()),{isError:false,content:[{type:'text',text:'found'}]});
  assert.equal(calls().length,1);
  assert.equal(calls()[0]!.headers.authorization,'Bearer test-only');
  assert.deepEqual(JSON.parse(calls()[0]!.body.toString()).params,{name:'lookup',arguments:{n:1}});
  assert.equal((await send({step_id})).status,403);
  assert.equal(serviceReads,reads+2); // One grant for each admitted operation, none on replay.
  revokeAfter=seen.length+4; // Just after the last page of discovery.
  assert.equal(JSON.parse((await send()).body.toString()).error,'mcp_unavailable');
  assert.equal(calls().length,1);
  revokeAfter=Infinity;
  spec.tools[0]!.sha256='0'.repeat(64);
  assert.equal(JSON.parse((await send()).body.toString()).error,'mcp_unavailable');
  assert.equal(calls().length,1);
  spec.tools[0]!.sha256=mcpDigest(tool);
  assert.equal(JSON.parse((await send({arguments:{drop:true}})).body.toString()).error,'mcp_result_unconfirmed');
  assert.equal(calls().length,2);
  const oauth=personalPolicy();
  const resource=binding.url;
  const personal={...binding,oauth};
  Object.assign(spec,{oauth_scopes:oauth.scopes,route_sha256:mcpDigest(personal)});
  const store={origin:new URL(resource).origin,token:'store-only',ca:binding.ca,private_addresses:binding.private_addresses};
  await writeFile(join(dir,'openbao.json'),JSON.stringify(store),{mode:0o600});
  await writeFile(path,JSON.stringify(personal));
  const ctx={policy:oauth,resource,store,signal:AbortSignal.timeout(15000),current:async()=>true,
    key:{organizationId:org,projectId:project,...member,installationId:installation,manifestSha256:mcpDigest(spec)}};
  const start=seen.length;
  const code=(value:string)=>storeMemberCode(ctx,value,'v'.repeat(43),'http://127.0.0.1:10063/callback');
  await assert.rejects(code('extra'),/MCP_OAUTH_UNAVAILABLE/);
  assert.equal(secretVersions.size,0);
  await code('ok');
  await assert.rejects(code('ok'),/MCP_OAUTH_UNAVAILABLE/); // CAS=0 cannot overwrite
  assert.equal(await memberToken(ctx),'member-only');
  await assert.rejects(memberToken({...ctx,key:{...ctx.key,manifestSha256:'0'.repeat(64)}}));
  const record=[...secretVersions.values()][0]!;
  record.value.tokens.expires_at=Date.now();
  assert.equal(JSON.parse((await send()).body.toString()).error,'mcp_unavailable'); // missing member
  delegated=true;
  await writeFile(path,JSON.stringify({...personal,token:'test-only'}));
  assert.equal(JSON.parse((await send()).body.toString()).error,'mcp_unavailable'); // no service fallback
  assert.equal(calls().length,2);
  await writeFile(path,JSON.stringify(personal));
  const race=await Promise.allSettled([memberToken(ctx),memberToken(ctx)]);
  assert.ok(race.some(r=>r.status==='fulfilled' && r.value==='renewed-only'));
  const issued=seen.slice(start).filter(r=>r.path==='/token');
  assert.ok(issued.every(r=>!r.headers.authorization && new URLSearchParams(r.body.toString()).get('resource')===resource));
  const renewals=issued.map(r=>new URLSearchParams(r.body.toString())).filter(f=>f.get('grant_type')==='refresh_token');
  assert.equal(renewals.length,1);
  assert.equal(renewals[0]!.get('refresh_token'),'renew-me');
  assert.equal(renewals[0]!.get('scope'),'reports.read');
  assert.equal([...secretVersions.values()][0]!.value.tokens.refresh_token,'rotated');
  assert.deepEqual(JSON.parse((await send()).body.toString()),{isError:false,content:[{type:'text',text:'found'}]});
  assert.equal(calls().length,3);
  assert.equal(calls()[2]!.headers.authorization,'Bearer renewed-only');
  const active=member.grantId;
  member.grantId=randomUUID();
  assert.equal(JSON.parse((await send()).body.toString()).error,'mcp_unavailable');
  member.grantId=active;
  revokeAfter=seen.length+1; // authority withdrawn during secret read
  assert.equal(JSON.parse((await send()).body.toString()).error,'mcp_unavailable');
  revokeAfter=Infinity;
  const last=[...secretVersions.values()][0]!;
  last.value.tokens.expires_at=Date.now();
  last.value.tokens.refresh_token='revoked';
  for(let i=0;i<2;i++) assert.equal(JSON.parse((await send()).body.toString()).error,'mcp_unavailable');
  assert.equal(seen.filter(r=>r.path==='/token' && r.body.includes('refresh_token=revoked')).length,1);
  assert.equal([...secretVersions.values()][0]!.value.refreshing,true);
  await assert.rejects(revokeMemberTokens(ctx),/MCP_OAUTH_UNAVAILABLE/);
  const failed=[...secretVersions.values()][0]!;
  failed.value.refresh_until=Date.now()-1;
  await revokeMemberTokens(ctx);
  await revokeMemberTokens(ctx);
  assert.equal(seen.filter(r=>r.path==='/revoke').length,2);
  assert.deepEqual([...secretVersions.values()][0]!.value,{binding:mcpDigest(ctx.key),revoked:true});
  await assert.rejects(memberToken(ctx),/MCP_OAUTH_UNAVAILABLE/);
  scope.leaseGeneration++;
  assert.equal((await send()).status,403);
  assert.equal(calls().length,3);
});
