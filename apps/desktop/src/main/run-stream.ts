// The control plane sends persisted envelopes as SSE events and heartbeat comments between events.
// Retain only one unfinished frame and a bounded batch, including when a proxy combines many writes.
export type RunStreamFrame = { seq: number; envelope: Record<string, unknown> };

export class WorkbenchError extends Error {}

const maxFrameChars = 2 * 1024 * 1024;

export async function* runStreamFrames(response: Response, signal: AbortSignal): AsyncGenerator<RunStreamFrame[]> {
  if (!/^text\/event-stream(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '') || !response.body) {
    await response.body?.cancel();
    throw new WorkbenchError('invalid_workbench_response');
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '';
  let data: string[] = [];
  let id: string | undefined;
  let size = 0;
  let sawCR = false;
  let heartbeat = false;
  function finishLine(text: string): RunStreamFrame | 'heartbeat' | undefined {
    if (text !== '') {
      heartbeat = size === 0 && text === ': heartbeat';
      size += text.length + 1;
      if (size > maxFrameChars) throw new WorkbenchError('invalid_workbench_response');
      if (text.startsWith(':')) return;
      const colon = text.indexOf(':');
      const field = colon < 0 ? text : text.slice(0, colon);
      const value = colon < 0 ? '' : text.slice(colon + 1).replace(/^ /u, '');
      if (field === 'id') id = value;
      if (field === 'data') data.push(value);
      return;
    }
    size = 0;
    if (heartbeat) {
      heartbeat = false;
      return 'heartbeat';
    }
    if (!data.length) {
      if (id !== undefined) throw new WorkbenchError('invalid_workbench_response');
      return;
    }
    const seq = Number(id);
    if (!id || !/^[1-9]\d{0,15}$/u.test(id) || !Number.isSafeInteger(seq)) throw new WorkbenchError('invalid_workbench_response');
    const envelope: unknown = JSON.parse(data.join('\n'));
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new WorkbenchError('invalid_workbench_response');
    data = [];
    id = undefined;
    return { seq, envelope: envelope as Record<string, unknown> };
  }
  try {
    for (;;) {
      signal.throwIfAborted();
      // The control plane sends heartbeats every three seconds, so a silent peer cannot
      // pin a renderer pull indefinitely even when TCP has not reported a disconnect.
      const idle = setTimeout(cancel, 15_000);
      const part = await reader.read().finally(() => clearTimeout(idle));
      signal.throwIfAborted();
      if (part.done) {
        // Only a blank line commits an event. A disconnect may leave part of
        // a UTF-8 character buffered in the decoder. Discard it with the tail.
        return;
      }
      const chunk = decoder.decode(part.value, { stream: true });
      const batch: RunStreamFrame[] = [];
      let receivedHeartbeat = false;
      let start = 0;
      for (const match of chunk.matchAll(/[\r\n]/gu)) {
        const index = match.index!;
        if (sawCR && start === index && match[0] === '\n') {
          sawCR = false;
        } else {
          const frame = finishLine(line + chunk.slice(start, index));
          line = '';
          if (frame === 'heartbeat') receivedHeartbeat = true;
          else if (frame) batch.push(frame);
          sawCR = match[0] === '\r';
          if (batch.length === 32) yield batch.splice(0);
        }
        start = index + 1;
      }
      if (chunk.length > start) {
        line += chunk.slice(start);
        sawCR = false;
        if (size + line.length > maxFrameChars) throw new WorkbenchError('invalid_workbench_response');
      }
      // An empty batch confirms a live idle subscription without inventing
      // a durable event or advancing Last-Event-ID.
      if (batch.length) yield batch;
      if (receivedHeartbeat) yield [];
    }
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof TypeError && (error as NodeJS.ErrnoException).code === 'ERR_ENCODING_INVALID_ENCODED_DATA')) {
      throw new WorkbenchError('invalid_workbench_response');
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
