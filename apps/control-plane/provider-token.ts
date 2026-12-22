import { createHash, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { mcpDigest } from '../model-egress/mcp.ts';
import { UpstreamTransport } from '../model-egress/transport.ts';
import { readServiceFile } from './runner-registration/authority.ts';

export type Provider = {providerBase:string; providerTokenFile?:string; providerGrantFile?:string};
type Reference = {endpointRef:string;secretRef:string};
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function valid(value:unknown):asserts value {
  if (!value) throw Error('invalid_provider_credential');
}

// The private key and client certificate stay on the gateway host. The
// binding sent from the control node contains only public deployment data.
async function login(file:string, path:string, origin:string, ca:string, fingerprint:string,
  binding:string, signal?:AbortSignal):Promise<string> {
  const [cert,key]=await Promise.all(['gateway.pem','gateway.key'].map(
    name=>readServiceFile(join(dirname(file),name),true)));
  valid(cert && key && createHash('sha256').update(new X509Certificate(cert).raw).digest('hex')===fingerprint);
  const scope=path.slice('/v1/'.length);
  valid(createHash('sha256').update(scope+'/'+fingerprint).digest('hex')===binding);
  const timer=AbortSignal.timeout(5000);
  const response=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
    const req=request({host:'127.0.0.1', port:Number(new URL(origin).port), servername:'localhost',
      path:'/v1/auth/harniqo-gateway/login', method:'POST', agent:false, ca, cert, key, rejectUnauthorized:true,
      signal:signal?AbortSignal.any([signal,timer]):timer, maxHeaderSize:16384,
      headers:{host:new URL(origin).host,'content-type':'application/json',accept:'application/json'}},resolve);
    req.once('error',reject);
    req.end(JSON.stringify({name:binding}));
  });
  const chunks:Buffer[]=[];
  let length=0;
  try {
    valid(response.statusCode===200);
    for await(const chunk of response) {
      length+=chunk.length;
      valid(length<=32768);
      chunks.push(chunk);
    }
  } finally {response.destroy();}
  const {auth}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const prefix=scope.startsWith('secret/data/harniqo/mcp-services/')?'harniqo-mcp-service-':'harniqo-model-';
  const expected=prefix+createHash('sha256').update(scope).digest('hex');
  valid(auth.policies?.length===1 && auth.policies[0]===expected &&
    Number.isInteger(auth.lease_duration) && auth.lease_duration>0 && auth.lease_duration<=60);
  return auth.client_token;
}

function localStore(origin:unknown,ca:unknown) {
  return typeof ca==='string' && ca.length>0 && typeof origin==='string' &&
    /^https:\/\/localhost:(?:100[0-9]{2}|10100)$/u.test(origin) && new URL(origin).port!=='10023';
}

async function readImmutableKey(origin:string,ca:string,secretRef:string,path:string,token:string,
  signal?:AbortSignal,current?:()=>Promise<boolean>):Promise<Record<string,unknown>> {
  valid(typeof token==='string' && /^[!-~]{1,4096}$/u.test(token));
  const transport=new UpstreamTransport({
    routes:[{id:'secret-grant',origin,operations:[{method:'GET',path}],secretRef,ca,
      privateAddressExceptions:['127.0.0.1']}],
    resolve:async()=>[{address:'127.0.0.1',family:4}],
    limits:{maxResponseBytes:32768,totalTimeoutMs:5000},
    getSecret:async()=>({authorization:'Bearer '+token}),
  });
  const chunks:Buffer[]=[];
  const receipt=await transport.exchange({routeId:'secret-grant',method:'GET',path,headers:{accept:'application/json'}},
    {onHeaders:()=>{}, body:new Writable({write(chunk,_encoding,done){chunks.push(Buffer.from(chunk));done();}})},signal,current);
  valid(receipt.upstreamStatus===200);
  const {data,metadata}=JSON.parse(Buffer.concat(chunks).toString('utf8')).data;
  valid(metadata.version===1 && !metadata.destroyed && !metadata.deletion_time && data && typeof data==='object');
  return data;
}

type McpRoute = {organization_id:string;project_id:string;endpoint_ref:string;secret_ref:string;secret_version:number};

// The public grant and the route are separate. Rotating a gateway certificate
// leaves the reviewed route digest intact. The KV record pins that exact digest.
export async function mcpServiceToken(file:string,grant:unknown,route:McpRoute,
  current:()=>Promise<boolean>,signal:AbortSignal):Promise<string> {
  try {
    valid(grant && typeof grant==='object' && !Array.isArray(grant) && Object.keys(grant).length===5);
    const {kind,origin,ca,fingerprint,binding}=grant as Record<string,string>;
    valid(kind==='harniqo.openbao.mcp-service.v1' && origin && ca && localStore(origin,ca) && fingerprint && binding);
    const ids=[route.organization_id,route.project_id,route.endpoint_ref,route.secret_ref];
    valid(ids.every(id=>typeof id==='string' && uuid.test(id)) &&
      Number.isSafeInteger(route.secret_version) && route.secret_version>=1);
    const path='/v1/secret/data/harniqo/mcp-services/'+ids.join('/')+'/'+route.secret_version;
    valid(!signal.aborted && await current());
    const token=await login(file,path,origin,ca,fingerprint,binding,signal);
    const data=await readImmutableKey(origin,ca,route.secret_ref,path,token,signal,current);
    valid(data.route_sha256===mcpDigest(route) && typeof data.key==='string' &&
      /^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/u.test(data.key) && !signal.aborted && await current());
    return data.key;
  } catch {
    throw Error('mcp_grant_unavailable');
  }
}

// Only a trusted host reads the grant. Never interpret a missing or rejected
// grant as a raw provider token, or forward a KV bearer to the model API.
export async function providerToken(provider:Provider, ref:Reference, signal?:AbortSignal,
  current?:()=>Promise<boolean>):Promise<string> {
  const {providerTokenFile,providerGrantFile,providerBase}=provider;
  if (providerGrantFile===undefined) {
    valid(typeof providerTokenFile==='string');
    const value=(await readServiceFile(providerTokenFile,true)).toString('utf8').trim();
    valid(/^[!-~]{1,8192}$/u.test(value) && !value.startsWith('{'));
    return value;
  }
  valid(providerTokenFile===undefined && typeof providerGrantFile==='string');
  try {
    const grant=JSON.parse((await readServiceFile(providerGrantFile,true)).toString('utf8'));
    const {organizationId,projectId,endpointRef,secretRef,origin,ca}=grant;
    valid(grant.providerBase===providerBase &&
      ref.endpointRef===endpointRef && ref.secretRef===secretRef &&
      [organizationId,projectId,endpointRef,secretRef].every(id=>typeof id==='string' && uuid.test(id)) &&
      localStore(origin,ca));
    const path='/v1/secret/data/harniqo/models/'+[organizationId,projectId,endpointRef,secretRef].join('/');
    const automatic=grant.kind==='harniqo.openbao.gateway.v1';
    valid(automatic ? grant.token===undefined : grant.kind==='harniqo.openbao.model.v1');
    const token=automatic ? await login(providerGrantFile,path,origin,ca,grant.fingerprint,grant.binding,signal) : grant.token;
    const data=await readImmutableKey(origin,ca,secretRef,path,token,signal,current);
    valid(data.providerBase===providerBase && typeof data.key==='string' &&
      /^[!-~]{1,8192}$/u.test(data.key));
    return data.key;
  } catch {
    throw Error('provider_grant_unavailable');
  }
}
