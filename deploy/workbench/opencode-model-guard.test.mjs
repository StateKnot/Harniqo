import assert from 'node:assert/strict';
import test from 'node:test';
import plugin from './opencode-model-guard.mjs';

const model='approved',apiBase='https://provider.example/v1';
const line=id=>'data: '+JSON.stringify({model:id,choices:[{delta:{content:'中文'}}]})+'\r\n\r\n';
const done='data: [DONE]\r\n\r\n';

async function guarded(body, request={model,stream:true},status=200) {
  let sent=0;
  const options={baseURL:'http://127.0.0.1:0',fetch:async (url,init)=>{
    assert.equal(url,apiBase+'/chat/completions');
    assert.equal(init.redirect,'error');
    sent++;
    return new Response(new ReadableStream({start(controller){
      for(const byte of new TextEncoder().encode(body)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }}),{status,headers:{'content-type':'text/event-stream'}});
  }};
  const provider={options,npm:'@ai-sdk/openai-compatible',models:{[model]:{}}};
  const guard=await plugin(null,{apiBase,model});
  await guard.config({provider:{harniqo:provider},enabled_providers:['harniqo'],model:'harniqo/'+model});
  const response=await provider.options.fetch(apiBase+'/chat/completions',{method:'POST',body:JSON.stringify(request)});
  return {sent,status:response.status,text:await response.text()};
}

test('OpenCode validates a whole split UTF-8 stream before releasing any reply',async()=>{
  const text=': ping\n\n'+line(model)+line(model)+done;
  assert.deepEqual(await guarded(text),{sent:1,status:200,text});
  for(const body of [line('other')+done,line(model)+line('other')+done,line(model),line(undefined)+done,
    done,line(model).trim()+'\n'+done,line(model)+done+line('other'),'data: invalid\n\n'+done,line(model)+'data: [DONE]\n\ndata: junk\n\n']) {
    const result=await guarded(body);
    assert.equal(result.status,422);
    assert.ok(!result.text.includes('中文'));
  }
});

test('OpenCode refuses wrong requests before dispatch and preserves upstream authorization failures',async()=>{
  for(const request of [{model:'other',stream:true},{model,stream:false}]) {
    const result=await guarded('',request);
    assert.equal(result.sent,0);
    assert.equal(result.status,422);
  }
  assert.equal((await guarded('',undefined,401)).status,401);
});

test('OpenCode bounds response storage and cancels oversized streams',async()=>{
  let stopped=false;
  const options={baseURL:'http://127.0.0.1:0',fetch:async ()=>new Response(new ReadableStream({
    pull(c){c.enqueue(new Uint8Array(65536));},
    cancel(){stopped=true;},
  }),{headers:{'content-type':'text/event-stream'}})};
  const guard=await plugin(null,{apiBase,model});
  const provider={options,npm:'@ai-sdk/openai-compatible',models:{[model]:{}}};
  await guard.config({provider:{harniqo:provider},enabled_providers:['harniqo'],model:'harniqo/'+model});
  const result=await options.fetch(apiBase+'/chat/completions',{method:'POST',body:JSON.stringify({model,stream:true})});
  assert.equal(result.status,422);
  assert.ok(stopped);
});
