import { join } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { Client, Pool } from 'pg';
import { UpstreamTransport, type Route, type TransportOptions } from '../../model-egress/transport.ts';
import { providerToken, type Provider } from '../provider-token.ts';
import { readServiceFile } from '../runner-registration/authority.ts';

type Claim = { id:string; lease:string; model:string; endpointRef:string; secretRef:string };
type Scope = { organizationId:string; projectId:string; executionTargetId:string; platformEpoch:string } | { runnerId:string };
type Resolve = (claim:Claim)=>Promise<Provider>;
type Result = 'passed'|'credential_rejected'|'model_mismatch'|'invalid_response'|'route_unavailable'|'unreachable'|'throttled';

export function dedicatedProvider(directory:string):Resolve {
  return async ({endpointRef,secretRef})=>({
    providerBase:(await readServiceFile(join(directory,'endpoints',endpointRef,'base-url'),true)).toString('utf8').trim(),
    providerTokenFile:join(directory,'secrets',secretRef),
  });
}

export function gatewayProvider(routes:(Provider & {endpointRef:string; secretRef:string})[]):Resolve {
  return async ({endpointRef,secretRef})=>{
    const found=routes.filter(r=>r.endpointRef===endpointRef && r.secretRef===secretRef);
    if (found.length!==1) throw Error('unknown_model_route');
    return found[0]!;
  };
}

// Keep the provider exchange in the process already entrusted with this route.
// Only the outcome code returns to PostgreSQL, never headers or model output.
export async function checkModel(claim:Claim, resolve:Resolve, confirm:()=>Promise<boolean>, signal:AbortSignal,
  local?:Pick<Route,'ca'|'privateAddressExceptions'> & Pick<TransportOptions,'resolve'>):Promise<Result> {
  let transport:UpstreamTransport, path:string;
  try {
    const provider=await resolve(claim);
    const { providerBase }=provider;
    const base=new URL(providerBase);
    if (base.protocol!=='https:' || base.username || base.password || base.search || base.hash ||
      !/^\/(?:[a-zA-Z0-9._-]+\/)*v1\/?$/u.test(base.pathname)) return 'route_unavailable';
    path=base.pathname.replace(/\/$/u,'')+'/chat/completions';
    // Route resolution can outlive a draft or its lease. Also confirm again
    // inside the transport before dispatching the request to the provider.
    if (signal.aborted || !await confirm() || signal.aborted) return 'route_unavailable';
    const token=await providerToken(provider,claim,signal,confirm);
    transport=new UpstreamTransport({
      routes:[{ id:claim.endpointRef,origin:base.origin,operations:[{method:'POST',path}],secretRef:claim.secretRef,
        ...(local?.ca ? {ca:local.ca} : {}), ...(local?.privateAddressExceptions ? {privateAddressExceptions:local.privateAddressExceptions} : {}) }],
      ...(local?.resolve ? {resolve:local.resolve} : {}),
      limits:{maxRequestBytes:2048,maxResponseBytes:65536,totalTimeoutMs:20000,idleTimeoutMs:15000},
      getSecret:async id=>{
        if (id!==claim.secretRef) throw Error('invalid_reference');
        return {authorization:'Bearer '+token};
      },
    });
  } catch { return 'route_unavailable'; }
  const chunks:Buffer[]=[];
  let status=0;
  try {
    await transport.exchange({
      routeId:claim.endpointRef,method:'POST',path,headers:{'content-type':'application/json'},
      body:Buffer.from(JSON.stringify({model:claim.model,messages:[{role:'user',content:'Reply with OK.'}],stream:false,max_tokens:16})),
    },{onHeaders:code=>{status=code;},body:new Writable({write(chunk,_encoding,done){chunks.push(Buffer.from(chunk));done();}})},signal,confirm);
  } catch { return 'unreachable'; }
  if (status===401 || status===403) return 'credential_rejected';
  if (status===429) return 'throttled';
  if (status!==200) return status>=500 ? 'unreachable' : 'invalid_response';
  try {
    const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const choice=data?.choices?.[0];
    if (data?.error || typeof data?.model!=='string' || choice?.message?.role!=='assistant' ||
        typeof choice.message.content!=='string' || !choice.message.content.trim()) return 'invalid_response';
    return data.model===claim.model ? 'passed' : 'model_mismatch';
  } catch { return 'invalid_response'; }
}

export async function reconcileModelCheck(db:Pool|Client,scope:Scope,resolve:Resolve,signal:AbortSignal,
  verify:typeof checkModel=checkModel) {
  const args='runnerId' in scope ? [null,null,null,null,scope.runnerId]
    : [scope.organizationId,scope.projectId,scope.executionTargetId,scope.platformEpoch,null];
  const claim=(await db.query<{job:Claim|null}>('SELECT harniqo.claim_model_check($1,$2,$3,$4,$5) AS job',args)).rows[0]!.job;
  if (!claim) return false;
  const confirm=async (result:Result|null)=>(await db.query<{ok:boolean}>(
    'SELECT harniqo.confirm_model_check($1,$2,$3) AS ok',[claim.id,claim.lease,result])).rows[0]!.ok;
  const outcome=await verify(claim,resolve,()=>confirm(null),signal);
  await confirm(outcome);
  return true;
}

export async function modelCheckLoop(pool:Pool,scope:Scope,resolve:Resolve,signal:AbortSignal) {
  while (!signal.aborted) {
    try {
      if (await reconcileModelCheck(pool,scope,resolve,signal)) continue;
    } catch {
      if (!signal.aborted) console.error('Could not reconcile a model connectivity check.');
    }
    await delay(2000,undefined,{signal}).catch(()=>{});
  }
}
