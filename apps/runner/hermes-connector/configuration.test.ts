import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ConnectorBinding } from './index.ts';
import { memoryBinding, parseMaterialization, verifyMaterialization } from './configuration.ts';

test('configured proof is reconstructed from private model, mounted identities, adapter bytes, image and resource limits', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),'harniqo-config-proof-')));
  t.after(() => rm(root,{recursive:true,force:true}));
  const b: ConnectorBinding = { organizationId:randomUUID(),projectId:randomUUID(),principalId:randomUUID(),
    executionTargetId:randomUUID(),configurationRevisionId:randomUUID(),deploymentRevisionId:randomUUID(),
    runtimeInstanceId:randomUUID(),workspaceId:randomUUID(),harnessReleaseId:randomUUID(),platformEpoch:randomUUID(),
    instanceGeneration:1,budgetPolicyId:randomUUID() };
  const p = { deploymentId:randomUUID(),optionId:randomUUID(),adapterReleaseId:randomUUID(),endpointRef:randomUUID(),
    secretRef:randomUUID(),referenceDirectory:root,configurationSha256:'0'.repeat(64),diskMiB:10485760,maxOutputBytes:2000 };
  const endpoint = join(root,'endpoints',p.endpointRef);
  await Promise.all([endpoint,join(root,'secrets'),join(root,'adapters'),join(root,'home'),join(root,'workspace')].map(path=>mkdir(path,{recursive:true,mode:0o700})));
  const model = join(endpoint,p.optionId+'.json');
  const secret = join(root,'secrets',p.secretRef);
  const url = 'https://model.invalid/v1';
  const adapter = await readFile(new URL('../../../packages/adapters/hermes/adapter.ts',import.meta.url));
  const write = (path:string,data:string) => writeFile(path,data,{mode:0o600});
  await Promise.all([write(model,JSON.stringify({model:'test',base_url:url})),write(join(endpoint,'base-url'),url),write(secret,'test-only'),
    write(join(root,'adapters',p.adapterReleaseId),createHash('sha256').update(adapter).digest('hex'))]);
  const nativeTokenFile=join(root,'native.token');
  await write(nativeTokenFile,'private-test-token');
  const paths={workspaceDirectory:join(root,'workspace'),nativeTokenFile};
  const mounts = [[nativeTokenFile,'/run/secrets/api-token',false],[model,'/run/config/model.json',false],[secret,'/run/secrets/model-api-key',false],
    [join(root,'workspace'),'/data/workspace',true],[join(root,'home'),'/data/hermes',true]].map(([Source,Destination,RW])=>({Source,Destination,RW,Type:'bind'}));
  const facts = {nanoCpus:2e9,memory:256*1048576,swap:256*1048576,image:'sha256:'+'1'.repeat(64),running:false,mounts};
  p.configurationSha256 = createHash('sha256').update(['harniqo.configuration.v1',b.organizationId,b.projectId,p.deploymentId,p.optionId,b.executionTargetId,
    b.harnessReleaseId,p.adapterReleaseId,facts.image,'test',p.endpointRef,p.secretRef,b.budgetPolicyId,2,256,p.diskMiB,60,p.maxOutputBytes].join('\n')).digest('hex');
  const profile = parseMaterialization(p);
  assert.equal(await verifyMaterialization(profile,b,facts,60000,paths),p.configurationSha256);
  const other=join(root,'other');
  await mkdir(other,{mode:0o700});
  for (const [destination,source] of [
    ['/data/hermes',other],['/data/workspace',other],['/run/secrets/api-token',secret],
  ] as const) {
    const changed=mounts.map(m=>m.Destination===destination?{...m,Source:source}:m);
    await assert.rejects(verifyMaterialization(profile,b,{...facts,mounts:changed},60000,paths),{code:'invalid_configuration'},destination);
  }
  for (const invalid of [mounts.slice(1),[...mounts,mounts[0]!]]) {
    await assert.rejects(verifyMaterialization(profile,b,{...facts,mounts:invalid},60000,paths),{code:'invalid_configuration'});
  }
  const toolPolicy={read_inputs:true,write_output:'approval',clarify:false};
  const configurationSha256=createHash('sha256').update(['harniqo.configuration.v2',b.organizationId,b.projectId,
    p.deploymentId,p.optionId,b.executionTargetId,b.harnessReleaseId,p.adapterReleaseId,facts.image,'test',
    p.endpointRef,p.secretRef,b.budgetPolicyId,2,256,p.diskMiB,60,p.maxOutputBytes,true,'approval',false].join('\n')).digest('hex');
  const limited=parseMaterialization({...p,configurationSha256,toolPolicy});
  await assert.rejects(verifyMaterialization(limited,b,facts,60000,paths));
  for (const change of [{write_output:'automatic'},{shell:true},{read_inputs:'true'}]) {
    assert.throws(()=>parseMaterialization({...p,toolPolicy:{...toolPolicy,...change}}));
  }
  const writePolicy=(policy:object)=>write(model,JSON.stringify({model:'test',base_url:url,tool_policy:policy}));
  await writePolicy(toolPolicy);
  assert.equal(await verifyMaterialization(limited,b,facts,60000,paths),configurationSha256);
  await assert.rejects(verifyMaterialization(profile,b,facts,60000,paths));
  for (const memoryPolicy of ['global',null,42]) assert.throws(()=>parseMaterialization({...limited,memoryPolicy}));
  assert.throws(()=>parseMaterialization({...profile,memoryPolicy:'workspace'}));
  const v4=createHash('sha256').update(['harniqo.configuration.v4',b.organizationId,b.projectId,p.deploymentId,p.optionId,
    b.executionTargetId,b.harnessReleaseId,p.adapterReleaseId,facts.image,'test',p.endpointRef,p.secretRef,
    b.budgetPolicyId,2,256,p.diskMiB,60,p.maxOutputBytes,true,'approval',false,'workspace'].join('\n')).digest('hex');
  const workspace=parseMaterialization({...limited,memoryPolicy:'workspace',configurationSha256:v4});
  const scoped=join(endpoint,p.optionId+'.'+b.workspaceId+'.json');
  const scopedFacts={...facts,mounts:mounts.map(m=>m.Source===model ? {...m,Source:scoped} : m)};
  const saveScope=(binding: ConnectorBinding)=>write(scoped,JSON.stringify({model:'test',base_url:url,
    tool_policy:toolPolicy,memory:memoryBinding('workspace',binding)}));
  await saveScope(b);
  assert.equal(await verifyMaterialization(workspace,b,scopedFacts,60000,paths),v4);
  await assert.rejects(verifyMaterialization(workspace,b,facts,60000,paths));
  for (const field of ['organizationId','projectId','principalId','workspaceId','deploymentRevisionId']) {
    await saveScope({...b,[field]:randomUUID()});
    await assert.rejects(verifyMaterialization(workspace,b,scopedFacts,60000,paths));
  }
  const changed={...toolPolicy,clarify:true};
  await writePolicy(changed);
  await assert.rejects(verifyMaterialization(limited,b,facts,60000,paths));
  await assert.rejects(verifyMaterialization(parseMaterialization({...limited,toolPolicy:changed}),b,facts,60000,paths));
  await write(model,JSON.stringify({model:'test',base_url:url}));
  const ca = join(root,'gateway-ca.pem');
  await write(ca,'fixture trust root');
  const certMount = {Type:'bind',Source:ca,Destination:'/run/config/gateway-ca.pem',RW:false};
  const vm = {...facts,mounts:[...mounts,certMount]};
  await assert.rejects(verifyMaterialization(profile,b,vm,60000,paths));
  await assert.rejects(verifyMaterialization(profile,b,facts,60000,paths,true));
  await assert.rejects(verifyMaterialization(profile,b,vm,60000,paths,true));
  await write(model,JSON.stringify({model:'test',base_url:url,tool_step_protocol:1}));
  assert.equal(await verifyMaterialization(profile,b,vm,60000,paths,true),p.configurationSha256);
  for (const changed of [{Source:model},{RW:true}]) {
    await assert.rejects(verifyMaterialization(profile,b,{...vm,mounts:[...mounts,{...certMount,...changed}]},60000,paths,true));
  }
  await write(model,JSON.stringify({model:'test',base_url:url}));
  for (const invalid of [{nanoCpus:1e9},{swap:-1},{image:'sha256:'+'2'.repeat(64)},{running:true,pid:0},{mounts:[...mounts,{Type:'bind',Source:root,Destination:'/opt',RW:false}]}]) {
    await assert.rejects(verifyMaterialization(profile,b,{...facts,...invalid},60000,paths));
  }
  await assert.rejects(verifyMaterialization(profile,b,facts,59000,paths));
  await write(model,JSON.stringify({model:'replacement',base_url:url}));
  await assert.rejects(verifyMaterialization(profile,b,facts,60000,paths));
  await write(model,JSON.stringify({model:'test',base_url:'https://other.invalid/v1'}));
  await assert.rejects(verifyMaterialization(profile,b,facts,60000,paths));
});
