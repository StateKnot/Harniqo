import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { runtime } from './openclaw-entrypoint.mjs';

test('dedicated Gateway pins one model, limits tools and leaves credentials out of configuration',()=>{
  const token=randomUUID(),key=randomUUID();
  const model={base_url:'https://example.invalid/v1',model:'model-one'};
  const {config,env}=runtime(model,key,token,model.model);
  for (const credential of [key,token]) assert.ok(!JSON.stringify(config).includes(credential));
  assert.equal(env.HARNIQO_MODEL_API_KEY,key);
  assert.equal(env.HARNIQO_GATEWAY_TOKEN,token);
  assert.equal(env.NODE_OPTIONS,undefined);
  assert.equal(env.HARNIQO_AUDIT_FILE,undefined);
  assert.deepEqual(config.agents.defaults.model,{primary:'harniqo/model-one',fallbacks:[]});
  assert.deepEqual(config.tools.allow,['read','write']);
  assert.equal(config.tools.fs.workspaceOnly,true);
  assert.equal(config.gateway.controlUi.enabled,false);
  assert.throws(()=>runtime(model,key,token,'different'));
  assert.throws(()=>runtime(model,key,'',model.model));
  assert.throws(()=>runtime({...model,base_url:'http://example.invalid'},key,token,model.model));
  assert.throws(()=>runtime({...model,tools:['exec']},key,token,model.model));
});
