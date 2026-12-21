import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projections, reconcileManagedHost, attestTarget } from './managed-materialization.mjs';
import { encodePreparationJob, readPreparationJob, validateProfile } from './managed-host.mjs';

const hash=v=>createHash('sha256').update(v).digest('hex');
test('prepare resumes the same container and workspace; cleanup fences running, replaced and already-cleaned instances',async t=>{
  const tmp=await realpath(await mkdtemp(join(tmpdir(),'harniqo-managed-')));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const uid=randomUUID;
  const ids=Object.fromEntries(['organizationId','projectId','deploymentId','deploymentRevisionId','principalId',
    'sessionId','workspaceId','runtimeInstanceId','inputSnapshotId','platformEpoch'].map(k=>[k,uid()]));
  const lim={vcpus:1,memory_mib:512,disk_mib:10485760,wall_time_seconds:60,max_output_bytes:4096};
  const content='---\nname: outline\ndescription: Outline\n---\n列出要点。';
  const skill={name:'outline',version:'1.0.0',sha256:hash(content)};
  const o={memory_policy:"workspace",skills:[skill],option_id:uid(),execution_target_id:uid(),harness_release_id:uid(),adapter_release_id:uid(),endpoint_ref:uid(),
    tool_policy:{read_inputs:false,write_output:'approval',clarify:true},
    secret_ref:uid(),budget_policy_id:uid(),model:'example/model',image_digest:'sha256:'+'e'.repeat(64),limits:lim};
  const c={skill_documents:[{...skill,content}],preparation_id:uid(),option:o,configuration_revision_id:uid(),binding:ids,
    configuration_sha256:hash(['harniqo.configuration.v4',ids.organizationId,ids.projectId,ids.deploymentId,o.option_id,
      o.execution_target_id,o.harness_release_id,o.adapter_release_id,o.image_digest,o.model,o.endpoint_ref,o.secret_ref,o.budget_policy_id,
      lim.vcpus,lim.memory_mib,lim.disk_mib,lim.wall_time_seconds,lim.max_output_bytes,false,'approval',true,'outline@1.0.0:'+skill.sha256,'workspace'].join('\n'))};
  const p={organizationId:ids.organizationId,projectId:ids.projectId,executionTargetId:o.execution_target_id,networkId:'3'.repeat(64),
    stateRoot:join(tmp,'state'),referenceDirectory:join(tmp,'refs'),caFile:join(tmp,'ca.crt'),controllerCertFile:join(tmp,'ctrl.crt'),
    controllerKeyFile:join(tmp,'ctrl.key'),slots:[{name:'one',storageRoot:join(tmp,'slot'),serverCertFile:join(tmp,'s.crt'),
      serverKeyFile:join(tmp,'s.key'),nativePort:10084,connectorPort:10085}]};
  validateProfile(p);
  assert.throws(()=>projections(p,{...c,skill_documents:[{...skill,content:'changed'}]}),{code:'configuration_unavailable'});
  assert.deepEqual(projections(p,c).configurationProfile.toolPolicy,o.tool_policy);
  assert.throws(()=>projections(p,{...c,option:{...o,tool_policy:{...o.tool_policy,write_output:'automatic'}}}),
    {code:'configuration_unavailable'});
  assert.throws(()=>validateProfile({...p,slots:[p.slots[0],p.slots[0]]}),{code:'configuration_unavailable'});
  assert.throws(()=>projections({...p,organizationId:uid()},c),{code:'configuration_unavailable'});
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=fixture','-keyout',p.controllerKeyFile,
    '-out',p.controllerCertFile],{stdio:'ignore'});
  const endpoint=join(p.referenceDirectory,'endpoints',o.endpoint_ref);
  for (const dir of [p.stateRoot,p.slots[0].storageRoot,endpoint,join(p.referenceDirectory,'adapters'),join(p.referenceDirectory,'secrets')])
    await mkdir(dir,{recursive:true,mode:0o700});
  await writeFile(join(endpoint,'base-url'),'https://test.invalid/v1',{mode:0o600});
  await writeFile(join(p.referenceDirectory,'secrets',o.secret_ref),'synthetic',{mode:0o600});
  await writeFile(join(p.referenceDirectory,'adapters',o.adapter_release_id),
    hash(await readFile(new URL('../../packages/adapters/hermes/adapter.ts',import.meta.url))),{mode:0o600});
  let id='',tags={},running=false,creates=0,unit='',loseReceipt=true;
  const effects={
    mountpoints:async()=>[p.slots[0].storageRoot],
    storageFacts:async()=>({device:'fixture',inode:'42',bytes:BigInt(lim.disk_mib)*1048576n,capacity:10000n}),
    async docker(group,sub,...args) {
      assert.equal(group,'container');
      if (sub==='ls') return id;
      if (sub==='create') {
        assert.equal(args.at(-1),o.image_digest); assert.ok(args.includes('127.0.0.1:10084:8642'));
        assert.ok(args.includes('no-new-privileges')); assert.equal(args.includes('--privileged'),false);
        assert.equal(args.some(a=>a.includes('synthetic')),false);
        tags=Object.fromEntries(args.flatMap((arg,i)=>arg==='--label' ? [args[i+1].split('=')] : []));
        id='f'.repeat(64); creates++; if (loseReceipt) {loseReceipt=false; throw new Error('lost receipt');}
        return id;
      }
      if (sub==='inspect') return [JSON.stringify(tags),o.image_digest,String(running),running?'33':'0','/harniqo-'+ids.runtimeInstanceId,p.networkId,JSON.stringify({pinned:{NetworkID:p.networkId}})].join('\n');
      if (sub==='rm') {assert.deepEqual(args,[id]); id='';return '';}
      assert.fail('unexpected Docker action');
    },
    async systemctl(sub,...args) {
      if (sub==='show') return unit;
      if (sub==='enable') {unit=args.at(-1);return '';}
      if (sub==='disable') {unit='';return '';}
      if (sub==='is-active') return 'active';
      assert.ok(['stop','daemon-reload'].includes(sub));return '';
    },
    loadConnector:async target=>({ready:async()=>({ready:true,binding:target.binding,configurationSha256:c.configuration_sha256})})
  };
  const bytes=Buffer.from(encodePreparationJob({...c,lease_token:'never forward'}));
  const cut=bytes.indexOf('列')+1;
  assert.ok(cut>0);
  const job=await readPreparationJob([bytes.subarray(0,cut),bytes.subarray(cut)]);
  assert.deepEqual(job,c);
  await assert.rejects(readPreparationJob([Buffer.alloc(65537)]),{code:'configuration_unavailable'});
  const prepare=()=>reconcileManagedHost('prepare',p,job,effects);
  const cleanup=()=>reconcileManagedHost('cleanup',p,c,effects);
  await assert.rejects(prepare(),/lost receipt/);
  const target=await prepare();
  assert.equal(target.origin,'https://127.0.0.1:10085');
  const config=JSON.parse(await readFile(join(unit,'..','connector.json'),'utf8'));
  assert.deepEqual(config.configurationProfile.skills,[skill]);
  const mounted=JSON.parse(await readFile(join(endpoint,o.option_id+'.'+ids.workspaceId+'.json'),'utf8'));
  assert.deepEqual(mounted.skills,c.skill_documents);
  assert.deepEqual(mounted.memory,{mode:'workspace',scope:hash(['harniqo.memory.v1',ids.organizationId,ids.projectId,
    ids.principalId,ids.workspaceId,ids.deploymentRevisionId].join('\n'))});
  await writeFile(join(config.workspaceDirectory,'retained'),'test');
  assert.deepEqual(await prepare(),target); assert.equal(creates,1);
  assert.equal(await readFile(join(config.workspaceDirectory,'retained'),'utf8'),'test');
  const second={...c,preparation_id:uid(),binding:{...ids,runtimeInstanceId:uid()}};
  await assert.rejects(reconcileManagedHost('prepare',p,second,effects),{code:'capacity_unavailable'});
  running=true; await assert.rejects(cleanup(),{code:'instance_busy'}); running=false;
  const nonce=tags['org.harniqo.owner'];tags['org.harniqo.owner']='foreign';
  await assert.rejects(cleanup(),{code:'resource_conflict'}); assert.ok(id);
  tags['org.harniqo.owner']=nonce;await cleanup();await cleanup();
  assert.equal(id,'');assert.equal(unit,'');assert.deepEqual(await readdir(p.slots[0].storageRoot),[]);
  assert.deepEqual(await readdir(join(p.stateRoot,'operations')),[]);
  assert.equal((await readdir(join(p.stateRoot,'cleaned'))).length,1);
  await assert.rejects(prepare(),{code:'resource_conflict'});
  await assert.rejects(attestTarget(target,c.configuration_sha256,{ready:async()=>({ready:true,binding:target.binding,configurationSha256:'0'.repeat(64)})}),{code:'resource_conflict'});
});
