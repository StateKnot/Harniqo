import { Writable } from 'node:stream';
import { UpstreamTransport } from './transport.ts';
import { mcpDigest } from './mcp.ts';

type Target = { ca:string|null; private_addresses:string[] };
export type OAuthPolicy = Target & {
  client_id:string; authorization_endpoint:string; token_endpoint:string; revocation_endpoint:string; scopes:string[];
};
type Store = Target & { origin:string; token:string };
export type MemberKey = {
  organizationId:string; projectId:string; principalId:string; revisionId:string;
  installationId:string; manifestSha256:string; grantId:string;
};
export type MemberAccess = {
  key:MemberKey; policy:OAuthPolicy; resource:string; store:Store;
  signal:AbortSignal; current:()=>Promise<boolean>;
};
type Pair = { access_token:string; refresh_token:string; expires_at:number };
function check(ok:unknown):asserts ok {
  if (!ok) throw Error('MCP_OAUTH_UNAVAILABLE');
}

export function validatePolicy(p:OAuthPolicy) {
  check(p && Object.keys(p).length===7 && typeof p.client_id==='string' && /^[a-zA-Z0-9_.-]{1,128}$/u.test(p.client_id)
    && Array.isArray(p.scopes) && p.scopes.length>0 && p.scopes.length<=16 && new Set(p.scopes).size===p.scopes.length
    && p.scopes.every(s=>typeof s==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/u.test(s))
    && Array.isArray(p.private_addresses) && p.private_addresses.every(ip=>typeof ip==='string')
    && (p.ca===null || (typeof p.ca==='string' && p.ca.startsWith('-----BEGIN CERTIFICATE-----'))));
  for (const endpoint of [p.authorization_endpoint,p.token_endpoint,p.revocation_endpoint]) {
    check(typeof endpoint==='string' && /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-zA-Z0-9_./~-]+$/u.test(endpoint)
      && new URL(endpoint).href===endpoint && !new URL(endpoint).pathname.includes('//'));
  }
  check(new Set([p.authorization_endpoint,p.token_endpoint,p.revocation_endpoint]).size===3 &&
    new URL(p.revocation_endpoint).origin===new URL(p.token_endpoint).origin &&
    new URL(p.authorization_endpoint).origin===new URL(p.token_endpoint).origin);
}

// No caller-supplied URLs, redirects, cookies or ambient credentials. The
// authorization server receives a form body, never the OpenBao bearer.
async function request(ctx:MemberAccess, form?:URLSearchParams, write?:{cas:number;data:object},cleanup=false) {
  const {store,policy,key,signal,current}=ctx;
  const target=form ? policy : store;
  const endpoint=form ? new URL(cleanup ? policy.revocation_endpoint : policy.token_endpoint) : new URL(store.origin);
  const parts=[key.organizationId,key.projectId,key.principalId,key.revisionId,key.installationId,key.grantId];
  check(parts.every(s=>typeof s==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(s)));
  check(form || (endpoint.origin===store.origin && typeof store.token==='string' && /^[!-~]{1,4096}$/u.test(store.token)));
  const path=form ? endpoint.pathname : '/v1/secret/data/harniqo/mcp/'+parts.join('/');
  const method=form || write ? 'POST' : 'GET';
  const route={id:'member',origin:endpoint.origin,operations:[{method,path} as const],secretRef:key.grantId,
    privateAddressExceptions:target.private_addresses,...(target.ca ? {ca:target.ca} : {})};
  const transport=new UpstreamTransport({routes:[route],limits:{maxResponseBytes:65536,maxRequestBytes:32768,totalTimeoutMs:5000},
    getSecret:async ():Promise<Record<string,string>>=>form ? {} : {authorization:'Bearer '+store.token}});
  const chunks:Buffer[]=[];
  let json=false;
  const result=await transport.exchange({routeId:route.id,method,path,
    headers:{accept:'application/json','content-type':form ? 'application/x-www-form-urlencoded' : 'application/json'},
    body:Buffer.from(form ? form.toString() : write ? JSON.stringify({options:{cas:write.cas},data:write.data}) : '')},
  {onHeaders:(_,headers)=>{json=String(headers['content-type']).split(';')[0]?.trim().toLowerCase()==='application/json';},
    body:new Writable({write(chunk:Buffer,_encoding,done){chunks.push(Buffer.from(chunk));done();}})},signal,current);
  if(cleanup && form) { check(result.upstreamStatus===200); return; }
  if(cleanup && !write && result.upstreamStatus===404) return null;
  check(result.upstreamStatus===200 && json);
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
}

