import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { RequestOptions } from 'node:https';

const sessionIdPattern = /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,159}$/;
const runIdPattern = /^run_[0-9a-f]{32}$/;
const requestKeyPattern = /^[A-Za-z0-9._:-]{16,128}$/;
const maxRequestBytes = 64 * 1024;
const maxResponseBytes = 2 * 1024 * 1024;
const maxEventFrameBytes = 256 * 1024;
const historyLimit = 32;

export type HermesAdapterErrorCode = 'invalid_origin' | 'invalid_input' | 'invalid_response'
  | 'identity_mismatch' | 'redirect_rejected' | 'response_too_large' | 'unauthorized'
  | 'not_found' | 'conflict' | 'upstream_http_error' | 'network_error' | 'timeout' | 'aborted'
  | 'event_gap' | 'replay_truncated' | 'unsupported_operation';

export class HermesAdapterError extends Error {
  readonly code: HermesAdapterErrorCode;
  readonly status: number | undefined;

  constructor(code: HermesAdapterErrorCode, status?: number) {
    super(code);
    this.name = 'HermesAdapterError';
    this.code = code;
    this.status = status;
  }
}

type Request = (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;
type JsonResponse = { status: number; body: Record<string, unknown> };

export type HermesAdapterOptions = Readonly<{
  origin: string;
  token: string;
  timeoutMs?: number;
  request?: Request;
}>;

export type HermesStartInput = Readonly<{
  nativeSessionId: string;
  text: string;
  idempotencyKey: string;
}>;

const nonCompletedStatuses = [
  'queued', 'running', 'waiting_for_approval', 'stopping', 'failed', 'cancelled', 'interrupted', 'unknown',
] as const;
type NonCompletedStatus = typeof nonCompletedStatuses[number];
const nonCompletedStatusSet: ReadonlySet<unknown> = new Set(nonCompletedStatuses);

export type HermesTokens = Readonly<{ input?: number; output?: number; total?: number }>;
type RunIdentity = Readonly<{ nativeRunId: string; nativeSessionId: string; model?: string; tokens?: HermesTokens }>;
export type HermesCompletedRun = RunIdentity & Readonly<{ status: 'completed'; output: string }>;
export const nativeDiagnostics=['native_authorization','model_mismatch','file_boundary','model_authorization'] as const;
export type NativeDiagnostic=typeof nativeDiagnostics[number];
export function isNativeDiagnostic(value:unknown):value is NativeDiagnostic {
  return nativeDiagnostics.some(code=>value===code);
}
export class NativeFault extends Error {
  readonly diagnostic:NativeDiagnostic;
  constructor(diagnostic:NativeDiagnostic,code:string) {
    super(code);
    this.diagnostic=diagnostic;
  }
}

// Host deadlines apply only after a durable start, never to pre-start refusals.
export type RunDiagnostic = NativeDiagnostic | 'execution_deadline';
export type HermesRun = HermesCompletedRun | (RunIdentity & Readonly<{ status: NonCompletedStatus; diagnostic?:RunDiagnostic; approval?: HermesApproval; question?: HermesQuestion }>);

export type HermesQuestion = Readonly<{
  promptId: string; generation: number; question: string; choices: string[]; multiple: boolean;
}>;

function readable(value: unknown, max: number): value is string {
  return typeof value === 'string' && !!value.trim() && [...value].length <= max
    && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replace(/[\r\n\t]/gu, ''));
}

export function validQuestion(value: unknown): value is HermesQuestion {
  const q = object(value);
  return !!q && Object.keys(q).length === 5 && typeof q.promptId === 'string' && /^(?:[a-f0-9]{10}|[a-f0-9]{32})$/u.test(q.promptId)
    && typeof q.generation === 'number' && Number.isSafeInteger(q.generation) && q.generation > 0
    && readable(q.question, 4096) && typeof q.multiple === 'boolean' && Array.isArray(q.choices)
    && (q.choices.length === 0 ? !q.multiple : q.choices.length >= 2 && q.choices.length <= 4)
    && q.choices.every(c => readable(c, 256)) && new Set(q.choices).size === q.choices.length;
}

