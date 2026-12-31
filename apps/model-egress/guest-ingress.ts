import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { isIPv4 } from 'node:net';
import type { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { EgressTransportError } from './transport.ts';
import type { UpstreamTransport } from './transport.ts';

const MAX_BODY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const READER_TIMEOUT_MS = 10_000;
const FORWARDED_HEADERS = new Set(['accept', 'content-type', 'anthropic-version', 'anthropic-beta', 'openai-beta']);
// SDK metadata terminates at this hop. Never relay it or use it as identity.
const LOCAL_HEADERS = new Set(['x-stainless-lang','x-stainless-package-version','x-stainless-os','x-stainless-arch',
  'x-stainless-runtime','x-stainless-runtime-version','x-stainless-async','x-stainless-retry-count','x-stainless-read-timeout',
  'host', 'authorization', 'connection', 'content-length', 'transfer-encoding', 'user-agent', 'accept-encoding']);

export type GuestInvocation = Readonly<{
  credential: string;
  peerAddress: string;
  method: 'GET' | 'POST';
  path: string;
  headers: Readonly<Record<string, string>>;
  body: Buffer;
}>;

export type ExecutionPermit = Readonly<{
  routeId: string;
  expiresAtMs: number;
  revoked: AbortSignal;
  /** Chat completions only. The listener may only add or tighten this ceiling. */
  completionTokens?: number;
  responseReceived?: (status: number | null) => Promise<void>;
  /** Checks the same decision against current authority before sending bytes. */
  confirmCurrent: (signal: AbortSignal) => Promise<boolean>;
}>;

export type GuestIngressOptions = Readonly<{
  host: string;
  port: number;
  key: Buffer;
  cert: Buffer;
  transport: UpstreamTransport;
  normalizeJson?: boolean;
  /** Local-only workspace control. Never forwarded, including when disabled. */
  invokeMcp?: (invocation: GuestInvocation, signal: AbortSignal) => Promise<Buffer | null>;
  reserveToolStep?: (invocation: GuestInvocation, signal: AbortSignal) => Promise<boolean>;
  /** Returns a fresh decision for this exact invocation or null if it is denied. */
  authorize: (invocation: GuestInvocation, signal: AbortSignal) => Promise<ExecutionPermit | null>;
}>;

export function completionCeiling(payload: Record<string, unknown>, ceiling: number): number | null {
  if (!Number.isSafeInteger(ceiling) || ceiling < 1 || (payload.n !== undefined && payload.n !== 1)
    || payload.best_of !== undefined || (payload.max_tokens !== undefined && payload.max_completion_tokens !== undefined)) return null;
  const requested = payload.max_tokens !== undefined ? payload.max_tokens : payload.max_completion_tokens;
  if (requested === undefined || requested === null) return ceiling;
  return typeof requested === 'number' && Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, ceiling) : null;
}

function cappedCompletion(body: Buffer, ceiling: number) {
  const payload = JSON.parse(body.toString('utf8'));
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || completionCeiling(payload, ceiling) !== ceiling) {
    throw new RequestError(400);
  }
  payload[payload.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens'] = ceiling;
  const bounded = Buffer.from(JSON.stringify(payload));
  if (bounded.length > MAX_BODY_BYTES) throw new RequestError(413);
  return bounded;
}

class RequestError extends Error {
  readonly status: number;
  constructor(status: number) {
    super('guest_request_rejected');
    this.status = status;
  }
}

