import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installModelCredential, matchesModelCredential, workspaceModelCredential } from '../../apps/runner/hermes-connector/workspace-credential.ts';
import { guestPlan, prepareGuest } from './workspace-guest.mjs';
import { seedInputs } from './workspace-seed.mjs';

const sha = x => createHash('sha256').update(x).digest('hex');
function fixture(toolPolicy,skills,memoryPolicy) {
  const ids = names => Object.fromEntries(names.split(' ').map(k=>[k,randomUUID()]));
  const b={...ids('organizationId projectId principalId workspaceId executionTargetId deploymentRevisionId configurationRevisionId budgetPolicyId runtimeInstanceId harnessReleaseId platformEpoch'),instanceGeneration:1};
  const p={...ids('deploymentId optionId endpointRef secretRef adapterReleaseId'),diskMiB:8192,maxOutputBytes:1024};
  const model='hermes-test', imageId='sha256:'+sha('image');
  if (toolPolicy) p.toolPolicy=toolPolicy;
  if (skills) p.skills=skills;
  if (memoryPolicy) p.memoryPolicy=memoryPolicy;
  p.configurationSha256=sha([memoryPolicy?'harniqo.configuration.v4':skills?'harniqo.configuration.v3':toolPolicy?'harniqo.configuration.v2':'harniqo.configuration.v1',b.organizationId,b.projectId,p.deploymentId,p.optionId,b.executionTargetId,
    b.harnessReleaseId,p.adapterReleaseId,imageId,model,p.endpointRef,p.secretRef,b.budgetPolicyId,1,1024,8192,60,1024,
    ...(toolPolicy?[toolPolicy.read_inputs,toolPolicy.write_output,toolPolicy.clarify]:[]), ...(skills??[]).map(s=>s.name+'@'+s.version+':'+s.sha256),...(memoryPolicy?[memoryPolicy]:[])].join('\n'));
  return {resourceId:randomUUID(),model,modelPath:'/compatible-mode/v1',adapterSha256:sha('adapter'),
    profile:{binding:b,imageId,runDeadlineMs:60000,configurationProfile:p},
    network:{guest_ip:'10.10.1.2',gateway_ip:'10.10.1.1',connector_port:10051,model_port:10052}};
}

test('guest rejects mismatched network, unbound fields and drift from the published model',()=>{
  const spec=fixture();
  for (const changed of [{...spec,model:'other'},{...spec,network:{...spec.network,gateway_ip:'10.10.1.5'}},
    {...spec,profile:{...spec.profile,controllerKey:'forbidden'}},{...spec,providerToken:'forbidden'}]) {
    assert.throws(()=>guestPlan(changed,'/refs'),/identity_changed/);
  }
});

