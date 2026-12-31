import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { X509Certificate, createHash, createHmac, randomUUID as id, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planVm } from './managed-vm.mjs';
import { managedGateway } from '../../apps/control-plane/workspace-model.ts';
import { managedReader } from '../../apps/runner/supervisor/managed-vm.mjs';

const sha = v=>createHash('sha256').update(v).digest('hex');
function fixture() {
  const ids=names=>Object.fromEntries(names.split(' ').map(k=>[k,id()]));
  const b=ids('organizationId projectId deploymentId deploymentRevisionId principalId sessionId workspaceId runtimeInstanceId inputSnapshotId platformEpoch');
  const o={...ids('option_id execution_target_id harness_release_id adapter_release_id endpoint_ref secret_ref budget_policy_id'),
    model:'test_model',image_digest:'sha256:'+sha('image'),
    limits:{vcpus:1,memory_mib:1024,disk_mib:8192,wall_time_seconds:60,max_output_bytes:4096}};
  const resource=id();
  const vm={slot:1,slots:1,resource_id:resource,template_id:'managed-'+resource,runner_id:id(),issuer_id:sha('issuer'),
    base_sha256:sha('base'),base_manifest_sha256:sha('manifest'),adapter_sha256:sha('adapter'),image_digest:o.image_digest};
  const c={preparation_id:resource,binding:b,configuration_revision_id:id(),option:o,vm,
    configuration_sha256:sha(['harniqo.configuration.v1',b.organizationId,b.projectId,b.deploymentId,o.option_id,o.execution_target_id,
      o.harness_release_id,o.adapter_release_id,o.image_digest,o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,
      ...Object.values(o.limits)].join('\n'))};
  const p={kind:'workspace-vm',runnerId:vm.runner_id,platformEpoch:b.platformEpoch,organizationId:b.organizationId,projectId:b.projectId,
    executionTargetId:o.execution_target_id,adapterSha256:vm.adapter_sha256,baseSha256:vm.base_sha256,
    baseManifestSha256:vm.base_manifest_sha256,imageId:o.image_digest,supervisorUid:process.getuid()+1,supervisorGid:222,
    stateRoot:'/private/state',imagesRoot:'/private/images',issuerKeyFile:'/private/issuer',
    controllerCertFile:'/private/controller',controllerCaFile:'/private/authority',
    routes:[{endpointRef:o.endpoint_ref,secretRef:o.secret_ref,modelPath:'/v1'}],
    slots:[{networkId:id(),directory:'/private/ipc',gatewayIp:'10.10.1.1',guestIp:'10.10.1.2',modelPort:10062,connectorPort:10061,
      modelKeyFile:'/private/master',gatewayCaFile:'/private/ca'}]};
  return {p,c};
}

test('VM placement binds the exact approved skill order and bytes to the seed',()=>{
  const {p,c}=fixture(),o=c.option,b=c.binding;
  const content='---\nname: outline\ndescription: Summarize\n---\nReturn headings.';
  const ref={name:'outline',version:'1.0.0',sha256:sha(content)};
  o.skills=[ref];
  o.tool_policy={read_inputs:false,write_output:'disabled',clarify:false};
  c.skill_documents=[{...ref,content}];
  c.configuration_sha256=sha(['harniqo.configuration.v3',b.organizationId,b.projectId,b.deploymentId,o.option_id,
    o.execution_target_id,o.harness_release_id,o.adapter_release_id,o.image_digest,o.model,o.endpoint_ref,o.secret_ref,
    o.budget_policy_id,...Object.values(o.limits),false,'disabled',false,'outline@1.0.0:'+ref.sha256].join('\n'));
  assert.deepEqual(planVm(p,c).guest.skillDocuments,c.skill_documents);
  assert.throws(()=>planVm(p,{...c,skill_documents:[]}),/configuration_unavailable/);
});

test('MCP authorization is part of the immutable VM seed and never carries a long-lived secret',()=>{
  const {p,c}=fixture(),o=c.option,b=c.binding;
  const pin={name:'reports',version:'1.0',installation_id:id(),manifest_sha256:sha('manifest'),tools:['lookup','search']};
  o.mcp=[pin];
  o.tool_policy={read_inputs:false,write_output:'disabled',clarify:false};
  c.configuration_sha256=sha(['harniqo.configuration.v5',b.organizationId,b.projectId,b.deploymentId,o.option_id,
    o.execution_target_id,o.harness_release_id,o.adapter_release_id,o.image_digest,o.model,o.endpoint_ref,o.secret_ref,
    o.budget_policy_id,...Object.values(o.limits),false,'disabled',false,
    [pin.installation_id,pin.manifest_sha256,pin.name,pin.version,'lookup,search'].join(':')].join('\n'));
  assert.deepEqual(planVm(p,c).guest.profile.configurationProfile.mcp,[pin]);
  for (const invalid of [{tools:['admin']},{token:'synthetic'},{tools:['lookup','lookup']},{manifest_sha256:sha('other')}]) {
    o.mcp=[{...pin,...invalid}];
    assert.throws(()=>planVm(p,c));
  }
});

test('a placement can only select its registered runner, scoped release, network and approved model route',()=>{
  const {p,c}=fixture();
  const plan=planVm(p,c);
  assert.equal(plan.guest.resourceId,c.preparation_id);
  assert.equal(plan.guest.network.guest_ip,p.slots[0].guestIp);
  assert.equal(plan.guest.profile.configurationProfile.configurationSha256,c.configuration_sha256);
  assert.ok(!JSON.stringify(plan).includes('/private'));
  for (const diff of [{runnerId:id()},{platformEpoch:id()},{projectId:id()},{routes:[]},{executionTargetId:id()},
    {imageId:'sha256:'+sha('other')},{baseSha256:sha('other')},{adapterSha256:sha('other')},{slots:[...p.slots,...p.slots]}]) {
    assert.throws(()=>planVm({...p,...diff},c),/configuration_unavailable/);
  }
  for (const diff of [{slot:0},{slot:2},{slots:2},{resource_id:id()},{template_id:'other'},{issuer_id:'invalid'}]) {
    assert.throws(()=>planVm(p,{...c,vm:{...c.vm,...diff}}),/configuration_unavailable/);
  }
  assert.throws(()=>planVm(p,{...c,option:{...c.option,model:'other'}}),/configuration_unavailable/);
});

