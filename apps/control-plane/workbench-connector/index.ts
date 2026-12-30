import { type HarnessId } from '../../../packages/client/harness-id.ts';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { isAbsolute } from 'node:path';
import { createSecureContext } from 'node:tls';
import type { AssignmentIdentity, OpenAuthorizedExecution } from '../workbench-execution/index.ts';
import {
  HERMES_CONNECTOR_MAX_BYTES, connectorPaths, HermesConnectorError,
  connectorObject, parseAssignmentIdentity, parseConnectorRequest, parseConnectorResponse,
} from './protocol.ts';
import type { ConnectorOperation, ConnectorRequest, ConnectorResults } from './protocol.ts';
import { HERMES_FILE_PROTOCOL_VERSION } from './file-protocol.ts';
import { HERMES_EVENT_PROTOCOL_VERSION } from './event-protocol.ts';

export { HermesConnectorError } from './protocol.ts';

export type HermesConnectorOptions = {
  outputApproval?:true;
  harness?: HarnessId;
  origin: string;
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
  timeoutMs?: number;
};

export type HermesConnectorFiles = {
  outputApproval?:true;
  harness?: HarnessId;
  origin: string;
  caFile: string;
  certFile: string;
  keyFile: string;
  timeoutMs?: number;
};

const tlsCodes = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

function connectorOrigin(value: unknown): URL {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/[^/@?#\\\s\p{Cc}]+\/?$/u.test(value)) {
    throw new HermesConnectorError('invalid_configuration');
  }
  const origin = URL.parse(value);
  if (!origin?.hostname || origin.protocol !== 'https:' || origin.pathname !== '/') {
    throw new HermesConnectorError('invalid_configuration');
  }
  return origin;
}

function credentials(options: HermesConnectorOptions) {
  if (!Buffer.isBuffer(options.ca) || !Buffer.isBuffer(options.cert) || !Buffer.isBuffer(options.key)
    || options.ca.length < 1 || options.ca.length > 256 * 1024 || options.cert.length < 1
    || options.cert.length > 64 * 1024 || options.key.length < 1 || options.key.length > 32 * 1024) {
    throw new HermesConnectorError('invalid_configuration');
  }
  const tls = { ca: Buffer.from(options.ca), cert: Buffer.from(options.cert), key: Buffer.from(options.key), minVersion: 'TLSv1.2' as const };
  try { createSecureContext(tls); }
  catch { throw new HermesConnectorError('invalid_configuration'); }
  return tls;
}

export type HermesConnectorClient = OpenAuthorizedExecution & {
  ready(signal: AbortSignal): Promise<{ binding: Record<string, unknown>; ready: boolean; acceptsInputs: boolean; components?: unknown; configurationSha256?: string; supportsNativeEvents?: true }>;
  lookupStart(identity: AssignmentIdentity, requestSha256: string, signal: AbortSignal):
    Promise<ConnectorResults['lookup_start']>;
};

