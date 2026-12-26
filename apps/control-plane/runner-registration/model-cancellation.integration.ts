import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { createServer, request } from 'node:https';
import { listenGuestEgress } from '../../model-egress/guest-ingress.ts';
import { UpstreamTransport } from '../../model-egress/transport.ts';
import { workspaceModelCredential, type ModelAttempt } from '../../runner/hermes-connector/workspace-credential.ts';
import { authorizeModel, authorizeStep, type modelDispatch } from '../workspace-model.ts';

// Use the active PostgreSQL assignment and real stop route. Only the provider
// and guest are on loopback. Never issue a completion or end the upstream stream.
export async function verifyStreamCancellation(
  tls:{cert:Buffer;key:Buffer}, dispatch:ReturnType<typeof modelDispatch>, assignment:ModelAttempt,
  option:{endpoint_ref:string;secret_ref:string;model:string}, cancel:()=>Promise<void>,
) {
  const host='127.0.0.1', path='/v1/chat/completions', step='/harniqo/v1/tool-steps';
  const route={guest:host,path,endpointRef:option.endpoint_ref,secretRef:option.secret_ref};
  const key=randomBytes(32), ticket=workspaceModelCredential(key,assignment);
  const providerAuth='Bearer '+randomBytes(32).toString('hex');
  const body=JSON.stringify({model:option.model,messages:[{role:'user',content:'reply'}],stream:true,max_tokens:1});
  const prefix='data: '+randomUUID()+'\n\n';
  const upstreamClosed=Promise.withResolvers<void>();
  let calls=0;
  const provider=createServer(tls,(req,res)=>{
    calls++;
    let raw='';
    req.on('data',chunk=>{raw+=chunk;});
    req.on('end',()=>{
      if (req.method!=='POST' || req.url!==path || req.headers.authorization!==providerAuth || raw!==body) {
        res.writeHead(400).end();
        return;
      }
      res.once('close',()=>upstreamClosed.resolve());
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write(prefix);
    });
  });
  const transport=new UpstreamTransport({
    routes:[{id:route.endpointRef,origin:'https://provider.test:10098',secretRef:route.secretRef,
      operations:[{method:'POST',path}],privateAddressExceptions:[host],ca:tls.cert}],
    resolve:async()=>[{address:host,family:4}],
    getSecret:async ref=>{assert.equal(ref,route.secretRef);return {authorization:providerAuth};},
  });
  const post=(url:string,credential=ticket)=>new Promise<IncomingMessage>((resolve,reject)=>{
    const req=request({hostname:host,port:10099,path:url,method:'POST',ca:tls.cert,agent:false,
      signal:AbortSignal.timeout(12000),headers:{'content-type':'application/json',authorization:'Bearer '+credential}},resolve);
    req.once('error',reject);
    req.end(url===step?JSON.stringify({step_id:randomUUID()}):body);
  });
  async function check(url:string,status:number,credential=ticket) {
    const response=await post(url,credential);
    response.resume();
    await once(response,'end');
    assert.equal(response.statusCode,status);
  }
  let gateway:Awaited<ReturnType<typeof listenGuestEgress>>|undefined;
  try {
    provider.listen(10098,host);
    await once(provider,'listening');
    gateway=await listenGuestEgress({...tls,host,port:10099,transport,normalizeJson:true,
      authorize:authorizeModel(route,key,dispatch),reserveToolStep:authorizeStep(route,key,dispatch)});
    await check(path,403,workspaceModelCredential(key,{...assignment,attemptId:randomUUID()}));
    await check(step,204);
    assert.equal(calls,0);
    const response=await post(path);
    assert.equal(response.statusCode,200);
    let received='';
    const closed=new Promise<void>(resolve=>response.once('close',resolve));
    response.on('error',()=>{}); // An incomplete SSE response is expected on cancellation.
    response.setEncoding('utf8');
    const first=Promise.withResolvers<void>();
    response.on('data',chunk=>{
      received+=chunk;
      if (received.length>=prefix.length) first.resolve();
    });
    await Promise.race([first.promise,closed]);
    assert.equal(received,prefix);
    assert.equal((await dispatch.current())?.attemptId,assignment.attemptId);
    assert.equal(response.destroyed,false);
    const start=performance.now();
    await cancel();
    // Neither the provider nor the guest has a timeout this short.
    let timer:NodeJS.Timeout|undefined;
    try {
      await Promise.race([Promise.all([closed,upstreamClosed.promise]),new Promise<never>((_,fail)=>{
        timer=setTimeout(()=>fail(Error('workspace_model_stream_not_revoked')),4000);
      })]);
    } finally {clearTimeout(timer);}
    const elapsed=Math.round(performance.now()-start);
    assert.equal(response.complete,false);
    assert.equal(received,prefix);
    assert.equal(await dispatch.current(),null);
    await check(path,403);
    await check(step,403);
    assert.equal(calls,1);
    return {input:Buffer.byteLength(body),elapsed};
  } finally {
    await gateway?.close();
    provider.close();
    provider.closeAllConnections();
  }
}
