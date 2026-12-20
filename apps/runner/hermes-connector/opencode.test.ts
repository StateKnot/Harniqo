import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OpenCodeAdapter } from '../../../packages/adapters/opencode/adapter.ts';
import { OpenCodeServer } from '../../../packages/adapters/opencode/server.ts';
import { OpenCodeFixture } from './opencode.fixture.ts';

async function fixture(t:TestContext) {
  const server=new OpenCodeFixture();
  const stateDirectory=realpathSync(mkdtempSync(join(tmpdir(),'opencode-')));
  const binding={organizationId:randomUUID(),projectId:randomUUID(),principalId:randomUUID(),workspaceId:randomUUID(),
    executionTargetId:randomUUID(),deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),
    budgetPolicyId:randomUUID(),runtimeInstanceId:randomUUID(),harnessReleaseId:randomUUID(),platformEpoch:randomUUID(),instanceGeneration:1};
  const adapterOptions={...await server.listen(binding),nativeSessionId:server.id,stateDirectory};
  const signal=AbortSignal.timeout(10000);
  let client:OpenCodeAdapter|undefined;
  t.after(()=>{client?.close();server.close();rmSync(stateDirectory,{recursive:true,force:true});});
  return {server,adapterOptions,signal,api:new OpenCodeServer(adapterOptions),
    open:()=>{client?.close();return client=new OpenCodeAdapter(adapterOptions);},
    input:{nativeSessionId:server.id,text:'给出结果',idempotencyKey:randomUUID()}};
}

test('provisioning requires enforced credentials, pinned version, bound session and unchanged permissions',async t=>{
  const {server,api,adapterOptions,open,signal}=await fixture(t);
  assert.throws(()=>new OpenCodeServer({...adapterOptions,origin:'http://example.invalid'}));
  await assert.rejects(new OpenCodeServer({...adapterOptions,password:randomUUID()}).ready(signal),/auth_rejected/u);
  server.authDisabled=true;
  await assert.rejects(api.createSession(signal),/auth_not_enforced/u);
  server.authDisabled=false;
  server.version='other';
  await assert.rejects(api.createSession(signal),/version_mismatch/u);
  server.version='1.19.5';
  assert.equal(await api.createSession(signal),server.id);
  const client=open();
  await client.attach(server.id);
  server.session!.permission=[];
  await assert.rejects(client.attach(server.id),/permission_mismatch/u);
  server.session!.directory='/data/other';
  await assert.rejects(client.attach(server.id),/session_mismatch/u);
  delete server.session;
  assert.equal(await client.hasNativeSession(server.id,signal),false);
  assert.equal(server.creates,1);
});

test('lost acknowledgement binds to the exact stored message after restart and never resubmits',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  server.lose=true;
  await assert.rejects(open().start(input),/unavailable/u);
  const client=open();
  await assert.rejects(client.start(input),/unconfirmed/u);
  const user=server.messages[0]!.info;
  const message=user.id;
  user.id='msg_'+'b'.repeat(26);
  server.messages[0]!.parts[0]!.messageID=user.id;
  assert.equal(await client.recoverStart(server.id,input.idempotencyKey,signal),undefined);
  user.id=server.messages[0]!.parts[0]!.messageID=message;
  const id=await client.recoverStart(server.id,input.idempotencyKey,signal);
  assert.ok(id);
  assert.deepEqual(await client.start(input),{nativeRunId:id,replayed:true});
  await assert.rejects(client.start({...input,text:'changed'}));
  assert.equal(server.prompts.length,1);
  assert.equal((await client.inspect(id,server.id)).status,'running');
  server.active=false;
  assert.equal((await client.inspect(id,server.id)).status,'unknown');
  server.finish('完成',21);
  const result=await client.inspect(id,server.id);
  assert.deepEqual(result,{nativeRunId:id,nativeSessionId:server.id,status:'completed',model:server.model,output:'完成',tokens:{total:21}});
  assert.deepEqual(await open().inspect(id,server.id),result);
});

test('a previous turn cannot abort a new command, and model substitution cannot produce a visible reply',async t=>{
  const {server,api,open,signal,input}=await fixture(t);
  await api.createSession(signal);
  const client=open();
  const first=await client.start(input);
  server.finish('ok',1);
  await client.inspect(first.nativeRunId,server.id);
  const next=await client.start({...input,idempotencyKey:randomUUID()});
  assert.notEqual(server.prompts[0]?.messageID,server.prompts[1]?.messageID);
  assert.equal(await client.abort(first.nativeRunId,server.id,signal),false);
  assert.equal(await client.abort(next.nativeRunId,server.id,signal),true);
  assert.equal(server.aborts,1);
  assert.equal((await client.inspect(next.nativeRunId,server.id)).status,'running');
  server.finish('private',2,'other');
  assert.deepEqual(await client.inspect(next.nativeRunId,server.id),{nativeRunId:next.nativeRunId,nativeSessionId:server.id,status:'failed'});
});
