import type { HermesAdapter, HermesNativeEvent } from '../../../packages/adapters/hermes/adapter.ts';
import { HermesAdapterError } from '../../../packages/adapters/hermes/adapter.ts';
import { childOutcome, EVENT_PAGE_BYTES, EVENT_PAGE_LIMIT, validNativeText, validToolId, validToolName } from '../../control-plane/workbench-connector/event-protocol.ts';
import type { NativeEventPage } from '../../control-plane/workbench-connector/event-protocol.ts';
import { HermesConnectorError } from '../../control-plane/workbench-connector/protocol.ts';

function project(event: HermesNativeEvent): NativeEventPage['events'][number] | undefined {
  const { seq, run_id } = event;
  // Preserve the boundary frame so the consumer can record the capture limit.
  if (seq >= 32768) return { seq };
  if (event.event === 'message.delta' && event.delta !== '') {
    return validNativeText(event.delta) ? { seq, text: event.delta, record: {seq,run_id,event:event.event} } : undefined;
  }
  if ((event.event === 'subagent.start' || event.event === 'subagent.complete') && validToolName(event.subagent_id)) {
    const status = event.event === 'subagent.complete' && typeof event.status === 'string'
      && (event.status === 'error' || childOutcome(event.status) === event.status) ? event.status : undefined;
    return { seq, record: {seq,run_id,event:event.event,subagent_id:event.subagent_id,...(status && {status})},
      child: { id: event.subagent_id,
      status: event.event === 'subagent.start' ? 'started' : childOutcome(event.status) } };
  }
  if (event.event === 'tool.started' && validToolId(event.tool_call_id) && validToolName(event.tool)) {
    return { seq, record: {seq,run_id,event:event.event,tool_call_id:event.tool_call_id,tool:event.tool}, start: { id: event.tool_call_id, name: event.tool } };
  }
  if (event.event === 'tool.completed' && validToolId(event.tool_call_id) && typeof event.error === 'boolean'
    && typeof event.duration === 'number' && Number.isFinite(event.duration) && event.duration >= 0 && event.duration <= 604800) {
    return { seq, record: {seq,run_id,event:event.event,tool_call_id:event.tool_call_id,
        error:event.error,duration:event.duration,...(validToolName(event.tool) && {tool:event.tool})},
      tool: { id: event.tool_call_id, outcome: event.error ? 'failed' : 'succeeded',
      elapsedMs: Math.round(event.duration * 1000) } };
  }
  return { seq: event.seq };
}

export async function readNativeEventPage(hermes: Pick<HermesAdapter, 'followEvents'>, nativeRunId: string,
  after: number | null, signal: AbortSignal): Promise<NativeEventPage> {
  signal.throwIfAborted();
  const deadline = AbortSignal.timeout(750);
  const effective = AbortSignal.any([signal, deadline]);
  const events: NativeEventPage['events'] = [];
  // Reserve the longest envelope and count JSON-escaped bytes, including delimiters.
  let bytes = Buffer.byteLength(JSON.stringify({ events: [], state: 'unavailable' }));
  let expected = (after ?? -1) + 1;
  let opened = false;
  try {
    for await (const event of hermes.followEvents(nativeRunId, after, effective, () => { opened = true; })) {
      effective.throwIfAborted();
      if (event.run_id !== nativeRunId) throw new HermesConnectorError('identity_mismatch');
      if (event.seq !== expected++) return { events, state: 'truncated' };
      const row = project(event);
      if (!row) return { events, state: 'unavailable' };
      bytes += Buffer.byteLength(JSON.stringify(row)) + (events.length ? 1 : 0);
      if (bytes > EVENT_PAGE_BYTES) return { events, state: events.length ? 'more' : 'unavailable' };
      events.push(row);
      if (events.length === EVENT_PAGE_LIMIT) return { events, state: 'more' };
    }
    effective.throwIfAborted();
    return { events, state: 'closed' };
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) return { events, state: opened ? 'idle' : 'unavailable' };
    if (error instanceof HermesConnectorError) throw error;
    if (error instanceof HermesAdapterError) {
      if (error.code === 'identity_mismatch' || error.code === 'unsupported_operation') throw new HermesConnectorError(error.code);
      if (error.code === 'replay_truncated' || error.code === 'event_gap') return { events, state: 'truncated' };
    }
    return { events, state: 'unavailable' };
  }
}
