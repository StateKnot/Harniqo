import { Writable } from 'node:stream';
import { UpstreamTransport } from '../model-egress/transport.ts';
import { readServiceFile } from './runner-registration/authority.ts';

export type Provider = {providerBase:string; providerTokenFile?:string; providerGrantFile?:string};
type Reference = {endpointRef:string;secretRef:string};
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function valid(value:unknown):asserts value {
  if (!value) throw Error('invalid_provider_credential');
}

// Only a trusted host reads the grant. Never interpret a missing or rejected
// grant as a raw provider token, or forward a KV bearer to the model API.
export async function providerToken(provider:Provider, ref:Reference, signal?:AbortSignal):Promise<string> {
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
    const {organizationId,projectId,endpointRef,secretRef,origin,ca,token}=grant;
    valid(grant.kind==='harniqo.openbao.model.v1' && grant.providerBase===providerBase &&
      ref.endpointRef===endpointRef && ref.secretRef===secretRef &&
      [organizationId,projectId,endpointRef,secretRef].every(id=>typeof id==='string' && uuid.test(id)) &&
      typeof token==='string' && /^[!-~]{1,4096}$/u.test(token) && typeof ca==='string' && ca.length>0 &&
      typeof origin==='string' && /^https:\/\/localhost:(?:100[0-9]{2}|10100)$/u.test(origin) &&
      new URL(origin).port!=='10023');
    const path='/v1/secret/data/harniqo/models/'+[organizationId,projectId,endpointRef,secretRef].join('/');
    const transport=new UpstreamTransport({
      routes:[{id:'model-grant',origin,operations:[{method:'GET',path}],secretRef,ca,
        privateAddressExceptions:['127.0.0.1']}],
      resolve:async()=>[{address:'127.0.0.1',family:4}],
      limits:{maxResponseBytes:32768,totalTimeoutMs:5000},
      getSecret:async()=>({authorization:'Bearer '+token}),
    });
    const chunks:Buffer[]=[];
    const receipt=await transport.exchange({routeId:'model-grant',method:'GET',path,headers:{accept:'application/json'}},
      {onHeaders:()=>{}, body:new Writable({write(chunk,_encoding,done){chunks.push(Buffer.from(chunk));done();}})},signal);
    valid(receipt.upstreamStatus===200);
    const {data,metadata}=JSON.parse(Buffer.concat(chunks).toString('utf8')).data;
    valid(metadata.version===1 && data.providerBase===providerBase && typeof data.key==='string' &&
      /^[!-~]{1,8192}$/u.test(data.key));
    return data.key;
  } catch {
    throw Error('provider_grant_unavailable');
  }
}
