import assert from 'node:assert/strict';
import test from 'node:test';
import { install } from './openclaw-model-guard.mjs';

test('OpenClaw preload checks chat streams, preserves unrelated calls and stops a substituted answer',async()=>{
  const base='https://gateway.invalid/v1',model='approved';
  const url=base+'/chat/completions';
  const calls=[];
  const target={async fetch(input,init){
    calls.push([input,init]);
    return new Response('data: '+JSON.stringify({model:'other',choices:[{delta:{content:'unverified'}}]})+'\n\ndata: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}});
  }};
  install(target,base,model);
  const body=JSON.stringify({model,stream:true});
  assert.equal((await target.fetch('http://localhost/health')).status,200);
  const response=await target.fetch(new URL(url),{method:'POST',body});
  assert.equal(response.status,422);
  assert.doesNotMatch(await response.text(),/unverified/);
  assert.equal(calls[1][1].redirect,'error');
  const changed=await target.fetch(url,{method:'POST',body:JSON.stringify({model:'other',stream:true})});
  assert.equal(changed.status,422);
  assert.equal(calls.length,2);
});
