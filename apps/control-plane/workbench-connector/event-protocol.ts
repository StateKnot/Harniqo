import { contractValidator } from '../../../packages/contracts/validation.ts';

export const HERMES_EVENT_PROTOCOL_VERSION = 3;
export const EVENT_PAGE_LIMIT = 32;
export const EVENT_PAGE_BYTES = 256 * 1024;

const childStates = ['completed','failed','timeout','cancelled','unknown'] as const;

export function childOutcome(status: unknown) {
  if (status === 'error') return 'failed';
  return childStates.find(state => state === status) ?? 'unknown';
}

export type NativeLog = { seq: number; run_id: string; event: string; tool_call_id?: string; tool?: string;
  status?: string; subagent_id?: string; error?: boolean; duration?: number };
const validLog = contractValidator<NativeLog>('HermesLogRecord');

export function matchesLog(log: NativeLog, source: { type: string; payload: Record<string, unknown> }) {
  const p = source.payload;
  switch (log.event) {
    case 'message.delta': return source.type === 'text.preview_delta';
    case 'tool.started': return source.type === log.event && log.tool === p.tool_name && log.tool_call_id === p.tool_call_id;
    case 'tool.completed': return source.type === log.event && log.tool_call_id === p.tool_call_id
      && (log.error ? 'failed' : 'succeeded') === p.outcome && Math.round(log.duration! * 1000) === p.elapsed_ms;
    case 'subagent.start':
    case 'subagent.complete': return source.type === 'subtask.updated' && log.subagent_id === p.subtask_id
      && (log.event === 'subagent.start' ? 'started' : childOutcome(log.status)) === p.status;
    default: return false;
  }
}

export type NativeEventPage = {
  events: { seq: number; record?: NativeLog; text?: string; start?: { id: string; name: string };
    child?: { id: string; status: 'started' | typeof childStates[number] };
    tool?: { id: string; outcome: 'succeeded' | 'failed'; elapsedMs: number } }[];
  state: 'more' | 'idle' | 'closed' | 'truncated' | 'unavailable';
};

export function nativeProgress(row: NativeEventPage['events'][number], attemptId: string) {
  if (row.child) return { type: 'subtask.updated', payload: { subtask_id: row.child.id, status: row.child.status } };
  if (row.start) return { type: 'tool.started', payload: {
    tool_call_id: row.start.id, tool_name: row.start.name, parameters_observed: false,
  } };
  if (row.tool) return { type: 'tool.completed', payload: {
    tool_call_id: row.tool.id, outcome: row.tool.outcome, elapsed_ms: row.tool.elapsedMs,
  } };
  if (row.text) return { type: 'text.preview_delta', payload: { block_id: attemptId, text: row.text } };
}

export function validToolName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value);
}

export function validNativeCursor(value: unknown): value is number | null {
  return value === null || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validNativeText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 131072
    && value.isWellFormed() && !value.includes('\u0000') && [...value].length <= 65536;
}

export function validToolId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value.isWellFormed()
    && !/[\p{Cc}\p{Cf}]/u.test(value) && [...value].length <= 256;
}

export function validNativeEventPage(value: unknown, after: unknown, runId: string): value is NativeEventPage {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !validNativeCursor(after)) return false;
  const page = value as Record<string, unknown>;
  if (Object.keys(page).sort().join(',') !== 'events,state' || typeof page.state !== 'string'
    || !['more', 'idle', 'closed', 'truncated', 'unavailable'].includes(page.state)
    || !Array.isArray(page.events) || page.events.length > EVENT_PAGE_LIMIT
    || page.state === 'more' && !page.events.length) return false;
  let expected = (after ?? -1) + 1;
  for (const row of page.events) {
    if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.seq) || row.seq !== expected++) return false;
    if ('record' in row) {
      const log = row.record;
      const event = nativeProgress(row, '');
      if (!event || !validLog(log) || log.seq !== row.seq || log.run_id !== runId || !matchesLog(log,event)) return false;
    }
    const fields = Object.keys(row).filter(field => field !== 'record').sort().join(',');
    if (fields === 'seq') continue;
    if (fields === 'seq,text' && validNativeText(row.text)) continue;
    if (fields === 'seq,start' && row.start && Object.keys(row.start).sort().join(',') === 'id,name'
      && validToolId(row.start.id) && validToolName(row.start.name)) continue;
    if (fields === 'child,seq' && row.child && Object.keys(row.child).sort().join(',') === 'id,status'
      && validToolName(row.child.id) && (row.child.status === 'started' || childStates.includes(row.child.status))) continue;
    const tool = row.tool;
    if (fields !== 'seq,tool' || !tool || typeof tool !== 'object' || Array.isArray(tool)
      || Object.keys(tool).sort().join(',') !== 'elapsedMs,id,outcome' || !validToolId(tool.id)
      || !['succeeded', 'failed'].includes(tool.outcome) || !Number.isSafeInteger(tool.elapsedMs)
      || tool.elapsedMs < 0 || tool.elapsedMs > 604800000) return false;
  }
  return Buffer.byteLength(JSON.stringify(page)) <= EVENT_PAGE_BYTES;
}
