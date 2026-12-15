import { createHash, createHmac, randomUUID, X509Certificate } from 'node:crypto';
import { acknowledgeSlot, readManagedSlot } from './managed-workspace.ts';
import { isIPv4 } from 'node:net';
import { Pool } from 'pg';
import { completionCeiling, listenGuestEgress } from '../model-egress/guest-ingress.ts';
import type { GuestIngressOptions } from '../model-egress/guest-ingress.ts';
import { UpstreamTransport } from '../model-egress/transport.ts';
import { matchesModelCredential, type ModelAttempt } from '../runner/hermes-connector/workspace-credential.ts';
import { databaseConnectionString } from './workbench-runtime.ts';
import { readServiceFile } from './runner-registration/authority.ts';

type Current = ModelAttempt & { maxRequestTokens: number; remainingOutputTokens: number; model: string; endpointRef: string; secretRef: string; expiresAtMs: number };
type Route = { guest: string; path: string; endpointRef: string; secretRef: string };
type Config = Omit<Route,'path'> & { host: string; port: number; resourceId: string; providerBase: string;
  certFile: string; keyFile: string; modelKeyFile: string; providerTokenFile: string; databaseFile: string };

export function modelDispatch(pool: Pool, resourceId: string) {
  return {
    current: async () => (await pool.query<{scope: Current | null}>(
      'SELECT harniqo.metered_workspace_model($1) AS scope',[resourceId])).rows[0]!.scope,
    reserve: async (attempt: string, request: string, tokens: number) => (await pool.query<{ok: boolean}>(
      'SELECT harniqo.reserve_model_dispatch($1,$2,$3,$4) AS ok',[resourceId,attempt,request,tokens])).rows[0]!.ok,
    confirm: async (attempt: string, request: string) => {
      await pool.query('SELECT harniqo.confirm_model_response($1,$2,$3)',[resourceId,attempt,request]);
    },
  };
}

export function authorizeModel(route: Route, key: Buffer, budget: ReturnType<typeof modelDispatch>): GuestIngressOptions['authorize'] {
  return async (request, signal) => {
    if (request.method !== 'POST' || request.path !== route.path || request.peerAddress !== route.guest ||
      !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(request.headers['content-type'] ?? '')) return null;
    const payload = JSON.parse(request.body.toString('utf8')) as Record<string, unknown> | null;
    if (typeof payload?.model !== 'string') return null;
    const check = async () => {
      const scope = await budget.current();
      return !signal.aborted && scope && scope.endpointRef === route.endpointRef && scope.secretRef === route.secretRef
        && scope.model === payload.model && Number.isSafeInteger(scope.expiresAtMs) && scope.expiresAtMs > Date.now()
        && matchesModelCredential(key,scope,request.credential) ? scope : null;
    };
    const initial = await check();
    if (!initial || !Number.isSafeInteger(initial.remainingOutputTokens) || initial.remainingOutputTokens < 0) return null;
    // Even at zero remaining the dispatch gate records a typed denial.
    const completionTokens = completionCeiling(payload, Math.min(initial.maxRequestTokens, Math.max(1, initial.remainingOutputTokens)));
    if (!completionTokens) return null;
    const requestId = randomUUID();
    let expiry = initial.expiresAtMs;
    // Keep a long response alive across renewals only for this exact Attempt.
    // Expiry is independently armed while a database read is in flight.
    const revoked = new AbortController();
    let poll: NodeJS.Timeout, deadline: NodeJS.Timeout;
    const clear = () => { clearTimeout(poll); clearTimeout(deadline); };
    const revoke = () => { clear(); revoked.abort(); };
    const monitor = () => {
      clear();
      const remaining = expiry - Date.now();
      if (remaining <= 0) return revoke();
      deadline = setTimeout(revoke,remaining);
      poll = setTimeout(async () => {
        try {
          expiry = (await check())?.expiresAtMs ?? 0;
          if (!signal.aborted && !revoked.signal.aborted) monitor();
        } catch { revoke(); }
      },Math.min(1000,Math.max(50,Math.floor(remaining / 2))));
    };
    signal.addEventListener('abort',clear,{once:true});
    monitor();
    return { routeId: route.endpointRef, expiresAtMs: Date.now()+120000, revoked: revoked.signal, completionTokens,
      confirmCurrent: async pending => !pending.aborted && !revoked.signal.aborted && !!(await check())
        && await budget.reserve(initial.attemptId, requestId, completionTokens),
      responseReceived: () => budget.confirm(initial.attemptId, requestId) };
  };
}

export async function startWorkspaceModel(path: string) {
  const config = JSON.parse((await readServiceFile(path,true)).toString('utf8'));
  if (config.kind!=='workspace-vm') return startModel(config);
  const gateway=managedGateway(config);
  let stopped=false, pending:Promise<void>, timer:NodeJS.Timeout;
  function run() {
    pending=gateway.refresh().catch(()=>console.error('Workspace gateway waiting for matching slot and local route.'))
      .finally(()=>{ if (!stopped) timer=setTimeout(run,2000); });
  }
  run();
  return async () => { stopped=true; clearTimeout(timer); await pending; await gateway.close(); };
}