function readHeaders(request: IncomingMessage) {
  const headers: Record<string, string> = Object.create(null);
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i]!.toLowerCase();
    const value = request.rawHeaders[i + 1]!;
    if (Object.hasOwn(headers, name) || (!FORWARDED_HEADERS.has(name) && !LOCAL_HEADERS.has(name))) {
      throw new RequestError(400);
    }
    headers[name] = value;
  }
  const authorization = headers.authorization;
  const match = authorization && /^Bearer ([A-Za-z0-9._~+/-]{1,4096}={0,2})$/i.exec(authorization);
  if (!match || !match[1]) throw new RequestError(401);
  if (headers.connection !== undefined && !/^(close|keep-alive)$/i.test(headers.connection)) throw new RequestError(400);
  if (headers['transfer-encoding'] !== undefined && headers['transfer-encoding'].toLowerCase() !== 'chunked') {
    throw new RequestError(400);
  }
  const declared = headers['content-length'];
  if (declared !== undefined) {
    if (!/^[0-9]+$/.test(declared)) throw new RequestError(400);
    if (Number(declared) > MAX_BODY_BYTES) throw new RequestError(413);
  }
  const forwarded = Object.fromEntries(Object.entries(headers).filter(([name]) => FORWARDED_HEADERS.has(name)));
  return { credential: match[1], forwarded };
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes: Buffer = chunk;
    length += bytes.length;
    if (length > MAX_BODY_BYTES) throw new RequestError(413);
    parts.push(bytes);
  }
  if (!request.complete || request.rawTrailers.length || (request.method === 'GET' && length)) throw new RequestError(400);
  return Buffer.concat(parts, length);
}

function reject(response: ServerResponse, status: number) {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const codes: Record<number, string> = {
    400: 'invalid_request', 401: 'credential_required', 403: 'execution_not_authorized',
    405: 'method_not_allowed', 408: 'request_timeout', 413: 'request_too_large',
    417: 'expectation_unsupported', 429: 'ingress_busy', 502: 'upstream_failed', 503: 'authority_unavailable',
  };
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
  response.end(JSON.stringify({ error: { code: codes[status] } }));
}

