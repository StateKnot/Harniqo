import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { UpstreamTransport } from './transport.ts';
import type { ResponseHeaders, Route } from './types.ts';

const protocol = '2025-11-25';
type Document = Record<string, unknown>;
export type McpConnection = Pick<Route, 'id' | 'origin' | 'ca' | 'privateAddressExceptions' | 'secretRef'> & {
  path: string; token: () => Promise<string>; current: () => Promise<boolean>;
};
function document(value: unknown): value is Document {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function canonical(value: unknown, depth = 0): string {
  if (depth > 48) throw Error('MCP_DOCUMENT_TOO_DEEP');
  if (Array.isArray(value)) return '[' + value.map(v => canonical(v, depth + 1)).join(',') + ']';
  if (document(value)) return '{' + Object.keys(value).sort().map(k =>
    JSON.stringify(k) + ':' + canonical(value[k], depth + 1)).join(',') + '}';
  if (typeof value === 'number' && !Number.isFinite(value)) throw Error('MCP_INVALID_NUMBER');
  return JSON.stringify(value);
}
export const mcpDigest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

function response(body: Buffer, type: unknown, id: number): Document {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  const mime = typeof type === 'string' ? type.split(';')[0]?.trim().toLowerCase() : '';
  let frames: string[];
  if (mime === 'application/json') frames = [text];
  else if (mime === 'text/event-stream') {
    frames = text.replace(/\r\n?/gu, '\n').split('\n\n').slice(0,-1).map(block =>
      block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /u, '')).join('\n')).filter(Boolean);
  } else throw Error('MCP_MEDIA_TYPE');
  let result: Document | undefined;
  for (const frame of frames) {
    const msg: unknown = JSON.parse(frame);
    if (!document(msg) || msg.jsonrpc !== '2.0') throw Error('MCP_INVALID_REPLY');
    if (typeof msg.method === 'string' && msg.method.startsWith('notifications/') && !('id' in msg)) continue;
    if (msg.id !== id || 'error' in msg || 'method' in msg || result || !document(msg.result)) throw Error('MCP_INVALID_REPLY');
    result = msg.result;
  }
  if (!result) throw Error('MCP_MISSING_REPLY');
  return result;
}