test('gateway and runner follow the current owner only, expire readiness and keep a claimed connector across withdrawal',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'hqo-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const directory=join(root,'ipc'),status=join(root,'status'),uid=process.getuid();
  for (const d of [directory,status]) { await mkdir(d); await chmod(d,0o750); }
  const socket=join(directory,'broker.sock');
  const server=createServer();
  await new Promise((resolve,reject)=>server.once('error',reject).listen(socket,resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await chmod(socket,0o660);
  const {p,c}=fixture(),{guest}=planVm(p,c),slot=p.slots[0];
  const {runnerId,organizationId,projectId,executionTargetId,platformEpoch}=p;
  const {networkId,guestIp,connectorPort,gatewayIp,modelPort}=slot;
  const target=join(directory,'target.json'), statusFile=join(status,'ready'), modelKeyFile=join(root,'master');
  const master=randomBytes(32);
  await writeFile(modelKeyFile,master,{mode:0o600});
  const key=createHmac('sha256',master).update('harniqo-workspace-v1\0'+guest.resourceId).digest();
  const certFile=join(root,'guest.pem'),keyFile=join(root,'key.pem');
  execFileSync(process.env.HARNIQO_OPENSSL || 'openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
    '-nodes','-days','1','-subj','/CN='+guest.resourceId,'-keyout',keyFile,'-out',certFile,'-addext','basicConstraints=critical,CA:FALSE',
    '-addext','subjectAltName=IP:'+guestIp],{stdio:'pipe'});
  const scope={organizationId,projectId,executionTargetId,platformEpoch};
  const record={...scope,networkId,runnerId,network:guest.network,resourceId:guest.resourceId,workspaceId:c.binding.workspaceId,
    controllerSha256:sha(new X509Certificate(await readFile(certFile)).raw),gatewayCaSha256:sha('gateway-ca'),
    runtimeInstanceId:c.binding.runtimeInstanceId,modelKeySha256:sha(key),guestCertificate:await readFile(certFile,'utf8'),
    brokerConfigurationSha256:sha('broker'),templateId:c.vm.template_id,configurationSha256:c.configuration_sha256,...p.routes[0]};
  async function publish(r) { await writeFile(target,JSON.stringify(r)); await chmod(target,0o640); }
  const events=[];
  const gateway=managedGateway({networkId,runnerId,brokerUid:uid,directory,statusFile,host:gatewayIp,port:modelPort,guest:guestIp,
    routes:[{...p.routes[0],providerBase:'https://provider.example/v1'}],modelKeyFile,caFile:'/trusted/gateway-ca'},async(cfg,derived,trust)=>{
      assert.deepEqual(trust,{caFile:'/trusted/gateway-ca',hash:record.gatewayCaSha256});
      assert.deepEqual(derived,key);
      assert.equal(cfg.providerBase,'https://provider.example/v1');
      events.push(cfg.resourceId);
      return async()=>events.push('stopped');
    });
  const sync=await managedReader({...scope,targets:[],managedWorkspaces:{brokerUid:uid,brokerGid:process.getgid()||1,
    gatewayUid:uid,runnerId,capacity:1,certFile,keyFile,slots:[{directory,networkId,guestIp,connectorPort,statusFile}]}});
  const claims=[],targets=new Map(),issues=[];
  const refresh=()=>sync(runnerId,targets,{assignments:()=>claims,value:()=>null},err=>issues.push(err.message));
  await gateway.refresh();
  assert.equal(await refresh(),0);
  await publish({...record,secretRef:id()});
  await assert.rejects(gateway.refresh(),/unexpected_slot_route/);
  await publish({...record,modelKeySha256:sha('old')});
  await assert.rejects(gateway.refresh(),/unexpected_slot_key/);
  await publish(record);
  assert.equal(await refresh(),0);
  await gateway.refresh();
  await gateway.refresh();
  assert.deepEqual(events,[guest.resourceId]);
  assert.equal(await refresh(),1);
  assert.equal(targets.get(record.runtimeInstanceId).offer.vm_slot.resource_id,guest.resourceId);
  await utimes(statusFile,new Date(0),new Date(0));
  assert.equal(await refresh(),0);
  await gateway.refresh();
  assert.equal(await refresh(),1);
  const previous=targets.get(record.runtimeInstanceId);
  claims.push({assignment:{runtime_instance_id:record.runtimeInstanceId}});
  await unlink(target);
  await gateway.refresh();
  assert.equal(await refresh(),0);
  assert.equal(targets.get(record.runtimeInstanceId).connector,previous.connector);
  assert.ok(targets.get(record.runtimeInstanceId).unavailable);
  claims.pop();
  assert.equal(await refresh(),0);
  assert.equal(targets.size,0);
  assert.deepEqual(events,[guest.resourceId,'stopped']);
  await publish({...record,projectId:id()});
  assert.equal(await refresh(),0);
  await publish({...record,controllerSha256:sha('wrong-controller')});
  assert.equal(await refresh(),0);
  assert.deepEqual(issues,['connector_scope_changed','connector_scope_changed']);
  await assert.rejects(()=>sync(id(),targets,{},()=>{}),/unexpected_runner_identity/);
  await gateway.close();
});