function validPair(pair:Pair) {
  check(pair && typeof pair.access_token==='string' && /^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/u.test(pair.access_token)
    && typeof pair.refresh_token==='string' && /^[!-~]{1,4096}$/u.test(pair.refresh_token)
    && Number.isSafeInteger(pair.expires_at));
  return pair;
}
async function exchange(ctx:MemberAccess, params:Record<string,string>):Promise<Pair> {
  const {client_id,scopes}=ctx.policy;
  const issued=Date.now();
  const response=await request(ctx,new URLSearchParams({...params,client_id,resource:ctx.resource}));
  check(typeof response.token_type==='string' && response.token_type.toLowerCase()==='bearer'
    && Number.isSafeInteger(response.expires_in) && response.expires_in>0
    && (!Object.hasOwn(response,'scope') || (typeof response.scope==='string' &&
      response.scope.split(' ').sort().join(' ')===[...scopes].sort().join(' '))));
  const pair=validPair({access_token:response.access_token,expires_at:issued+response.expires_in*1000,
    refresh_token:response.refresh_token===undefined ? params.refresh_token : response.refresh_token});
  check(pair.expires_at>Date.now()+30000);
  return pair;
}

async function writePair(ctx:MemberAccess,cas:number,tokens:Pair) {
  const stored=await request(ctx,undefined,{cas,data:{binding:mcpDigest(ctx.key),tokens}});
  check(stored.data.version===cas+1);
}

// A caller must verify the one-time state, session and pinned policy first.
// Only activate the SQL reference after this write succeeds.
export async function storeMemberCode(ctx:MemberAccess,code:string,code_verifier:string,redirect_uri:string) {
  validatePolicy(ctx.policy);
  const tokens=await exchange(ctx,{grant_type:'authorization_code',code,code_verifier,redirect_uri});
  // The exchange has already issued credentials. Save them for the queued
  // cleanup even if membership expired meanwhile. SQL must still activate.
  await writePair({...ctx,signal:AbortSignal.timeout(5000),current:async()=>true},0,tokens);
}

export async function memberToken(ctx:MemberAccess) {
  validatePolicy(ctx.policy);
  const {data:{data,metadata}}=await request(ctx);
  const version=metadata.version;
  check(Number.isSafeInteger(version) && version>0 && data.binding===mcpDigest(ctx.key));
  check(!data.refreshing);
  const tokens=validPair(data.tokens);
  if (tokens.expires_at>Date.now()+30000) return tokens.access_token;

  // Claim the old refresh token once across replicas. After a timeout or
  // crash the tombstone requires new consent instead of replaying the token.
  const claimed=await request(ctx,undefined,{cas:version,data:{binding:data.binding,refreshing:true,
    refresh_until:Date.now()+30000,tokens}});
  check(claimed.data.version===version+1);
  const renewed=await exchange(ctx,{grant_type:'refresh_token',refresh_token:tokens.refresh_token,
    scope:ctx.policy.scopes.join(' ')});
  // If consent was withdrawn during the exchange, persist the rotated
  // credential for revocation only. Never return it to a withdrawn caller.
  await writePair({...ctx,signal:AbortSignal.timeout(5000),current:async()=>true},version+1,renewed);
  check(await ctx.current());
  return renewed.access_token;
}

// Called only after the local grant was withdrawn or the exchange expired.
// CAS prevents a concurrent rotation from restoring a deleted credential.
export async function revokeMemberTokens(ctx:MemberAccess) {
  validatePolicy(ctx.policy);
  const stored=await request(ctx,undefined,undefined,true);
  const binding=mcpDigest(ctx.key);
  const version=stored ? stored.data.metadata.version : 0;
  check(Number.isSafeInteger(version) && version>=0);
  if(stored) {
    const data=stored.data.data;
    check(data.binding===binding);
    if(data.revoked===true) return;
    check(!data.refreshing || data.refresh_until<=Date.now());
    const pair=validPair(data.tokens);
    for(const hint of ['refresh_token','access_token'] as const) {
      await request(ctx,new URLSearchParams({token:pair[hint],token_type_hint:hint,
        client_id:ctx.policy.client_id}),undefined,true);
    }
  }
  const saved=await request(ctx,undefined,{cas:version,data:{binding,revoked:true}});
  check(saved.data.version===version+1);
}
