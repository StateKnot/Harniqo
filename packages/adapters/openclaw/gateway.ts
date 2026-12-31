import { createHash, createPublicKey, randomUUID, sign, type KeyObject } from 'node:crypto';

export const gatewayVersion = '2026.10.8';
export type Json = Record<string, unknown>;
export function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_gateway_message');
  return value as Json;
}
export function digest(input: string | Buffer) {
  return createHash('sha256').update(input).digest('hex');
}

const approvalMethods=['tools.catalog','plugin.approval.list','plugin.approval.resolve'] as const;
const methods = ['sessions.create','chat.send','chat.history','chat.abort'] as const;
type Method = typeof methods[number] | typeof approvalMethods[number] | 'connect' | 'agent.wait';
export const OPENCLAW_ATTACH_MS=25_000;
type Pending = { receive: (frame: Json) => void; reject: () => void };
type Receive = (event: string, payload: Json) => void;
export type SocketFactory = (url: string) => WebSocket;

function proof(key: KeyObject, token: string, challenge: Json, scopes:string[]) {
  const {nonce, ts} = challenge;
  if (key.asymmetricKeyType !== 'ed25519' || typeof nonce !== 'string' || !nonce || nonce.length > 256
      || /[|\p{Cc}]/u.test(nonce) || typeof ts !== 'number' || !Number.isSafeInteger(ts)
      || Math.abs(Date.now()-ts)>60_000) throw Error('invalid_gateway_challenge');
  const bytes = createPublicKey(key).export({type:'spki',format:'der'}).subarray(-32);
  const id = digest(bytes);
  const fields = ['v3',id,'cli','cli','operator',scopes.join(','),String(ts),token,nonce,'linux',''];
  return { id, publicKey:bytes.toString('base64url'), signedAt:ts, nonce,
    signature:sign(null,Buffer.from(fields.join('|')),key).toString('base64url') };
}

// One authenticated socket per dedicated runtime. Only the connector owns
// the socket and its signing key. Callers cannot select a remote Gateway.
export class Gateway {
  readonly #socket: WebSocket;
  readonly #pending = new Map<string,Pending>();
  #live = false;
  #canWait = false;
  #outputApproval = false;
  #closed = false;
  #receive: Receive;
  #challenge = Promise.withResolvers<Json>();