export async function listenGuestEgress(options: GuestIngressOptions): Promise<{ close(): Promise<void> }> {
  if (!isIPv4(options.host) || options.host === '0.0.0.0' || !Number.isInteger(options.port)
      || options.port < 1 || options.port > 65535 || typeof options.authorize !== 'function') {
    throw new TypeError('guest_ingress_configuration_invalid');
  }
  const authorize = options.authorize;
  const transport = options.transport;
  const sockets = new Set<Socket>();
  let active = 0;
  let closing: Promise<void> | undefined;
  const server = createServer({
    key: options.key, cert: options.cert, minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'],
    insecureHTTPParser: false, handshakeTimeout: READER_TIMEOUT_MS,
    maxHeaderSize: 16384, requestTimeout: READER_TIMEOUT_MS,
    headersTimeout: READER_TIMEOUT_MS, connectionsCheckingInterval: 1000,
  });
  server.maxHeadersCount = 0; // The parser's byte ceiling applies before duplicate checking.
  server.maxRequestsPerSocket = 1;
  server.maxConnections = 16;
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (_request, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) => socket.destroy());
  server.on('checkContinue', (_request, response) => reject(response, 417));
  server.on('checkExpectation', (_request, response) => reject(response, 417));

  server.on('request', async (request, response) => {
    if (active >= 8) {
      reject(response, 429);
      return;
    }
    active++;
    const abort = new AbortController();
    const timedOut = setTimeout(() => {
      abort.abort();
      reject(response, 408);
    }, REQUEST_TIMEOUT_MS);
    let revoked: AbortSignal | undefined;
    let expires: NodeJS.Timeout | undefined;
    const deny = () => {
      abort.abort();
      reject(response, 403);
    };
    response.once('close', () => {
      if (!response.writableFinished) abort.abort();
    });
    let phase: 'request' | 'authority' | 'upstream' = 'request';
    let delivery: Promise<void> | undefined;
    let downstream: PassThrough | undefined;
    try {
      const { method, url: path } = request;
      if (method !== 'GET' && method !== 'POST') throw new RequestError(405);
      if (!path || !/^\/(?!\/)[^\x00-\x20\x7f\\#]{0,2047}$/.test(path)) throw new RequestError(400);
      const peerAddress = request.socket.remoteAddress;
      if (!peerAddress || !isIPv4(peerAddress)) throw new RequestError(400);
      const { credential, forwarded } = readHeaders(request);
      let body = await readBody(request);
      if (options.normalizeJson) {
        // Use one JSON interpretation for authorization and upstream delivery, including duplicate keys.
        try {
          const parsed: unknown = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(body));
          body = Buffer.from(JSON.stringify(parsed));
          if (body.length > MAX_BODY_BYTES) throw new RequestError(413);
        } catch (error) {
          if (error instanceof RequestError) throw error;
          throw new RequestError(400);
        }
      }
      abort.signal.throwIfAborted();
      phase = 'authority';
      // The authority sees a copy. Only the bounded chat completion cap can change.
      const invocation: GuestInvocation = { credential, peerAddress, method, path,
        headers: Object.freeze(forwarded), body: Buffer.from(body) };
      if (path === '/harniqo/v1/mcp') {
        if (method !== 'POST' || !options.normalizeJson || body.length > 24576 || !options.invokeMcp) throw new RequestError(403);
        const result = await options.invokeMcp(invocation, abort.signal);
        if (!result || result.length > 65536) throw new RequestError(403);
        abort.signal.throwIfAborted();
        response.writeHead(200, { 'content-type':'application/json', connection:'close', 'cache-control':'no-store' });
        response.end(result);
        return;
      }
      if (path === '/harniqo/v1/tool-steps') {
        if (method !== 'POST' || !options.normalizeJson || body.length > 128 ||
            await options.reserveToolStep?.(invocation, abort.signal) !== true) throw new RequestError(403);
        abort.signal.throwIfAborted();
        response.writeHead(204, { connection: 'close', 'cache-control': 'no-store' });
        response.end();
        return;
      }
      const permit = await authorize(invocation, abort.signal);
      abort.signal.throwIfAborted();
      if (permit === null) throw new RequestError(403);
      const { routeId, expiresAtMs, revoked: signal, confirmCurrent } = permit;
      if (!(signal instanceof AbortSignal) || !Number.isSafeInteger(expiresAtMs)
          || typeof confirmCurrent !== 'function' || typeof routeId !== 'string'
          || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(routeId)) {
        throw new RequestError(503);
      }
      const remaining = expiresAtMs - Date.now();
      if (remaining <= 0 || signal.aborted) throw new RequestError(403);
      revoked = signal;
      revoked.addEventListener('abort', deny, { once: true });
      expires = setTimeout(deny, Math.min(remaining, REQUEST_TIMEOUT_MS));
      if (permit.completionTokens !== undefined) {
        if (!options.normalizeJson) throw new RequestError(503);
        body = cappedCompletion(body, permit.completionTokens);
      }
      phase = 'upstream';
      downstream = new PassThrough();
      const sink = downstream;
      const receipt = await transport.exchange({ routeId, method, path, headers: forwarded, body }, {
        body: sink,
        onHeaders(status, headers) {
          response.writeHead(status, { ...headers, connection: 'close', 'cache-control': 'no-store' });
          delivery = pipeline(sink, response);
          void delivery.catch(() => abort.abort());
        },
      }, abort.signal, async () => {
        if (abort.signal.aborted || Date.now() >= expiresAtMs) return false;
        const confirmed = await confirmCurrent(abort.signal);
        return confirmed === true && !abort.signal.aborted && Date.now() < expiresAtMs;
      });
      await delivery;
      if (permit.responseReceived) {
        // A failed receipt write leaves the request unresolved. The HTTP
        // response has already been delivered and must not be replayed.
        try { await permit.responseReceived(receipt.upstreamStatus); }
        catch { console.error('Model response receipt unavailable'); }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        let status = phase === 'authority' ? 503 : phase === 'request' ? 400 : 502;
        if (error instanceof RequestError) status = error.status;
        if (error instanceof EgressTransportError && error.code === 'dispatch_not_authorized') status = 403;
        if (error instanceof EgressTransportError && error.code === 'dispatch_authority_unavailable') status = 503;
        reject(response, status);
      }
    } finally {
      clearTimeout(timedOut);
      clearTimeout(expires);
      revoked?.removeEventListener('abort', deny);
      abort.abort();
      downstream?.destroy();
      active--;
    }
  });

  const listening = once(server, 'listening');
  server.listen({ host: options.host, port: options.port, exclusive: true });
  await listening;
  return {
    close() {
      if (!closing) {
        closing = new Promise<void>((resolve, rejectClose) => {
          server.close(error => error ? rejectClose(error) : resolve());
          for (const socket of sockets) socket.destroy();
        });
      }
      return closing;
    },
  };
}