test('NoCloud seed, restart and second boot reuse only the same workspace data and immutable container',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'hqo-vm-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dirs={};
  for (const dir of ['source','state','data','boot']) {
    dirs[dir]=join(root,dir);
    await mkdir(dirs[dir],{mode:0o700});
  }
  const toolPolicy={read_inputs:true,write_output:'disabled',clarify:false};
  const content='---\nname: summary\ndescription: Summarize\n---\nList key points.';
  const skill={name:'summary',version:'1.2.0',sha256:sha(content)};
  const spec=fixture(toolPolicy,[skill],'workspace'), key=randomBytes(32), {source,data,boot}=dirs;
  spec.skillDocuments=[{...skill,content}];
  const put=(name,value)=>writeFile(join(source,name),value,{mode:0o600});
  await put('guest.json',JSON.stringify(spec));
  await put('model.key',key);
  const openssl=(...args)=>execFileSync(process.env.HARNIQO_OPENSSL || 'openssl',args,{cwd:source,stdio:'pipe'});
  for (const name of ['controller','guest']) {
    openssl('req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-days','1',
      '-subj','/CN='+name,'-keyout',name+'.key','-out',name+'.pem','-addext',name==='guest'?'basicConstraints=critical,CA:FALSE':'basicConstraints=critical,CA:TRUE',
      ...(name==='guest'?['-addext','subjectAltName=IP:10.10.1.2']:[]));
    await chmod(join(source,name+'.pem'),0o600);
  }
  await put('controller-ca.pem',await readFile(join(source,'controller.pem')));
  await put('gateway-ca.pem',await readFile(join(source,'guest.pem')));
  await assert.rejects(seedInputs(source),/invalid_seed_identity/);
  await put('gateway-ca.pem',await readFile(join(source,'controller.pem')));
  const seed=await seedInputs(source);
  const networkId=randomUUID();
  const managed=await seedInputs(source,networkId);
  const mac=sha(Buffer.from(networkId.replaceAll('-',''),'hex')).slice(0,10).match(/../gu);
  assert.equal(JSON.parse(managed['network-config']).ethernets.workspace.match.macaddress,['52',...mac].join(':'));
  assert.equal(JSON.parse(managed['meta-data'])['instance-id'],spec.resourceId);
  assert.equal(managed['user-data'],seed['user-data']);
  const files=JSON.parse(seed['user-data'].split('\n')[1]).write_files;
  assert.deepEqual(files.map(f=>f.path.split('/').pop()).sort(),['controller-ca.pem','controller.pem','gateway-ca.pem','guest.json','guest.key','guest.pem','model.key']);
  assert.ok(files.every(f=>f.permissions==='0600'));
  assert.deepEqual(JSON.parse(seed['network-config']).ethernets.workspace.addresses,['10.10.1.2/30']);
  const network=sha('bridge'), id=sha('container');
  let args, labels={};
  const engine=async (kind,op,...params)=>{
    if (kind==='network' && op==='inspect') return network;
    if (op==='ls') return args ? id : '';
    if (op==='create') {
      assert.equal(args,undefined);
      args=params;
      params.forEach((p,i)=>{if (p==='--label') { const [name,value]=params[i+1].split('='); labels[name]=value; }});
      return id;
    }
    assert.equal(op,'inspect');
    return [JSON.stringify(labels),spec.profile.imageId,'false',0,'/harniqo-'+spec.profile.binding.runtimeInstanceId,network,'{}'].join('\n');
  };
  await prepareGuest(dirs,engine);
  assert.ok(!args.join(' ').includes(source));
  assert.ok(args.includes('SSL_CERT_FILE=/run/config/gateway-ca.pem'));
  assert.ok(args.includes('REQUESTS_CA_BUNDLE=/run/config/gateway-ca.pem'));
  assert.ok(args.some(arg=>arg.endsWith('gateway-ca.pem",dst=/run/config/gateway-ca.pem,readonly')));
  assert.equal((await readFile(join(boot,'references','gateway-ca.pem'),'utf8')).trim(),
    (await readFile(join(source,'gateway-ca.pem'),'utf8')).trim());
  const profile=spec.profile.configurationProfile;
  const modelFile=join(boot,'references','endpoints',profile.endpointRef,profile.optionId+'.'+spec.profile.binding.workspaceId+'.json');
  assert.equal(JSON.parse(await readFile(modelFile,'utf8')).tool_step_protocol,1);
  assert.deepEqual(JSON.parse(await readFile(modelFile,'utf8')).tool_policy,toolPolicy);
  assert.deepEqual(JSON.parse(await readFile(modelFile,'utf8')).skills,spec.skillDocuments);
  assert.throws(()=>guestPlan({...spec,skillDocuments:[{...skill,content:'changed'}]},'/refs'));
  const b=spec.profile.binding;
  assert.deepEqual(JSON.parse(await readFile(modelFile,'utf8')).memory,{mode:'workspace',
    scope:sha(['harniqo.memory.v1',b.organizationId,b.projectId,b.principalId,b.workspaceId,b.deploymentRevisionId].join('\n'))});
  const different=structuredClone(spec);
  different.profile.configurationProfile.memoryPolicy='disabled';
  assert.throws(()=>guestPlan(different,'/refs'),/identity_changed/);
  const drift=structuredClone(spec);
  drift.profile.configurationProfile.toolPolicy.clarify=true;
  assert.throws(()=>guestPlan(drift,'/refs'),/identity_changed/);
  const token=await readFile(join(boot,'native.token'),'utf8');
  const path=join(boot,'references','secrets',spec.profile.configurationProfile.secretRef);
  const attempt={...spec.profile.binding,leaseGeneration:1,runId:randomUUID(),attemptId:randomUUID(),
    configurationSha256:spec.profile.configurationProfile.configurationSha256};
  const credential=workspaceModelCredential(key,attempt);
  await installModelCredential(path,credential);
  await prepareGuest(dirs,engine);
  assert.ok(matchesModelCredential(key,attempt,await readFile(path,'utf8')));
  assert.ok(!matchesModelCredential(key,{...attempt,attemptId:randomUUID()},credential));
  assert.equal(await readFile(join(boot,'native.token'),'utf8'),token);
  for (const dir of ['home','workspace']) await writeFile(join(data,dir,'preserve'),'first');
  // A fresh /run appears at exactly the same path on the next boot.
  await rm(boot,{recursive:true});
  await mkdir(boot,{mode:0o700});
  await prepareGuest(dirs,engine);
  assert.notEqual(await readFile(join(boot,'native.token'),'utf8'),token);
  assert.equal(await readFile(path,'utf8'),'unassigned');
  for (const dir of ['home','workspace']) assert.equal(await readFile(join(data,dir,'preserve'),'utf8'),'first');
  await put('guest.json',JSON.stringify({...spec,resourceId:randomUUID()}));
  await assert.rejects(prepareGuest(dirs,engine),/identity_changed/);
});