export function validAnswer(q: HermesQuestion, answer: unknown): answer is string | string[] {
  if (!q.choices.length) return readable(answer, 8192);
  if (!q.multiple) return typeof answer === 'string' && q.choices.includes(answer);
  return Array.isArray(answer) && answer.length > 0 && answer.length <= q.choices.length
    && new Set(answer).size === answer.length && answer.every(a => q.choices.includes(a));
}

function pendingQuestion(body: Record<string, unknown>): HermesQuestion | undefined {
  const controls = body.pending_controls;
  const p = Array.isArray(controls) && controls.length === 1 && object(controls[0]);
  if (!p || p.kind !== 'clarify' || p.execution_generation !== body.execution_generation) return;
  const question = { promptId: p.prompt_id, generation: p.execution_generation,
    question: p.question, choices: p.choices, multiple: p.multi_select };
  if (validQuestion(question)) return question;
}

export type HermesApproval = Readonly<{
  promptId: string; generation: number; attemptId: string; filename: string; mediaType: string;
  byteSize: number; contentSha256: string; parametersSha256: string;
}>;

export function validOutputApproval(value: unknown): value is HermesApproval {
  const a = object(value);
  if (!a || Object.keys(a).length !== 8 || typeof a.promptId !== 'string' || !/^[a-f0-9]{32}$/u.test(a.promptId)
    || typeof a.generation !== 'number' || !Number.isSafeInteger(a.generation) || a.generation < 1
    || typeof a.attemptId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(a.attemptId)
    || typeof a.filename !== 'string' || /\p{Cs}/u.test(a.filename) || !a.filename || [...a.filename].length > 255
    || /[\p{Cc}\p{Cf}/\\:]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(a.filename)
    || typeof a.mediaType !== 'string' || a.mediaType.length > 128
    || !/^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/u.test(a.mediaType)
    || typeof a.byteSize !== 'number' || !Number.isSafeInteger(a.byteSize) || a.byteSize < 0 || a.byteSize > 2 * 1024 * 1024
    || typeof a.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(a.contentSha256)) return false;
  const details = JSON.stringify([a.attemptId, a.filename, a.mediaType, a.byteSize, a.contentSha256]);
  return createHash('sha256').update(details).digest('hex') === a.parametersSha256;
}

function pendingOutput(body: Record<string, unknown>): HermesApproval | undefined {
  const controls = body.pending_controls;
  const p = Array.isArray(controls) && controls.length === 1 && object(controls[0]);
  if (!p || p.kind !== 'approval' || p.execution_generation !== body.execution_generation || 'edit' in p
    || p.command !== '<harniqo_write_output> (plugin approval rule)' || typeof p.description !== 'string'
    || !Array.isArray(p.choices) || !p.choices.includes('once') || !p.choices.includes('deny')) return;
  const parts = /^harniqo\.output\.v1 ([0-9a-f]{64}) (.{1,2048})$/su.exec(p.description);
  if (!parts) return;
  let details: unknown;
  try { details = JSON.parse(parts[2]!); } catch { return; }
  if (!Array.isArray(details) || details.length !== 5 || JSON.stringify(details) !== parts[2]) return;
  const [attemptId, filename, mediaType, byteSize, contentSha256] = details;
  const approval = { promptId: p.prompt_id, generation: p.execution_generation, attemptId,
    filename, mediaType, byteSize, contentSha256, parametersSha256: parts[1] };
  if (validOutputApproval(approval)) return approval;
}
export type HermesNativeEvent = Readonly<Record<string, unknown> & { run_id: string; seq: number; event: string }>;

function object(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function servedModelId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u.test(value)
    && !value.includes('://') ? value : undefined;
}