// Discovery and an optional, single approved call share one short-lived session.
async function openMcp(connection: McpConnection, expected: { name: string; version: string },
  signal: AbortSignal = AbortSignal.timeout(25000)) {
  const { path, token, current, ...route } = connection;
  let session: string | undefined;
  let next = 0;
  const transport = new UpstreamTransport({ routes: [{ ...route, operations: [{ method: 'POST', path }] }],
    limits: { maxResponseBytes: 256 * 1024, maxRequestBytes: 32768, totalTimeoutMs: 8000, idleTimeoutMs: 4000 },
    getSecret: async () => {
      const bearer = await token();
      if (!/^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/u.test(bearer)) throw Error('MCP_CREDENTIAL_INVALID');
      return { authorization: 'Bearer ' + bearer, 'mcp-protocol-version': protocol,
        ...(session ? { 'mcp-session-id': session } : {}) };
    },
  });
  async function exchange(method: string, params: Document, dispatch?: () => void) {
    const notify = method === 'notifications/initialized';
    const id = ++next;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id }), method, params }));
    let headers: ResponseHeaders = {};
    const chunks: Buffer[] = [];
    const receipt = await transport.exchange({ routeId: route.id, method: 'POST', path,
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, body },
    { onHeaders: (_, h) => { headers = h; }, body: new Writable({
      write(chunk: Buffer, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
    }) }, signal, async () => {
      if (!await current() || signal.aborted) return false;
      dispatch?.();
      return true;
    });
    const status = receipt.upstreamStatus;
    if (status === 401 || status === 403) throw Error('MCP_CREDENTIAL_REJECTED');
    if (status !== (notify ? 202 : 200)) throw Error('MCP_HTTP_FAILURE');
    const assigned = headers['mcp-session-id'];
    if (assigned !== undefined) {
      if (typeof assigned !== 'string' || !/^[!-~]{1,512}$/u.test(assigned)
        || (method !== 'initialize' && assigned !== session)) throw Error('MCP_SESSION_MISMATCH');
      session = assigned;
    }
    if (notify) {
      if (chunks.length) throw Error('MCP_NOTIFICATION_RESPONSE');
      return {};
    }
    return response(Buffer.concat(chunks), headers['content-type'], id);
  }
  const init = await exchange('initialize', { protocolVersion: protocol, capabilities: {},
    clientInfo: { name: 'Harniqo', version: '0.1.0' } });
  if (init.protocolVersion !== protocol || !document(init.serverInfo) || init.serverInfo.name !== expected.name
    || init.serverInfo.version !== expected.version || !document(init.capabilities) || !document(init.capabilities.tools)) {
    throw Error('MCP_SERVER_MISMATCH');
  }
  await exchange('notifications/initialized', {});
  const tools = new Map<string,string>();
  const descriptors = new Map<string,Document>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await exchange('tools/list', cursor ? { cursor } : {});
    if (!Array.isArray(page.tools)) throw Error('MCP_INVALID_TOOLS');
    for (const tool of page.tools) {
      if (!document(tool) || typeof tool.name !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/u.test(tool.name)
        || tools.has(tool.name) || tools.size >= 256 || !document(tool.inputSchema) || tool.inputSchema.type !== 'object') {
        throw Error('MCP_INVALID_TOOLS');
      }
      tools.set(tool.name, mcpDigest(tool));
      descriptors.set(tool.name, tool);
    }
    if (page.nextCursor === undefined) break;
    if (typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor.length > 1024
      || cursors.has(page.nextCursor) || cursors.size >= 15) throw Error('MCP_INVALID_CURSOR');
    cursor = page.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  if (!tools.size) throw Error('MCP_NO_TOOLS');
  return { tools, descriptors, exchange };
}

export async function inspectMcp(connection: McpConnection, expected: { name: string; version: string }, signal?: AbortSignal) {
  const { tools } = await openMcp(connection,expected,signal);
  return { protocol, tools: [...tools].map(([name,sha256]) => ({ name, sha256 })) };
}

export type McpCommand = { tool: string; action: 'describe' } | { tool: string; action: 'call'; arguments: Document };

export async function invokeMcp(connection: McpConnection, expected: {
  name:string; version:string; tools:{name:string;sha256:string}[];
}, command:McpCommand, signal:AbortSignal, dispatch:()=>void) {
  const name = command.tool;
  const pin = expected.tools.find(t => t.name === name);
  if (!pin) throw Error('MCP_TOOL_DENIED');
  const { tools, descriptors, exchange } = await openMcp(connection,expected,signal);
  const tool = descriptors.get(name);
  if (!tool || tools.get(name) !== pin.sha256) throw Error('MCP_TOOL_CHANGED');
  if (command.action === 'describe') {
    return { name, inputSchema:tool.inputSchema, ...(typeof tool.description==='string' ? { description:tool.description } : {}) };
  }
  if (command.action !== 'call' || !document(command.arguments)) throw Error('MCP_INVALID_COMMAND');
  // Never retry a write or forward response metadata, embedded resources or links.
  const result = await exchange('tools/call', { name, arguments:command.arguments },dispatch);
  if (!Array.isArray(result.content) || result.content.some(c => !document(c) || c.type !== 'text' || typeof c.text !== 'string')
    || ('isError' in result && typeof result.isError !== 'boolean')
    || ('structuredContent' in result && !document(result.structuredContent))) throw Error('MCP_RESULT_UNSUPPORTED');
  return { isError:result.isError === true, content:result.content.map(c => ({type:'text',text:c.text})),
    ...(result.structuredContent ? {structuredContent:result.structuredContent} : {}) };
}
