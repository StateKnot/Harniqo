import { isPluginHarness, type HarnessId } from '../../../packages/client/harness-id.ts';
import { validManifest, validChunk, validOffset, validArtifacts } from './file-protocol.ts';
import type { InputManifest, FileProgress, ExecutionFile } from './file-protocol.ts';
import { validNativeCursor, validNativeEventPage } from './event-protocol.ts';
import type { NativeEventPage } from './event-protocol.ts';
import { isNativeDiagnostic, type NativeDiagnostic, validOutputApproval, validQuestion, validAnswer } from '../../../packages/adapters/hermes/adapter.ts';
import type { HermesQuestion, HermesApproval, HermesCompletedRun, HermesRun } from '@harniqo/hermes-adapter';
import type { AssignmentIdentity } from '../workbench-execution/index.ts';

// Only an authenticated, assignment-matched receipt may retire an unstarted
// attempt. Ordinary HTTP and transport errors never carry this guarantee.
export class RetiredRefusal extends Error {
  readonly diagnostic:NativeDiagnostic;
  constructor(reason:NativeDiagnostic) {super(reason);this.diagnostic=reason;}
}

export class RejectedOutput extends Error {}

export const HERMES_CONNECTOR_PATH = '/connector/v1/hermes';
export function connectorPaths(harness:HarnessId='hermes',outputApproval=false) {
  if (outputApproval) {
    if (harness==='octop') return {command:'/connector/v1/octop/approved',ready:'/connector/v1/octop/approved/ready'};
    if (harness==='opencode') return {command:'/connector/v1/opencode/approved',ready:'/connector/v1/opencode/approved/ready'};
    if (harness!=='openclaw') throw Error('invalid_approval_profile');
    return {command:'/connector/v1/openclaw/approved',ready:'/connector/v1/openclaw/approved/ready'};
  }
  if (harness==='opencode') return {command:'/connector/v1/opencode',ready:'/connector/v1/opencode/ready'};
  if (harness==='octop') return {command:'/connector/v1/octop',ready:'/connector/v1/octop/ready'};
  if (harness==='openclaw') return {command:'/connector/v1/openclaw',ready:'/connector/v1/openclaw/ready'};
  if (isPluginHarness(harness)) {
    const command='/connector/v1/plugins/'+harness;
    return {command,ready:command+'/ready'};
  }
  if (harness!=='hermes') throw Error('invalid_connector_harness');
  return {command:HERMES_CONNECTOR_PATH,ready:'/connector/v1/ready'};
}
export const HERMES_CONNECTOR_MAX_BYTES = 2 * 1024 * 1024;
export const HERMES_CONNECTOR_REPLY_LIMIT = 256 * 1024;

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const runId = /^run_[0-9a-f]{32}$/u;
const sessionId = /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,159}$/u;
const octopSession=/^octop:[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/u;
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u;
const identityIds = [
  'organizationId', 'projectId', 'principalId', 'runId', 'commandId', 'attemptId', 'workspaceId',
  'executionTargetId', 'deploymentRevisionId', 'configurationRevisionId', 'inputSnapshotId',
  'budgetPolicyId', 'runtimeInstanceId', 'harnessReleaseId', 'platformEpoch',
] as const;
const identityKeys = [...identityIds, 'instanceGeneration', 'leaseGeneration', 'nativeSessionId'];
const statuses = ['queued', 'running', 'waiting_for_approval', 'stopping', 'completed', 'failed',
  'cancelled', 'interrupted', 'unknown'];

export type ConnectorRequest = {
  version: 1;
  assignment: AssignmentIdentity;
} & (
  | { operation: 'open' | 'assert_live' | 'has_native_session'; payload: Record<string, never> }
  | { operation: 'attach'; payload: { nativeSessionId: string; title?: string } }
  | { operation: 'start'; payload: { nativeSessionId: string; text: string; idempotencyKey: string } }
  | { operation: 'prepare_inputs'; payload: InputManifest }
  | { operation: 'write_input'; payload: { uploadId: string; offset: number; data: string } }
  | { operation: 'seal_inputs' | 'list_artifacts'; payload: Record<string, never> }
  | { operation: 'read_artifact'; payload: { uploadId: string; offset: number } }
  | { operation: 'ack_artifacts'; payload: { files: ExecutionFile[] } }
  | { operation: 'lookup_start'; payload: { requestSha256: string } }
  | { operation: 'answer_question'; payload: { nativeRunId: string; nativeSessionId: string;
      question: HermesQuestion; answer: string | string[]; expiresAtMs: number } }
  | { operation: 'respond_approval'; payload: { nativeRunId: string; nativeSessionId: string;
      approval: HermesApproval; decision: 'allow' | 'deny'; expiresAtMs: number } }
  | { operation: 'inspect'; payload: { nativeRunId: string; nativeSessionId: string } }
  | { operation: 'read_native_events'; payload: { nativeRunId: string; after: number | null } }
  | { operation: 'read_reply'; payload: { run: HermesCompletedRun } }
  | { operation: 'confirm_terminal' | 'request_stop'; payload: { nativeRunId: string } }
);

export type ConnectorOperation = ConnectorRequest['operation'];
export type ConnectorTerminalProof = { nativeRunId: string; writerExited: true; servedModel?: string };
export type ConnectorResults = {
  prepare_inputs: { files: FileProgress[] };
  write_input: { offset: number };
  seal_inputs: { sealed: true };
  list_artifacts: { files: ExecutionFile[] };
  read_artifact: { data: string };
  ack_artifacts: { acknowledged: true; reclaimed: boolean };
  open: { allowed: boolean };
  assert_live: { live: boolean };
  has_native_session: { exists: true } | { exists: false; retired: true };
  attach: { nativeSessionId: string };
  start: { nativeRunId: string; replayed: boolean };
  lookup_start: { nativeRunId: string | null };
  inspect: HermesRun;
  answer_question: { resolved: true };
  respond_approval: { resolved: true };
  read_native_events: { nativeRunId: string; page: NativeEventPage };
  read_reply: { reply: string | null };
  confirm_terminal: { proof: ConnectorTerminalProof | null };
  request_stop: { proof: ConnectorTerminalProof | null };
};

export class HermesConnectorError extends Error {
  readonly code: 'invalid_configuration' | 'invalid_request' | 'invalid_response' | 'identity_mismatch'
    | 'access_denied' | 'unavailable' | 'timeout' | 'aborted' | 'tls_rejected' | 'unsupported_operation';

  constructor(code: HermesConnectorError['code']) {
    super(code);
    this.code = code;
    this.name = 'HermesConnectorError';
  }
}

export function connectorObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

export function parseAssignmentIdentity(value: unknown): AssignmentIdentity {
  const identity = connectorObject(value);
  if (!identity || !exactKeys(identity, identityKeys, ['configurationSha256'])
    || (Object.hasOwn(identity,'configurationSha256') && (typeof identity.configurationSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(identity.configurationSha256)))
    || !identityIds.every(key => typeof identity[key] === 'string' && uuid.test(identity[key]))
    || typeof identity.nativeSessionId !== 'string' || !sessionId.test(identity.nativeSessionId)
    || !['instanceGeneration', 'leaseGeneration'].every(key => Number.isSafeInteger(identity[key]) && Number(identity[key]) > 0)) {
    throw new HermesConnectorError('invalid_request');
  }
  return { ...identity } as AssignmentIdentity;
}

export function sameAssignment(expected: AssignmentIdentity, received: AssignmentIdentity): boolean {
  return expected.configurationSha256 === received.configurationSha256 && identityKeys.every(key => expected[key as keyof AssignmentIdentity] === received[key as keyof AssignmentIdentity]);
}

function nativeRun(value: unknown, assignment: AssignmentIdentity): HermesRun | undefined {
  const run = connectorObject(value);
  if (!run || !exactKeys(run, ['nativeRunId', 'nativeSessionId', 'status'], ['output', 'model', 'tokens', 'approval', 'question','diagnostic'])
    || typeof run.nativeRunId !== 'string' || !runId.test(run.nativeRunId)
    || run.nativeSessionId !== assignment.nativeSessionId || !statuses.includes(String(run.status))) return;
  if (Object.hasOwn(run,'diagnostic')) {
    if (run.status!=='failed' || (run.diagnostic !== 'execution_deadline' && !isNativeDiagnostic(run.diagnostic))) return;
    const session=assignment.nativeSessionId;
    const guarded=(run.diagnostic==='model_mismatch' || run.diagnostic==='execution_deadline') && ['harniqo_','agent:main:harniqo-'].some(
      prefix=>session.startsWith(prefix) && uuid.test(session.slice(prefix.length)));
    if (!guarded && !/^ses_[A-Za-z0-9]{26}$/u.test(session) && !octopSession.test(session)) return;
  }
  if (run.model !== undefined && (typeof run.model !== 'string' || !modelId.test(run.model) || run.model.includes('://'))) return;
  if (Object.hasOwn(run, 'question') && (run.status !== 'running' || !validQuestion(run.question))) return;
  if (Object.hasOwn(run, 'approval') && (run.status !== 'waiting_for_approval'
    || !validOutputApproval(run.approval) || run.approval.attemptId !== assignment.attemptId)) return;
  if (run.tokens !== undefined) {
    const tokens = connectorObject(run.tokens);
    if (!tokens || !['completed', 'failed', 'cancelled', 'interrupted'].includes(String(run.status))
      || !Object.keys(tokens).length || !exactKeys(tokens, [], ['input', 'output', 'total'])
      || !Object.values(tokens).every(count => typeof count === 'number' && Number.isSafeInteger(count) && count > 0)
      || typeof tokens.total === 'number' && (Number(tokens.input ?? 0) > tokens.total || Number(tokens.output ?? 0) > tokens.total)
      || typeof tokens.input === 'number' && typeof tokens.output === 'number' && typeof tokens.total === 'number'
        && tokens.input + tokens.output !== tokens.total) return;
  }
  if (run.status === 'completed' ? typeof run.output !== 'string' || run.output.length > HERMES_CONNECTOR_REPLY_LIMIT
    : run.output !== undefined) return;
  return { ...run } as HermesRun;
}

export function parseConnectorRequest(value: unknown): ConnectorRequest {
  const message = connectorObject(value);
  if (!message || !exactKeys(message, ['version', 'operation', 'assignment', 'payload']) || message.version !== 1) {
    throw new HermesConnectorError('invalid_request');
  }
  const assignment = parseAssignmentIdentity(message.assignment);
  const payload = connectorObject(message.payload);
  if (!payload) throw new HermesConnectorError('invalid_request');
  let valid = false;
  switch (message.operation) {
    case 'ack_artifacts':
      valid = exactKeys(payload, ['files']) && validArtifacts(payload.files);
      break;
    case 'prepare_inputs':
      valid = validManifest(payload) && payload.snapshotId === assignment.inputSnapshotId;
      break;
    case 'write_input':
      valid = exactKeys(payload, ['uploadId', 'offset', 'data']) && typeof payload.uploadId === 'string'
        && uuid.test(payload.uploadId) && validOffset(payload.offset) && validChunk(payload.data);
      break;
    case 'read_artifact':
      valid = exactKeys(payload, ['uploadId', 'offset']) && typeof payload.uploadId === 'string'
        && uuid.test(payload.uploadId) && validOffset(payload.offset);
      break;
    case 'seal_inputs':
    case 'list_artifacts':
    case 'open':
    case 'assert_live':
    case 'has_native_session':
      valid = exactKeys(payload, []);
      break;
    case 'attach':
      valid = exactKeys(payload, ['nativeSessionId'], ['title']) && payload.nativeSessionId === assignment.nativeSessionId
        && (payload.title === undefined || (typeof payload.title === 'string' && [...payload.title].length <= 100));
      break;
    case 'start':
      valid = exactKeys(payload, ['nativeSessionId', 'text', 'idempotencyKey'])
        && payload.nativeSessionId === assignment.nativeSessionId && payload.idempotencyKey === assignment.attemptId
        && typeof payload.text === 'string' && !!payload.text.trim() && payload.text.isWellFormed()
        && Buffer.byteLength(JSON.stringify({ session_id: payload.nativeSessionId, input: payload.text })) <= 64 * 1024;
      break;
    case 'answer_question':
      valid = exactKeys(payload, ['nativeRunId', 'nativeSessionId', 'question', 'answer', 'expiresAtMs'])
        && payload.nativeSessionId === assignment.nativeSessionId && typeof payload.nativeRunId === 'string'
        && runId.test(payload.nativeRunId) && validQuestion(payload.question) && validAnswer(payload.question, payload.answer)
        && typeof payload.expiresAtMs === 'number' && Number.isSafeInteger(payload.expiresAtMs)
        && payload.expiresAtMs > Date.now() && payload.expiresAtMs <= Date.now() + 60_000;
      break;
    case 'respond_approval':
      valid = exactKeys(payload, ['nativeRunId', 'nativeSessionId', 'approval', 'decision', 'expiresAtMs'])
        && payload.nativeSessionId === assignment.nativeSessionId && typeof payload.nativeRunId === 'string'
        && runId.test(payload.nativeRunId) && validOutputApproval(payload.approval)
        && payload.approval.attemptId === assignment.attemptId && (payload.decision === 'allow' || payload.decision === 'deny')
        && typeof payload.expiresAtMs === 'number' && Number.isSafeInteger(payload.expiresAtMs)
        && payload.expiresAtMs > Date.now() && payload.expiresAtMs <= Date.now() + 45_000;
      break;
    case 'inspect':
      valid = exactKeys(payload, ['nativeRunId', 'nativeSessionId']) && payload.nativeSessionId === assignment.nativeSessionId
        && typeof payload.nativeRunId === 'string' && runId.test(payload.nativeRunId);
      break;
    case 'read_native_events':
      valid = exactKeys(payload, ['nativeRunId', 'after']) && typeof payload.nativeRunId === 'string'
        && payload.nativeRunId.length === 36 && runId.test(payload.nativeRunId) && validNativeCursor(payload.after);
      break;
    case 'lookup_start':
      valid = exactKeys(payload, ['requestSha256']) && typeof payload.requestSha256 === 'string'
        && payload.requestSha256.length === 64 && /^[0-9a-f]{64}$/u.test(payload.requestSha256);
      break;
    case 'read_reply': {
      const run = nativeRun(payload.run, assignment);
      valid = exactKeys(payload, ['run']) && run?.status === 'completed';
      break;
    }
    case 'request_stop':
    case 'confirm_terminal':
      valid = exactKeys(payload, ['nativeRunId']) && typeof payload.nativeRunId === 'string' && runId.test(payload.nativeRunId);
      break;
  }
  if (!valid) throw new HermesConnectorError('invalid_request');
  return { ...message, assignment, payload: { ...payload } } as ConnectorRequest;
}

export function parseConnectorResponse<O extends ConnectorOperation>(request: {
  assignment: AssignmentIdentity; operation: O; payload: unknown;
}, value: unknown, harness?:Parameters<typeof connectorPaths>[0]): ConnectorResults[O] {
  const response = connectorObject(value);
  if (!response || !exactKeys(response, ['version', 'assignment', 'result']) || response.version !== 1) {
    throw new HermesConnectorError('invalid_response');
  }
  let returned: AssignmentIdentity;
  try { returned = parseAssignmentIdentity(response.assignment); }
  catch { throw new HermesConnectorError('invalid_response'); }
  if (!sameAssignment(request.assignment, returned)) throw new HermesConnectorError('identity_mismatch');
  const result = connectorObject(response.result);
  if (!result) throw new HermesConnectorError('invalid_response');
  if (request.operation==='list_artifacts' && ((!harness || harness==='hermes' || harness==='openclaw')
    || (harness==='opencode' && /^ses_[A-Za-z0-9]{26}$/u.test(returned.nativeSessionId))
    || (harness==='octop' && octopSession.test(returned.nativeSessionId)))
    && exactKeys(result,['rejected']) && result.rejected==='file_boundary') throw new RejectedOutput('file_boundary');
  if (((harness==='opencode' && /^ses_[A-Za-z0-9]{26}$/u.test(returned.nativeSessionId))
    || (harness==='octop' && octopSession.test(returned.nativeSessionId)))
    && exactKeys(result,['refused','retired']) && result.retired===true && isNativeDiagnostic(result.refused)
    && ['open','assert_live','has_native_session','attach','start','lookup_start','prepare_inputs','write_input','seal_inputs'].includes(request.operation)) {
    throw new RetiredRefusal(result.refused);
  }
  let valid = false;
  switch (request.operation) {
    case 'answer_question':
    case 'respond_approval':
      valid = exactKeys(result, ['resolved']) && result.resolved === true;
      break;
    case 'ack_artifacts':
      valid = exactKeys(result, ['acknowledged', 'reclaimed']) && result.acknowledged === true
        && typeof result.reclaimed === 'boolean';
      break;
    case 'prepare_inputs':
      valid = exactKeys(result, ['files']) && Array.isArray(result.files) && result.files.length <= 16
        && result.files.every(f => { const row = connectorObject(f); return !!row && exactKeys(row, ['uploadId', 'offset'])
          && typeof row.uploadId === 'string' && uuid.test(row.uploadId) && validOffset(row.offset); });
      break;
    case 'write_input':
      valid = exactKeys(result, ['offset']) && validOffset(result.offset);
      break;
    case 'seal_inputs':
      valid = exactKeys(result, ['sealed']) && result.sealed === true;
      break;
    case 'list_artifacts':
      valid = exactKeys(result, ['files']) && validArtifacts(result.files);
      break;
    case 'read_artifact':
      valid = exactKeys(result, ['data']) && validChunk(result.data);
      break;
    case 'open':
      valid = exactKeys(result, ['allowed']) && typeof result.allowed === 'boolean';
      break;
    case 'assert_live':
      valid = exactKeys(result, ['live']) && typeof result.live === 'boolean';
      break;
    case 'has_native_session':
      valid = (exactKeys(result, ['exists']) && result.exists === true)
        || (exactKeys(result, ['exists', 'retired']) && result.exists === false && result.retired === true);
      break;
    case 'attach':
      valid = exactKeys(result, ['nativeSessionId']) && result.nativeSessionId === request.assignment.nativeSessionId;
      break;
    case 'start':
      valid = exactKeys(result, ['nativeRunId', 'replayed']) && typeof result.nativeRunId === 'string'
        && runId.test(result.nativeRunId) && typeof result.replayed === 'boolean';
      break;
    case 'inspect': {
      const run = nativeRun(result, request.assignment);
      valid = !!run && run.nativeRunId === (request.payload as { nativeRunId: string }).nativeRunId;
      break;
    }
    case 'read_native_events': {
      const payload = request.payload as { nativeRunId: string; after: number | null };
      if (result.nativeRunId !== payload.nativeRunId) throw new HermesConnectorError('identity_mismatch');
      valid = exactKeys(result, ['nativeRunId', 'page']) && validNativeEventPage(result.page, payload.after, payload.nativeRunId);
      break;
    }
    case 'lookup_start':
      valid = exactKeys(result, ['nativeRunId']) && (result.nativeRunId === null
        || typeof result.nativeRunId === 'string' && result.nativeRunId.length === 36 && runId.test(result.nativeRunId));
      break;
    case 'read_reply':
      valid = exactKeys(result, ['reply']) && (result.reply === null
        || (typeof result.reply === 'string' && result.reply.length <= HERMES_CONNECTOR_REPLY_LIMIT));
      break;
    case 'request_stop':
    case 'confirm_terminal': {
      const proof = connectorObject(result.proof);
      valid = exactKeys(result, ['proof']) && (result.proof === null || !!proof
        && exactKeys(proof, ['nativeRunId', 'writerExited'], ['servedModel'])
        && proof.nativeRunId === (request.payload as { nativeRunId: string }).nativeRunId && proof.writerExited === true
        && (proof.servedModel === undefined || typeof proof.servedModel === 'string'
          && modelId.test(proof.servedModel) && !proof.servedModel.includes('://')));
      break;
    }
  }
  if (!valid) throw new HermesConnectorError('invalid_response');
  return { ...result } as ConnectorResults[O];
}