export function createHermesConnector(options: HermesConnectorOptions): HermesConnectorClient {
  const origin = connectorOrigin(options.origin);
  const endpoint=connectorPaths(options.harness,options.outputApproval);
  const tls = credentials(options);
  const timeoutMs = options.timeoutMs ?? 8000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 25_000) {
    throw new HermesConnectorError('invalid_configuration');
  }
  // A cold OpenClaw sessions.create may need the full assignment budget.
  // The caller's deadline and any explicit connector limit still apply.
  const attachTimeoutMs = options.harness === 'openclaw' ? options.timeoutMs ?? 25_000 : timeoutMs;

  async function exchange(message: ConnectorRequest | undefined, signal: AbortSignal): Promise<unknown> {
    const data = message === undefined ? undefined : Buffer.from(JSON.stringify(message));
    if (data && data.length > HERMES_CONNECTOR_MAX_BYTES) throw new HermesConnectorError('invalid_request');
    const timeout = AbortSignal.timeout(message?.operation === 'attach' ? attachTimeoutMs : timeoutMs);
    const effective = AbortSignal.any([signal, timeout]);
    const transportCode = () => signal.aborted ? 'aborted' : timeout.aborted ? 'timeout' : 'unavailable';
    return new Promise<unknown>((resolve, reject) => {
      if (effective.aborted) { reject(new HermesConnectorError(transportCode())); return; }
      const outgoing = httpsRequest(new URL(data ? endpoint.command : endpoint.ready, origin), {
        ...tls, rejectUnauthorized: true, method: data ? 'POST' : 'GET', agent: false, maxHeaderSize: 8192, signal: effective,
        headers: { 'content-type': 'application/json', accept: 'application/json', ...(data ? { 'content-length': data.length, 'x-harniqo-run-tokens': '1' }
          : { 'x-harniqo-configuration-proof': '1', 'x-harniqo-component-handshake': '1', 'x-harniqo-event-protocol': String(HERMES_EVENT_PROTOCOL_VERSION) }),
          'cache-control': 'no-store', connection: 'close' },
      }, async response => {
        try {
          if (response.statusCode === 401 || response.statusCode === 403) throw new HermesConnectorError('access_denied');
          if ((response.statusCode !== 200 && response.statusCode !== 409 && response.statusCode !== 422)
            || !/^application\/json(?:\s*;|$)/iu.test(response.headers['content-type'] ?? '')) {
            throw new HermesConnectorError('invalid_response');
          }
          if (Number(response.headers['content-length']) > HERMES_CONNECTOR_MAX_BYTES) throw new HermesConnectorError('invalid_response');
          let size = 0;
          const chunks: Buffer[] = [];
          for await (const chunk of response) {
            const bytes: Buffer = chunk;
            size += bytes.length;
            if (size > HERMES_CONNECTOR_MAX_BYTES) throw new HermesConnectorError('invalid_response');
            chunks.push(bytes);
          }
          if (!response.complete || effective.aborted) throw new HermesConnectorError(transportCode());
          let json: unknown;
          try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
          catch { throw new HermesConnectorError('invalid_response'); }
          if (response.statusCode === 409 || response.statusCode === 422) {
            const expected = response.statusCode === 409 ? 'identity_mismatch' : 'unsupported_operation';
            const error = connectorObject(json);
            throw new HermesConnectorError(error && Object.keys(error).join(',') === 'error'
              && error.error === expected ? expected : 'invalid_response');
          }
          resolve(json);
        } catch (error) {
          response.destroy();
          reject(error instanceof HermesConnectorError ? error : new HermesConnectorError(transportCode()));
        }
      });
      outgoing.once('error', (error: NodeJS.ErrnoException) => {
        reject(new HermesConnectorError(tlsCodes.has(error.code ?? '') ? 'tls_rejected' : transportCode()));
      });
      outgoing.end(data);
    });
  }

  async function probe(signal: AbortSignal) {
    const result = connectorObject(await exchange(undefined, signal));
    const binding = connectorObject(result?.binding);
    if (!result || result.version !== 1 || typeof result.ready !== 'boolean'
      || !Object.keys(result).every(key => ['version', 'binding', 'ready', 'components', 'configurationSha256', 'acceptsInputs', 'fileProtocolVersion', 'eventProtocolVersion'].includes(key))
      || (result.configurationSha256 !== undefined && (!result.ready || typeof result.configurationSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(result.configurationSha256)))
      || (result.eventProtocolVersion !== undefined && result.eventProtocolVersion !== HERMES_EVENT_PROTOCOL_VERSION)
      || (result.acceptsInputs !== undefined && typeof result.acceptsInputs !== 'boolean')
      || (result.acceptsInputs === true ? result.fileProtocolVersion !== HERMES_FILE_PROTOCOL_VERSION
        : result.fileProtocolVersion !== undefined) || !binding) {
      throw new HermesConnectorError('invalid_response');
    }
    const identity = parseAssignmentIdentity({
      ...binding, inputSnapshotId: binding.inputSnapshotId ?? '00000000-0000-4000-8000-000000000004', runId: '00000000-0000-4000-8000-000000000001',
      commandId: '00000000-0000-4000-8000-000000000002', attemptId: '00000000-0000-4000-8000-000000000003',
      leaseGeneration: 1, nativeSessionId: 'status',
    });
    if (Object.keys(binding).length !== Object.keys(identity).length - (binding.inputSnapshotId ? 5 : 6)) throw new HermesConnectorError('invalid_response');
    const acceptsInputs = result.acceptsInputs === true;
    const supportsNativeEvents = result.eventProtocolVersion === HERMES_EVENT_PROTOCOL_VERSION;
    return { binding, ready: result.ready, acceptsInputs, ...(result.components !== undefined ? { components: result.components } : {}), ...(typeof result.configurationSha256 === 'string' ? { configurationSha256: result.configurationSha256 } : {}), ...(supportsNativeEvents ? { supportsNativeEvents: true as const } : {}) };
  }

  // A heartbeat may overlap an active writer. Wait for the latest negotiation
  // instead of invalidating its approval or falling back to a text-only Run.
  type Capabilities = { files: boolean; events: boolean };
  let capabilities: Promise<Capabilities | undefined> = Promise.resolve({ files: false, events: false });
  const openExecution: OpenAuthorizedExecution = async (untrustedIdentity, signal) => {
    const assignment = Object.freeze(parseAssignmentIdentity(untrustedIdentity));
    const invoke = async <O extends ConnectorOperation>(operation: O, payload: unknown, operationSignal: AbortSignal) => {
      const parsed = parseConnectorRequest({ version: 1, assignment, operation, payload });
      return parseConnectorResponse<O>({ ...parsed, operation }, await exchange(parsed, operationSignal),options.harness);
    };
    let negotiation, supported;
    do {
      negotiation = capabilities;
      supported = await negotiation;
    } while (negotiation !== capabilities && !signal.aborted);
    if (supported === undefined) throw new HermesConnectorError('unavailable');
    if (!(await invoke('open', {}, signal)).allowed) return null;
    return {
      identity: assignment,
      ...(supported.events ? { readNativeEvents: async (nativeRunId: string, after: number | null, operationSignal: AbortSignal) =>
        (await invoke('read_native_events', { nativeRunId, after }, operationSignal)).page } : {}),
      ...(supported.files ? { files: {
        prepare: (manifest, opSignal) => invoke('prepare_inputs', manifest, opSignal),
        write: (uploadId, offset, data, opSignal) => invoke('write_input', { uploadId, offset, data }, opSignal),
        seal: opSignal => invoke('seal_inputs', {}, opSignal),
        listArtifacts: opSignal => invoke('list_artifacts', {}, opSignal),
        readArtifact: (uploadId, offset, opSignal) => invoke('read_artifact', { uploadId, offset }, opSignal),
        acknowledgeArtifacts: (files, opSignal) => invoke('ack_artifacts', { files }, opSignal),
      } } : {}),
      assertLive: async operationSignal => (await invoke('assert_live', {}, operationSignal)).live,
      hasNativeSession: async operationSignal => (await invoke('has_native_session', {}, operationSignal)).exists,
      confirmTerminal: async (nativeRunId, operationSignal) => (await invoke('confirm_terminal', { nativeRunId }, operationSignal)).proof,
      requestStop: async (nativeRunId, operationSignal) => (await invoke('request_stop', { nativeRunId }, operationSignal)).proof,
      hermes: {
        attach: (nativeSessionId, title, operationSignal = signal) => invoke('attach', {
          nativeSessionId, ...(title === undefined ? {} : { title }),
        }, operationSignal),
        start: (input, operationSignal = signal) => invoke('start', input, operationSignal),
        inspect: (nativeRunId, nativeSessionId, operationSignal = signal) => invoke('inspect', { nativeRunId, nativeSessionId }, operationSignal),
        answerQuestion: (nativeRunId, nativeSessionId, question, answer, expiresAtMs, operationSignal = signal) =>
          invoke('answer_question', { nativeRunId, nativeSessionId, question, answer, expiresAtMs }, operationSignal),
        respondApproval: (nativeRunId, nativeSessionId, approval, decision, expiresAtMs, operationSignal = signal) =>
          invoke('respond_approval', { nativeRunId, nativeSessionId, approval, decision, expiresAtMs }, operationSignal),
        readReply: async ({ tokens: _tokens, ...run }, operationSignal = signal) => (await invoke('read_reply', { run }, operationSignal)).reply ?? undefined,
      },
    };
  };
  return Object.assign(openExecution, {
    async lookupStart(identity: AssignmentIdentity, requestSha256: string, signal: AbortSignal) {
      const message = parseConnectorRequest({ version: 1, assignment: identity,
        operation: 'lookup_start', payload: { requestSha256 } });
      return parseConnectorResponse({ ...message, operation: 'lookup_start' }, await exchange(message, signal),options.harness);
    },
    ready(signal: AbortSignal) {
      const status = probe(signal);
      capabilities = status.then(info => ({ files: info.acceptsInputs, events: !!info.supportsNativeEvents }), () => undefined);
      return status;
    },
  });
}

async function readCredential(path: string, secret: boolean): Promise<Buffer> {
  if (!isAbsolute(path)) throw new HermesConnectorError('invalid_configuration');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 256 * 1024
      || (process.platform !== 'win32' && ((stat.mode & (secret ? 0o077 : 0o022)) !== 0
        || (secret && stat.uid !== process.getuid?.())))) throw new HermesConnectorError('invalid_configuration');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function loadHermesConnector(options: HermesConnectorFiles): Promise<HermesConnectorClient> {
  try {
    const [ca, cert, key] = await Promise.all([
      readCredential(options.caFile, false), readCredential(options.certFile, false), readCredential(options.keyFile, true),
    ]);
    return createHermesConnector({ origin: options.origin, ca, cert, key,
      ...(options.outputApproval?{outputApproval:true}:{}),
      ...(options.harness===undefined?{}:{harness:options.harness}),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
  } catch {
    throw new HermesConnectorError('invalid_configuration');
  }
}
