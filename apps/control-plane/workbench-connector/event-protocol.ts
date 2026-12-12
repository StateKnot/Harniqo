export const HERMES_EVENT_PROTOCOL_VERSION = 1;
export const EVENT_PAGE_LIMIT = 32;
export const EVENT_PAGE_BYTES = 256 * 1024;

export type NativeEventPage = {
  events: { seq: number; text?: string; tool?: { id: string; outcome: 'succeeded' | 'failed'; elapsedMs: number } }[];
  state: 'more' | 'idle' | 'closed' | 'truncated' | 'unavailable';
};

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

export function validNativeEventPage(value: unknown, after: unknown): value is NativeEventPage {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !validNativeCursor(after)) return false;
  const page = value as Record<string, unknown>;
  if (Object.keys(page).sort().join(',') !== 'events,state' || typeof page.state !== 'string'
    || !['more', 'idle', 'closed', 'truncated', 'unavailable'].includes(page.state)
    || !Array.isArray(page.events) || page.events.length > EVENT_PAGE_LIMIT
    || page.state === 'more' && !page.events.length) return false;
  let expected = (after ?? -1) + 1;
  for (const row of page.events) {
    if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.seq) || row.seq !== expected++) return false;
    const fields = Object.keys(row).sort().join(',');
    if (fields === 'seq') continue;
    if (fields === 'seq,text' && validNativeText(row.text)) continue;
    const tool = row.tool;
    if (fields !== 'seq,tool' || !tool || typeof tool !== 'object' || Array.isArray(tool)
      || Object.keys(tool).sort().join(',') !== 'elapsedMs,id,outcome' || !validToolId(tool.id)
      || !['succeeded', 'failed'].includes(tool.outcome) || !Number.isSafeInteger(tool.elapsedMs)
      || tool.elapsedMs < 0 || tool.elapsedMs > 604800000) return false;
  }
  return Buffer.byteLength(JSON.stringify(page)) <= EVENT_PAGE_BYTES;
}
