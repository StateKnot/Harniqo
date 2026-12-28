import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { runtime } from './openclaw-entrypoint.mjs';

test('dedicated Gateway pins one model, limits tools and leaves credentials out of configuration',()=>{
  const token=randomUUID(),key=randomUUID();
  const model={base_url:'https://example.invalid/v1',model:'model-one'};
  const {config,env}=runtime(model,key,token,model.model);
  for (const credential of [key,token]) assert.ok(!JSON.stringify(config).includes(credential));
  assert.equal(env.HARNIQO_MODEL_API_KEY,key);
  assert.equal(env.HARNIQO_GATEWAY_TOKEN,token);
  assert.deepEqual(config.commands,{text:false,native:false,nativeSkills:false});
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

test('dedicated Gateway accepts one explicit CA without relaxing transport or writing it to the native profile',()=>{
  const input={model:'private',base_url:'https://provider.test/v1'};
  const prepare=model=>runtime(model,randomUUID(),randomUUID(),input.model);
  const ca=rootCertificates[0];
  assert.equal(prepare(input).gatewayCa,undefined);
  const {config,gatewayCa}=prepare({...input,gateway_ca_pem:ca});
  assert.equal(gatewayCa,new X509Certificate(ca).toString());
  assert.ok(!JSON.stringify(config).includes('CERTIFICATE'));
  for (const value of [null,42,'','/tmp/file',ca+'\n'+ca,ca+'\nother']) {
    assert.throws(()=>prepare({...input,gateway_ca_pem:value}));
  }
  assert.throws(()=>prepare({...input,gateway_ca_pem:ca,base_url:'http://provider.test'}));
});

import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { install } from './openclaw-output/index.mjs';

test('protected profile only writes the exact payload after a single native grant',async t=>{
  const {config}=runtime({base_url:'https://example.invalid/v1',model:'model-one'},randomUUID(),randomUUID(),'model-one',true);
  assert.deepEqual(config.plugins.allow,['harniqo-output']);
  assert.deepEqual(config.tools.allow,['read','harniqo_write_output']);
  assert.ok(config.tools.deny.includes('write'));
  assert.equal(config.tools.toolSearch,false);
  const manifest=JSON.parse(await readFile(new URL('./openclaw-output/openclaw.plugin.json',import.meta.url),'utf8'));
  assert.deepEqual(manifest.contracts.tools,['harniqo_write_output']);
  const workspace=await realpath(await mkdtemp(join(tmpdir(),'harniqo-output-')));
  t.after(()=>rm(workspace,{recursive:true,force:true}));
  let tool,hook;
  install({registerTool(value){tool=value;},on(name,fn){assert.equal(name,'before_tool_call');hook=fn;}},workspace);
  const attempt=randomUUID(),file={attempt_id:attempt,filename:'工作报告.txt',content:'approved text'};
  const dir=join(workspace,'harniqo-run-'+attempt,'outputs');
  await mkdir(dir,{recursive:true});
  const path=join(dir,file.filename);
  const call='call_1',ctx={agentId:'main',runId:'run_'+attempt.replaceAll('-',''),sessionKey:'agent:main:harniqo-'+randomUUID(),toolCallId:call};
  const request=(params=file,context=ctx)=>hook({toolName:tool.name,params},context);
  assert.ok(request({...file,filename:'../escape'}).block);
  assert.ok(request(file,{...ctx,runId:'foreign'}).block);
  assert.ok(request({...file,attempt_id:randomUUID()}).block);
  await assert.rejects(tool.execute(call,file),/approval_required/u);
  for (const value of ['deny','allow-always','timeout','cancelled']) {
    request().requireApproval.onResolution(value);
    await assert.rejects(tool.execute(call,file),/approval_required/u);
  }
  request().requireApproval.onResolution('allow-once');
  await assert.rejects(tool.execute(call,{...file,content:'changed'}),/approval_required/u);
  await assert.rejects(readFile(path),{code:'ENOENT'});
  const approval=request().requireApproval;
  assert.deepEqual(approval.allowedDecisions,['allow-once','deny']);
  assert.ok(!approval.description.includes(file.content));
  approval.onResolution('allow-once');
  await tool.execute(call,file);
  assert.equal(await readFile(path,'utf8'),file.content);
  approval.onResolution('allow-once');
  await assert.rejects(tool.execute(call,file),/approval_required/u);
});