  private constructor(socket: WebSocket, receive: Receive) {
    this.#socket = socket;
    this.#receive = receive;
    socket.addEventListener('close',()=>this.close());
    socket.addEventListener('error',()=>this.close());
    socket.addEventListener('message',({data})=>{
      if (this.#closed) return;
      try {
        if (typeof data !== 'string' || Buffer.byteLength(data)>2*1024*1024) throw Error('oversized_gateway_frame');
        const frame=object(JSON.parse(data));
        if (frame.type==='res' && typeof frame.id==='string') {
          this.#pending.get(frame.id)?.receive(frame);
        } else if (frame.type==='event' && typeof frame.event==='string') {
          if (frame.event==='connect.challenge') {
            if (this.#live) throw Error('unexpected_gateway_challenge');
            this.#challenge.resolve(object(frame.payload));
          } else if (this.#live && ['chat','agent'].includes(frame.event)) {
            this.#receive(frame.event,object(frame.payload));
          }
        }
      } catch { this.close(); }
    });
  }

  static async open(origin:string, token:string, key:KeyObject, receive:Receive, signal:AbortSignal,
    create:SocketFactory=url=>new WebSocket(url),outputApproval=false) {
    const address=URL.parse(origin);
    if (!/^http:\/\/127\.0\.0\.1:\d{5}\/?$/u.test(origin) || !address || Number(address.port)<10000
      || Number(address.port)>10100 || address.port==='10023' || !/^[\x21-\x7e]{32,1024}$/u.test(token)
      || token.includes('|')) throw Error('invalid_gateway_configuration');
    signal.throwIfAborted();
    const rpc=new Gateway(create('ws://'+address.host+'/'),receive);
    rpc.#outputApproval=outputApproval;
    const scopes=['operator.read','operator.write',...(outputApproval?['operator.approvals']:[])];
    const timeout=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
    const close=()=>rpc.close();
    timeout.addEventListener('abort',close,{once:true});
    try {
      const challenge=await rpc.#challenge.promise;
      const hello=await rpc.request('connect',{
        minProtocol:4,maxProtocol:4,client:{id:'cli',displayName:'Harniqo',version:'0.1.0',platform:'linux',mode:'cli'},
        role:'operator',scopes,caps:outputApproval?['tool-events','plugin-approvals']:['tool-events'],auth:{token},device:proof(key,token,challenge,scopes),
      },timeout);
      const granted=object(hello.auth).scopes;
      const advertised=object(hello.features).methods;
      if (hello.type!=='hello-ok' || hello.protocol!==4 || object(hello.server).version!==gatewayVersion
        || !Array.isArray(granted) || granted.length!==scopes.length || scopes.some(s=>!granted.includes(s))
        || !Array.isArray(advertised) || methods.some(m=>!advertised.includes(m))
        || (outputApproval && approvalMethods.some(m=>!advertised.includes(m)))) throw Error('gateway_identity_or_scope_mismatch');
      timeout.throwIfAborted();
      rpc.#canWait=advertised.includes('agent.wait');
      rpc.#live=true;
      if (outputApproval) {
        const catalog=await rpc.request('tools.catalog',{agentId:'main',includePlugins:true},timeout);
        if (catalog.agentId!=='main' || !Array.isArray(catalog.groups)) throw Error('gateway_output_plugin_unavailable');
        const matches=catalog.groups.map(object).flatMap(group=>{
          if (!Array.isArray(group.tools)) throw Error('invalid_tool_catalog');
          return group.tools.map(object).filter(t=>t.id==='harniqo_write_output').map(tool=>({group,tool}));
        });
        if (matches.length!==1 || ![matches[0]!.group,matches[0]!.tool].every(entry=>
          entry.source==='plugin' && entry.pluginId==='harniqo-output')) throw Error('gateway_output_plugin_unavailable');
      }
      return rpc;
    } catch (error) { rpc.close(); throw error; }
    finally { timeout.removeEventListener('abort',close); }
  }

  async lookup(runId:string,signal:AbortSignal) {
    if (this.#canWait) return this.request('agent.wait',{runId,timeoutMs:0},signal);
  }

  get connected() { return this.#live && !this.#closed; }

  request(method:Method, params:Json, signal:AbortSignal):Promise<Json> {
    signal.throwIfAborted();
    if (!this.#outputApproval && method.startsWith('plugin.')) throw Error('gateway_scope_denied');
    if (this.#closed || (method==='connect')===this.#live || this.#pending.size>=8) throw Error('gateway_unavailable');
    const id=randomUUID();
    const timeout=AbortSignal.any([signal,AbortSignal.timeout(method==='sessions.create'?OPENCLAW_ATTACH_MS:8000)]);
    return new Promise((resolve,reject)=>{
      const remove=()=>{
        this.#pending.delete(id);
        timeout.removeEventListener('abort',abort);
      };
      const abort=()=>{remove(); reject(Error('gateway_request_unconfirmed'));};
      timeout.addEventListener('abort',abort,{once:true});
      this.#pending.set(id,{reject:abort,receive:frame=>{
        remove();
        if (frame.ok!==true) { reject(Error('gateway_request_rejected')); return; }
        if (method==='plugin.approval.list') {
          if (!Array.isArray(frame.payload) || frame.payload.length>64) return reject(Error('invalid_approval_list'));
          return resolve({pending:frame.payload});
        }
        try { resolve(object(frame.payload)); } catch (error) { reject(error); }
      }});
      try { this.#socket.send(JSON.stringify({type:'req',id,method,params})); }
      catch { abort(); this.close(); }
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed=true;
    this.#challenge.reject(Error('gateway_closed'));
    for (const call of this.#pending.values()) call.reject();
    this.#socket.close();
  }
}