// The canonical projection reads the settled admission's own usage. The legacy Run
// projection at the same URL reads session counters and supplies zeros for missing data.
function admissionUsage(body: Record<string, unknown>): { tokens?: HermesTokens; model?: string } {
  if (body.object !== 'hermes.run' || typeof body.status !== 'string' || !['completed', 'failed', 'cancelled', 'interrupted'].includes(body.status)
    || typeof body.admission_id !== 'string' || body.admission_id.length !== 32 || !/^[0-9a-f]{32}$/u.test(body.admission_id)
    || !Number.isSafeInteger(body.execution_generation) || Number(body.execution_generation) < 1) return {};
  const usage = object(body.usage);
  if (!usage) return {};
  const model = servedModelId(object(usage.runtime)?.model);
  const metering: { model?: string; tokens?: HermesTokens } = model ? { model } : {};
  const { input_tokens: input, output_tokens: output, total_tokens: total } = usage;
  if (typeof input !== 'number' || typeof output !== 'number' || typeof total !== 'number'
    || ![input, output, total].every(value => Number.isSafeInteger(value) && value >= 0)
    || !total || input + output !== total) return metering;
  // A provider may omit usage fields entirely. Hermes then leaves counters at zero.
  if (input && output) metering.tokens = { input, output, total };
  else metering.tokens = input ? { input } : { output };
  return metering;
}