async function startModel(config:Config, derivedKey?:Buffer, trust?:{caFile:string; hash:string}) {
  const { host, guest, port, resourceId, endpointRef, secretRef } = config;
  const base = new URL(config.providerBase);
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  if (![resourceId,endpointRef,secretRef].every(s => uuid.test(s)) ||
    ![host,guest].every(s => isIPv4(s) && /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/u.test(s))
    || host.split('.').slice(0,3).join('.') !== guest.split('.').slice(0,3).join('.')
    || (Number(host.split('.')[3]) ^ Number(guest.split('.')[3])) !== 3 || ![1,2].includes(Number(host.split('.')[3]) % 4)
    || !Number.isInteger(port) || port < 10000 || port > 10100 || port === 10023
    || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash
    || !/^\/(?:[a-zA-Z0-9._-]+\/)*v1$/u.test(base.pathname)) throw Error('invalid_workspace_gateway');
  const [cert,key,modelKey,connectionString] = await Promise.all([
    readServiceFile(config.certFile,false),readServiceFile(config.keyFile,true),
    derivedKey ?? readServiceFile(config.modelKeyFile,true),databaseConnectionString(config.databaseFile)]);
  if (derivedKey) {
    const leaf=new X509Certificate(cert);
    if (!trust) throw Error('missing_gateway_certificate');
    const ca=new X509Certificate(await readServiceFile(trust.caFile,false));
    if (!ca.ca || createHash('sha256').update(ca.raw).digest('hex')!==trust.hash || !leaf.verify(ca.publicKey)
      || leaf.ca || !leaf.checkIP(host) || [leaf,ca].some(c=>Date.parse(c.validFrom)>Date.now() || Date.parse(c.validTo)<=Date.now()))
      throw Error('invalid_gateway_certificate');
    const token=(await readServiceFile(config.providerTokenFile,true)).toString('utf8').trim();
    if (!/^[!-~]{1,8192}$/u.test(token)) throw Error('invalid_provider_token');
  }
  if (modelKey.length !== 32 || new URL(connectionString).username !== 'harniqo_model_gateway') throw Error('invalid_gateway_identity');
  const operation = base.pathname + '/chat/completions';
  const transport = new UpstreamTransport({
    routes:[{ id:endpointRef, origin:base.origin, operations:[{method:'POST',path:operation}], secretRef }],
    getSecret:async id => {
      if (id !== secretRef) throw Error('unexpected_secret_reference');
      const token = (await readServiceFile(config.providerTokenFile,true)).toString('utf8').trim();
      if (!/^[!-~]{1,8192}$/u.test(token)) throw Error('invalid_provider_token');
      return { authorization:'Bearer '+token };
    },
  });
  const pool = new Pool({connectionString,max:4,connectionTimeoutMillis:1500,statement_timeout:1500,query_timeout:2000});
  pool.on('error',()=>console.error('Model authority connection failed'));
  const budget = modelDispatch(pool,resourceId);
  try {
    await budget.current();
    const gateway = await listenGuestEgress({host,port,key,cert,transport,normalizeJson:true,
      authorize:authorizeModel({guest,path:operation,endpointRef,secretRef},modelKey,budget)});
    return async () => { await gateway.close(); await pool.end(); };
  } catch (error) { await pool.end(); throw error; }
}

type Provider=Pick<Config,'endpointRef'|'secretRef'|'providerBase'|'providerTokenFile'>;
type ManagedGateway=Omit<Config,keyof Provider|'resourceId'> & {
  networkId:string; runnerId:string; directory:string; statusFile:string; brokerUid:number; caFile:string; routes:Provider[];
};

export function managedGateway(config:ManagedGateway, start=startModel) {
  let active:{hash:string; stop:()=>Promise<void>}|undefined;
  async function close() {
    try { await acknowledgeSlot(config.statusFile); }
    finally {
      if (active) { await active.stop(); active=undefined; }
    }
  }
  async function refresh() {
    try {
      const slot=await readManagedSlot(config.directory,config.brokerUid);
      if (active?.hash!==slot?.hash || !slot) await close();
      if (!slot) return;
      if (!active) {
        const {record:r}=slot;
        const matches=config.routes.filter(route=>route.endpointRef===r.endpointRef && route.secretRef===r.secretRef);
        const route=matches[0];
        if (r.networkId!==config.networkId || r.runnerId!==config.runnerId || r.network.gateway_ip!==config.host
          || r.network.guest_ip!==config.guest || r.network.model_port!==config.port || matches.length!==1 || !route
          || new URL(route.providerBase).pathname!==r.modelPath) throw Error('unexpected_slot_route');
        const master=await readServiceFile(config.modelKeyFile,true);
        if (master.length!==32) throw Error('invalid_slot_key');
        const key=createHmac('sha256',master).update('harniqo-workspace-v1\0'+r.resourceId).digest();
        if (createHash('sha256').update(key).digest('hex')!==r.modelKeySha256) throw Error('unexpected_slot_key');
        const stop=await start({...config,...route,resourceId:r.resourceId},key,{caFile:config.caFile,hash:r.gatewayCaSha256});
        active={hash:slot.hash,stop};
      }
      await acknowledgeSlot(config.statusFile,slot.hash);
    } catch (error) { await close(); throw error; }
  }
  return {refresh,close};
}