function parseOrigin(value: string): URL {
  const origin = URL.parse(value);
  const exactOrigin = /^https?:\/\/[^/@?#\\\s\u0000-\u001f\u007f]+\/?$/u;
  const loopbackHttp = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/u;
  if (!origin?.hostname || !exactOrigin.test(value) || origin.pathname !== '/'
    || (origin.protocol === 'http:' && !loopbackHttp.test(value))) {
    throw new HermesAdapterError('invalid_origin');
  }
  return origin;
}

function json(raw: Buffer, status: number): Record<string, unknown> {
  try {
    const decoded = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
    if (decoded) return decoded;
  } catch {
    // Keep upstream text and transport diagnostics out of errors passed to callers.
  }
  throw new HermesAdapterError('invalid_response', status);
}

function httpFailure(status: number): HermesAdapterError {
  if (status >= 300 && status < 400) return new HermesAdapterError('redirect_rejected', status);
  if (status === 401 || status === 403) return new HermesAdapterError('unauthorized', status);
  if (status === 404) return new HermesAdapterError('not_found', status);
  if (status === 409) return new HermesAdapterError('conflict', status);
  if (status === 405 || status === 501) return new HermesAdapterError('unsupported_operation', status);
  return new HermesAdapterError('upstream_http_error', status);
}

function assistantText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap((value: unknown) => {
    if (typeof value === 'string') return [value];
    const part = object(value);
    if (part && (part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string') {
      return [part.text];
    }
    return [];
  });
  const text = parts.join('\n');
  return text.trim() ? text : undefined;
}

function comparableText(text: string): string {
  return text.replaceAll('\r\n', '\n').trim();
}

function visibleToolCalls(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  // Some serialized messages carry JSON empty lists in this field.
  return value != null && value !== '' && value !== '[]';
}

// Pinned Hermes writes LF-delimited SSE with an id and JSON data; intermediaries may use CRLF.
// Keep one bounded frame in memory and yield before consuming another from the same network chunk.
async function* readNativeEvents(response: IncomingMessage, runId: string, after: number | null): AsyncGenerator<HermesNativeEvent> {
  const line = Buffer.allocUnsafe(maxEventFrameBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let used = 0;
  let frameBytes = 0;
  let id: string | undefined;
  let data: string | undefined;
  let closed = false;
  let expected = (after ?? -1) + 1;
  for await (const chunk of response) {
    const bytes: Buffer = chunk;
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      const end = newline < 0 ? bytes.length : newline;
      frameBytes += end - offset + (newline < 0 ? 0 : 1);
      if (frameBytes > maxEventFrameBytes) throw new HermesAdapterError('response_too_large', 200);
      used += bytes.copy(line, used, offset, end);
      if (newline < 0) break;
      offset = newline + 1;
      let field: string;
      try {
        field = decoder.decode(line.subarray(0, used > 0 && line[used - 1] === 13 ? used - 1 : used));
      } catch {
        throw new HermesAdapterError('invalid_response', 200);
      }
      used = 0;
      if (field.startsWith(':')) {
        if (field === ': stream closed') closed = true;
      } else if (field === '') {
        if (closed) {
          if (id !== undefined || data !== undefined) throw new HermesAdapterError('invalid_response', 200);
          return;
        }
        if (data !== undefined || id !== undefined) {
          if (data === undefined) throw new HermesAdapterError('invalid_response', 200);
          const payload = json(Buffer.from(data), 200);
          if (payload.run_id !== runId) throw new HermesAdapterError('identity_mismatch', 200);
          if (payload.event === 'replay.truncated' && id === undefined && typeof payload.oldest_retained_seq === 'number'
            && Number.isSafeInteger(payload.oldest_retained_seq) && payload.oldest_retained_seq > expected) {
            throw new HermesAdapterError('replay_truncated', 200);
          }
          if (id === undefined || !/^(?:0|[1-9][0-9]{0,15})$/.test(id) || !Number.isSafeInteger(payload.seq)
            || payload.seq !== Number(id) || typeof payload.event !== 'string' || !payload.event) {
            throw new HermesAdapterError('invalid_response', 200);
          }
          if (payload.seq !== expected) throw new HermesAdapterError('event_gap', 200);
          expected++;
          yield { ...payload, run_id: runId, seq: payload.seq, event: payload.event };
        }
        frameBytes = 0;
        data = undefined;
        id = undefined;
      } else {
        const colon = field.indexOf(':');
        const key = colon < 0 ? field : field.slice(0, colon);
        const value = colon < 0 ? '' : field.slice(colon + (field[colon + 1] === ' ' ? 2 : 1));
        if (key === 'data') data = data === undefined ? value : data + '\n' + value;
        else if (key === 'id' && id === undefined) id = value;
        else if (key !== 'event' && key !== 'retry') throw new HermesAdapterError('invalid_response', 200);
      }
    }
  }
  // Hermes also ends a slow subscriber's response without a close marker. Resume at the durable cursor.
  throw new HermesAdapterError('network_error');
}

export class HermesAdapter {
  readonly #origin: URL;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #request: Request;

  constructor(options: HermesAdapterOptions) {
    this.#origin = parseOrigin(options.origin);
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    if (!/^[\x21-\x7e]{1,1024}$/.test(options.token)
      || !Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 60_000) {
      throw new HermesAdapterError('invalid_input');
    }
    this.#token = options.token;
    this.#request = options.request ?? (this.#origin.protocol === 'https:' ? httpsRequest : httpRequest);
  }

  // The caller allocates and persists this ID within the deployment's authorized scope before attaching.
  async attach(nativeSessionId: string, title?: string, signal?: AbortSignal): Promise<{ nativeSessionId: string }> {
    this.#checkSessionId(nativeSessionId);
    if (title !== undefined && [...title].length > 100) throw new HermesAdapterError('invalid_input');
    const created = await this.#json('/api/sessions', [201, 409], signal, { id: nativeSessionId, title });
    let session = created.body.session;
    if (created.status === 409) {
      if (object(created.body.error)?.code !== 'session_exists') throw httpFailure(409);
      const found = await this.#json(`/api/sessions/${encodeURIComponent(nativeSessionId)}`, [200], signal);
      session = found.body.session;
    }
    if (object(session)?.id !== nativeSessionId) throw new HermesAdapterError('identity_mismatch');
    return { nativeSessionId };
  }

  async start(input: HermesStartInput, signal?: AbortSignal): Promise<{ nativeRunId: string; replayed: boolean }> {
    this.#checkSessionId(input.nativeSessionId);
    if (input.text.length > maxRequestBytes || !input.text.trim() || !requestKeyPattern.test(input.idempotencyKey)) {
      throw new HermesAdapterError('invalid_input');
    }
    const { body } = await this.#json('/v1/runs', [202], signal, { session_id: input.nativeSessionId, input: input.text },
      input.idempotencyKey);
    if (typeof body.run_id !== 'string' || !runIdPattern.test(body.run_id) || typeof body.replayed !== 'boolean') {
      throw new HermesAdapterError('invalid_response', 202);
    }
    return { nativeRunId: body.run_id, replayed: body.replayed };
  }

  async inspect(nativeRunId: string, nativeSessionId: string, signal?: AbortSignal): Promise<HermesRun> {
    this.#checkSessionId(nativeSessionId);
    if (!runIdPattern.test(nativeRunId)) throw new HermesAdapterError('invalid_input');
    const { body } = await this.#json(`/v1/runs/${nativeRunId}`, [200], signal);
    if (body.run_id !== nativeRunId || body.session_id !== nativeSessionId) {
      throw new HermesAdapterError('identity_mismatch', 200);
    }
    if (body.status === 'failed' && typeof body.error === 'string' && body.error.includes('harniqo_model_mismatch')) {
      return { nativeRunId, nativeSessionId, status: 'failed', diagnostic: 'model_mismatch' };
    }
    const usage = admissionUsage(body);
    const retainedModel = servedModelId(object(body.runtime)?.model);
    const model = retainedModel && usage.model && retainedModel !== usage.model ? undefined : retainedModel ?? usage.model;
    const identity = { nativeRunId, nativeSessionId, ...(model ? { model } : {}), ...(usage.tokens ? { tokens: usage.tokens } : {}) };
    if (body.status === 'completed') {
      if (typeof body.output !== 'string' || (Object.hasOwn(body, 'completed') && body.completed !== true)
        || (Object.hasOwn(body, 'partial') && body.partial !== false)
        || (Object.hasOwn(body, 'interrupted') && body.interrupted !== false)) {
        throw new HermesAdapterError('invalid_response', 200);
      }
      return { ...identity, status: 'completed', output: body.output };
    }
    if (!nonCompletedStatusSet.has(body.status)) throw new HermesAdapterError('invalid_response', 200);
    // Authority keeps the Run "running" during a blocking clarify call.
    const question = body.status === 'running' ? pendingQuestion(body) : undefined;
    if (question) return { ...identity, status: 'running', question };
    const approval = body.status === 'waiting_for_approval' ? pendingOutput(body) : undefined;
    return { ...identity, status: body.status as NonCompletedStatus, ...(approval ? { approval } : {}) };
  }

  async answerQuestion(nativeRunId: string, nativeSessionId: string, expected: HermesQuestion,
    answer: string | string[], expiresAtMs: number, signal?: AbortSignal): Promise<{ resolved: true }> {
    if (!validQuestion(expected) || !validAnswer(expected, answer) || !Number.isSafeInteger(expiresAtMs)
      || expiresAtMs <= Date.now() || expiresAtMs > Date.now() + 60_000) throw new HermesAdapterError('invalid_input');
    const deadline = AbortSignal.timeout(Math.max(1, expiresAtMs - Date.now()));
    const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
    const run = await this.inspect(nativeRunId, nativeSessionId, operation);
    const q = run.status === 'running' && run.question;
    if (!q || q.promptId !== expected.promptId || q.generation !== expected.generation || q.question !== expected.question
      || q.multiple !== expected.multiple || JSON.stringify(q.choices) !== JSON.stringify(expected.choices)
      || Date.now() >= expiresAtMs) throw new HermesAdapterError('conflict');
    const { body } = await this.#json(`/v1/runs/${nativeRunId}/clarify`, [200], operation,
      { request_id: q.promptId, execution_generation: q.generation, answer: text });
    if (body.status !== 'resolved' || body.run_id !== nativeRunId || body.prompt_id !== q.promptId) {
      throw new HermesAdapterError('identity_mismatch', 200);
    }
    return { resolved: true };
  }

  async respondApproval(nativeRunId: string, nativeSessionId: string, expected: HermesApproval,
    decision: 'allow' | 'deny', expiresAtMs: number, signal?: AbortSignal): Promise<{ resolved: true }> {
    if (!validOutputApproval(expected) || !['allow', 'deny'].includes(decision)
      || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now() || expiresAtMs > Date.now() + 45_000) {
      throw new HermesAdapterError('invalid_input');
    }
    const deadline = AbortSignal.timeout(Math.max(1, expiresAtMs - Date.now()));
    const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const run = await this.inspect(nativeRunId, nativeSessionId, operation);
    const current = run.status === 'waiting_for_approval' && run.approval;
    if (!current || current.promptId !== expected.promptId || current.generation !== expected.generation
      || current.parametersSha256 !== expected.parametersSha256 || Date.now() >= expiresAtMs) {
      throw new HermesAdapterError('conflict');
    }
    const { body } = await this.#json(`/v1/runs/${nativeRunId}/approval`, [200], operation, {
      request_id: current.promptId, execution_generation: current.generation, choice: decision === 'allow' ? 'once' : 'deny',
    });
    if (body.status !== 'resolved' || body.run_id !== nativeRunId || body.prompt_id !== current.promptId) {
      throw new HermesAdapterError('identity_mismatch', 200);
    }
    return { resolved: true };
  }

  /** Subscribe using the last durably recorded native seq. Null starts at the first event (seq 0). */
  async *followEvents(nativeRunId: string, after: number | null, signal?: AbortSignal,
    onOpen?: () => void): AsyncGenerator<HermesNativeEvent> {
    if (!runIdPattern.test(nativeRunId) || (after !== null && (!Number.isSafeInteger(after) || after < 0))) {
      throw new HermesAdapterError('invalid_input');
    }
    if (signal?.aborted) throw new HermesAdapterError('aborted');
    const timeout = new AbortController();
    const effectiveSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    const abortTimeout = () => timeout.abort();
    const headerTimer = setTimeout(abortTimeout, this.#timeoutMs);
    let response: IncomingMessage | undefined;
    try {
      response = await new Promise<IncomingMessage>((resolve, reject) => {
        const outgoing = this.#request(new URL(`/v1/runs/${nativeRunId}/events`, this.#origin), {
          method: 'GET', headers: { accept: 'text/event-stream', authorization: `Bearer ${this.#token}`,
            ...(after === null ? {} : { 'last-event-id': String(after) }) },
          signal: effectiveSignal, agent: false, maxHeaderSize: 8192, rejectUnauthorized: true, minVersion: 'TLSv1.2',
        }, resolve);
        outgoing.once('error', reject);
        outgoing.end();
      });
      clearTimeout(headerTimer);
      if (!response.statusCode) throw new HermesAdapterError('invalid_response');
      if (response.statusCode !== 200) throw httpFailure(response.statusCode);
      if (!/^text\/event-stream(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
        throw new HermesAdapterError('invalid_response', 200);
      }
      // Native keepalives arrive every 10s, even when model/tools are still running.
      response.setTimeout(Math.max(30_000, this.#timeoutMs), abortTimeout);
      onOpen?.();
      for await (const event of readNativeEvents(response, nativeRunId, after)) {
        effectiveSignal.throwIfAborted();
        yield event;
      }
      effectiveSignal.throwIfAborted();
    } catch (error) {
      if (signal?.aborted) throw new HermesAdapterError('aborted');
      if (timeout.signal.aborted) throw new HermesAdapterError('timeout');
      throw error instanceof HermesAdapterError ? error : new HermesAdapterError('network_error');
    } finally {
      clearTimeout(headerTimer);
      response?.destroy();
    }
  }

  // Only for a verified prior turn whose host has already fenced the writer.
  // On owner restart Hermes pauses this session behind the lost admission.
  async acknowledgeInterruption(nativeRunId: string, nativeSessionId: string, signal: AbortSignal): Promise<boolean> {
    this.#checkSessionId(nativeSessionId);
    if (!runIdPattern.test(nativeRunId)) throw new HermesAdapterError('invalid_input');
    const path = '/v1/runs/' + nativeRunId;
    const { body } = await this.#json(path, [200], signal);
    const { admission_id, execution_generation } = body;
    if (body.object !== 'hermes.run' || body.run_id !== nativeRunId || body.session_id !== nativeSessionId
      || typeof admission_id !== 'string' || !/^[0-9a-f]{32}$/u.test(admission_id)
      || !Number.isSafeInteger(execution_generation) || Number(execution_generation) < 1) return false;
    // Lost acknowledgement, or Hermes already recorded the interruption itself.
    if (body.status === 'interrupted' || body.status === 'failed' || body.status === 'cancelled') return true;
    if (body.status !== 'unknown') return false;
    const { body: receipt } = await this.#json(path + '/resolve-unknown', [200], signal,
      { admission_id, execution_generation });
    return receipt.run_id === nativeRunId && object(receipt.ref)?.session_id === nativeSessionId
      && receipt.admission_id === admission_id && receipt.execution_generation === execution_generation
      && receipt.status === 'terminal' && receipt.outcome === 'interrupted';
  }

  // Compare the transcript in native order. A session ID survives a rollback,
  // and a completed answer can be separated from its prompt by many tool steps.
  async verifyHistory(nativeSessionId:string, expected:Iterable<{
    matchesInput:(text:string)=>boolean; reply?:string;
  }>, signal:AbortSignal):Promise<boolean> {
    this.#checkSessionId(nativeSessionId);
    const turns=expected[Symbol.iterator]();
    let turn=turns.next(), input=false, answer:string|undefined, lastId=0;
    if (turn.done) return false;
    const complete=()=>!turn.done && (turn.value.reply===undefined ||
      (answer!==undefined && comparableText(answer)===comparableText(turn.value.reply)));
    for (let offset=0;;offset+=historyLimit) {
      signal.throwIfAborted();
      const {body,status}=await this.#json(
        '/api/sessions/'+encodeURIComponent(nativeSessionId)+'/messages?order=oldest&limit='+historyLimit+'&offset='+offset,
        [200,404],signal);
      if (status===404 || body.session_id!==nativeSessionId) return false;
      const page=object(body.pagination);
      if (!Array.isArray(body.data) || body.data.length>historyLimit || page?.order!=='oldest'
        || page.limit!==historyLimit || page.offset!==offset || page.returned!==body.data.length)
        throw new HermesAdapterError('invalid_response',200);
      for (const raw of body.data) {
        const message=object(raw);
        if (!message || typeof message.role!=='string') throw new HermesAdapterError('invalid_response',200);
        if (message.session_id!==undefined && message.session_id!==nativeSessionId) return false;
        if (typeof message.id!=='number' || !Number.isSafeInteger(message.id) || message.id<=lastId) return false;
        lastId=message.id;
        if (message.display_kind==='hidden') continue;
        if (message.role==='user') {
          if (input) {
            if (!complete()) return false;
            turn=turns.next();
          }
          if (turn.done || typeof message.content!=='string' || !turn.value.matchesInput(message.content)) return false;
          input=true;
          answer=undefined;
        } else if (message.role==='assistant') {
          if (!input) return false;
          answer=visibleToolCalls(message.tool_calls) ? undefined : assistantText(message.content) ?? answer;
        }
      }
      if (body.data.length<historyLimit) return input && complete() && !!turns.next().done;
    }
  }

  async readReply(run: HermesCompletedRun, signal?: AbortSignal): Promise<string | undefined> {
    this.#checkSessionId(run.nativeSessionId);
    if (!runIdPattern.test(run.nativeRunId) || run.status !== 'completed') throw new HermesAdapterError('invalid_input');
    const expected = comparableText(run.output);
    if (!expected) return undefined;
    const { body } = await this.#json(
      `/api/sessions/${encodeURIComponent(run.nativeSessionId)}/messages?limit=${historyLimit}&order=latest`,
      [200], signal);
    if (body.session_id !== run.nativeSessionId) throw new HermesAdapterError('identity_mismatch', 200);
    if (!Array.isArray(body.data) || body.data.length > historyLimit) {
      throw new HermesAdapterError('invalid_response', 200);
    }
    // Hermes returns latest pages in chronological order. Verify the most recent visible
    // assistant reply matches this run's output and stop at the next visible user boundary.
    for (let index = body.data.length - 1; index >= 0; index--) {
      const message = object(body.data[index]);
      if (!message || typeof message.role !== 'string') throw new HermesAdapterError('invalid_response', 200);
      if (message.display_kind === 'hidden') continue;
      if (message.role === 'user') break;
      if (message.role !== 'assistant' || visibleToolCalls(message.tool_calls)) continue;
      const text = assistantText(message.content);
      if (text !== undefined) return comparableText(text) === expected ? text : undefined;
    }
    return undefined;
  }

  #checkSessionId(nativeSessionId: string): void {
    if (!sessionIdPattern.test(nativeSessionId)) throw new HermesAdapterError('invalid_input');
  }

  #json(path: string, expected: readonly number[], signal?: AbortSignal, body?: Record<string, unknown>,
    idempotencyKey?: string): Promise<JsonResponse> {
    const payload = body && Buffer.from(JSON.stringify(body));
    if (payload && payload.length > maxRequestBytes) throw new HermesAdapterError('invalid_input');
    const deadline = AbortSignal.timeout(this.#timeoutMs);
    const effectiveSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const errorCode = (): HermesAdapterErrorCode => signal?.aborted ? 'aborted'
      : deadline.aborted ? 'timeout' : 'network_error';
    const headers = { accept: 'application/json', authorization: `Bearer ${this.#token}`,
      ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) };

    return new Promise<JsonResponse>((resolve, reject) => {
      if (effectiveSignal.aborted) {
        reject(new HermesAdapterError(errorCode()));
        return;
      }
      const outgoing = this.#request(new URL(path, this.#origin), {
        method: payload ? 'POST' : 'GET', headers, signal: effectiveSignal,
        agent: false, maxHeaderSize: 8192, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      }, async response => {
        try {
          const status = response.statusCode;
          if (!status) throw new HermesAdapterError('invalid_response');
          if (!expected.includes(status)) throw httpFailure(status);
          if (!/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
            throw new HermesAdapterError('invalid_response', status);
          }
          if (Number(response.headers['content-length']) > maxResponseBytes) {
            throw new HermesAdapterError('response_too_large', status);
          }
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            const bytes: Buffer = chunk;
            size += bytes.length;
            if (size > maxResponseBytes) throw new HermesAdapterError('response_too_large', status);
            chunks.push(bytes);
          }
          if (!response.complete || effectiveSignal.aborted) throw new HermesAdapterError(errorCode());
          resolve({ status, body: json(Buffer.concat(chunks, size), status) });
        } catch (error) {
          response.destroy();
          reject(error instanceof HermesAdapterError ? error : new HermesAdapterError(errorCode()));
        }
      });
      outgoing.once('error', () => reject(new HermesAdapterError(errorCode())));
      outgoing.end(payload);
    }).catch((error: unknown) => {
      throw error instanceof HermesAdapterError ? error : new HermesAdapterError(errorCode());
    });
  }
}
