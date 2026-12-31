import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { exportDedicated } from './rollout-export.mjs';
import { copyRolloutData } from './rollout-data.mjs';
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
  await t.test('offline export requires exact ownership and stopped writers and round-trips native data',async()=>{
    const workspace_id=ids.workspaceId;
    const plan={subject:{job_id:uid(),organization_id:ids.organizationId,project_id:ids.projectId,
      deployment_id:ids.deploymentId,platform_epoch:ids.platformEpoch,source_id:ids.deploymentRevisionId,
      source_sha256:c.configuration_sha256,releases:{source:{profile:'dedicated',harness_release_id:o.harness_release_id,
        adapter_release_id:o.adapter_release_id,image_digest:o.image_digest}}},
      sessions:[{workspace_id,runtime_instance_id:ids.runtimeInstanceId,principal_id:ids.principalId,session_id:ids.sessionId,
        input_snapshot_id:ids.inputSnapshotId,preparation_id:c.preparation_id}]};
    const root=join(config.workspaceDirectory,'..'),home=join(root,'home');
    const offline={...effects,docker:async (...args)=>args[3]==='{{json .Mounts}}'?JSON.stringify([
      {Type:'bind',Source:home,Destination:'/data/hermes',RW:true},
      {Type:'bind',Source:config.workspaceDirectory,Destination:'/data/workspace',RW:true}]):effects.docker(...args)};
    const output=join(tmp,'export'),backup=join(tmp,'backup'),staged=join(tmp,'stage');
    const capture=(spec=plan)=>exportDedicated(p,spec,output,offline);
    await assert.rejects(capture({...plan,sessions:[{...plan.sessions[0],principal_id:uid()}]}),/SCOPE_MISMATCH/);
    await assert.rejects(capture({...plan,sessions:[{...plan.sessions[0],session_id:uid()}]}),/SCOPE_MISMATCH/);
    running=true;
    await assert.rejects(capture(),/INSTANCE_BUSY/);
    running=false;
    const assignment={...config.binding,inputSnapshotId:ids.inputSnapshotId,runId:uid(),commandId:uid(),
      attemptId:uid(),leaseGeneration:1,nativeSessionId:'persisted-session'};
    const journal=new DatabaseSync(join(config.stateDirectory,'connector.sqlite'));
    journal.prepare("INSERT INTO assignments(attempt_id,assignment,phase) VALUES(?,?,'admitted')").run(assignment.attemptId,JSON.stringify(assignment));
    journal.close();
    await assert.rejects(capture());
    const done=new DatabaseSync(join(config.stateDirectory,'connector.sqlite'));
    done.exec("UPDATE assignments SET phase='terminal'");
    done.close();
    const grant=join(config.stateDirectory,'persistent-runtime.sqlite');
    const expire=Date.now()-200;
    const writer=new DatabaseSync(grant);
    writer.exec('BEGIN EXCLUSIVE');
    await assert.rejects(capture(),/locked/);
    writer.exec('ROLLBACK');
    writer.prepare("INSERT INTO grants VALUES(?,?,?,'running')").run(assignment.attemptId,JSON.stringify(assignment),expire);
    writer.close();
    await assert.rejects(capture());
    const stopped=new DatabaseSync(grant);
    stopped.exec("UPDATE grants SET phase='terminal'");
    stopped.close();
    await assert.rejects(capture());
    const receipt=join(config.stateDirectory,'grant-'+assignment.attemptId);
    await mkdir(receipt,{mode:0o700});
    await writeFile(join(receipt,'deadline-'+id+'.json.receipt.json'),JSON.stringify({containerId:id,imageId:o.image_digest,
      expiresAt:expire,state:'stopped',pid:0,running:false}),{mode:0o600});
    await writeFile(join(home,'config.yaml'),'source model configuration',{mode:0o600});
    await writeFile(join(home,'harniqo-note.json'),JSON.stringify({scope:mounted.memory.scope,text:'retained note',
      revision:'1'.repeat(32)}),{mode:0o600});
    const db=new DatabaseSync(join(home,'state.db'));
    db.exec("CREATE TABLE sessions(id TEXT); INSERT INTO sessions VALUES('persisted-session')");
    db.close();
    let inspections=0;
    const race={...offline,docker:async(...args)=>{
      if (args[1]==='ls' && ++inspections===2) running=true;
      return offline.docker(...args);
    }};
    await assert.rejects(exportDedicated(p,plan,join(tmp,'incomplete'),race),/INSTANCE_BUSY/);
    running=false;
    await assert.rejects(readFile(join(tmp,'incomplete','export.json')),{code:'ENOENT'});
    const {export_sha256}=await capture();
    assert.equal(hash(await readFile(join(output,'export.json'))),export_sha256);
    await copyRolloutData(['backup',output,backup,export_sha256],async()=>plan);
    await copyRolloutData(['restore-copy',backup,staged,export_sha256],async()=>plan);
    const trees=join(tmp,'trees'),restored=join(trees,workspace_id);
    const expand=()=>copyRolloutData(['expand',staged,trees,export_sha256],async()=>plan);
    await expand();
    assert.equal(hash(await readFile(join(trees,'expanded.json'))),export_sha256);
    await assert.rejects(expand());
    assert.deepEqual((await readdir(restored)).sort(),['home','workspace']);
    assert.deepEqual((await readdir(join(restored,'home'))).sort(),['config.yaml','harniqo-note.json','state.db']);
    assert.equal(await readFile(join(restored,'workspace','retained'),'utf8'),'test');
    const restoredDb=new DatabaseSync(join(restored,'home','state.db'),{readOnly:true});
    assert.equal(restoredDb.prepare('SELECT id FROM sessions').get().id,assignment.nativeSessionId);
    restoredDb.close();
    const archive=JSON.parse(await readFile(join(backup,'backup.json'))).files[0];
    const restore=async (procedure)=>{
      const binding={...ids,sessionId:uid(),workspaceId:uid(),deploymentRevisionId:uid(),runtimeInstanceId:uid()};
      const preparation_id=uid();
      const installation={procedure,preparation_id,job_id:uid(),source_revision_id:ids.deploymentRevisionId,
        principal_id:ids.principalId,workspace_id:binding.workspaceId,archive,report_sha256:hash('proof'),
        backup_sha256:export_sha256,target_sha256:c.configuration_sha256,
        moves:procedure==='migration'?[{from:'state.db',to:'sessions.db'}]:[]};
      const claim=JSON.parse(encodePreparationJob({...c,preparation_id,binding,installation}));
      const destination=join(tmp,procedure);
      await mkdir(destination,{mode:0o700});
      const profile={...p,stateRoot:join(tmp,procedure+'-state'),slots:[{...p.slots[0],storageRoot:destination}]};
      const sourceDir=join(profile.stateRoot,'transfers',export_sha256);
      await mkdir(sourceDir,{recursive:true,mode:0o700});
      let destUnit='',container='',labels;
      const host={...effects,mountpoints:async()=>[destination],systemctl:async(sub,...args)=>{
        if (sub==='enable') destUnit=args.at(-1);
        if (sub==='show') return destUnit;
        return 'active';
      },docker:async(_,sub,...args)=>{
        if (sub==='ls') return container;
        if (sub==='create') {
          labels=Object.fromEntries(args.flatMap((arg,i)=>arg==='--label' ? [args[i+1].split('=')] : []));
          container='a'.repeat(64);
          throw Error('lost create receipt');
        }
        assert.equal(sub,'inspect');
        return [JSON.stringify(labels),o.image_digest,'false','0','/harniqo-'+binding.runtimeInstanceId,p.networkId,'{}'].join('\n');
      }};
      const run=()=>reconcileManagedHost('prepare',profile,claim,host);
      if (procedure==='migration') {
        await assert.rejects(run(),{code:'ENOENT'});
        assert.equal(container,'');
      }
      await copyFile(join(backup,workspace_id+'.bin'),join(sourceDir,workspace_id+'.bin'));
      const directory=join(tmp,'vm-'+procedure);
      await mkdir(directory,{mode:0o700});
      const guest={resourceId:preparation_id,profile:{binding,configurationProfile:{
        configurationSha256:c.configuration_sha256,diskMiB:8192,memoryPolicy:'workspace'}}};
      const stage=spec=>execFileSync(process.execPath,[join(import.meta.dirname,'vm-restore.mjs')],{
        input:JSON.stringify({stateRoot:profile.stateRoot,directory,guest,installation:spec})});
      assert.throws(()=>stage({...installation,principal_id:uid()}));
      stage(installation);
      const tree=join(directory,'restored');
      assert.deepEqual(JSON.parse(await readFile(join(tree,'installation.json'))),installation);
      assert.equal(await readFile(join(tree,'workspace','retained'),'utf8'),'test');
      const file=procedure==='migration'?'sessions.db':'state.db';
      const vmDb=new DatabaseSync(join(tree,'home',file),{readOnly:true});
      assert.equal(vmDb.prepare('SELECT id FROM sessions').get().id,assignment.nativeSessionId);
      vmDb.close();
      assert.throws(()=>stage(installation),'no overwrite of staged data');
      await assert.rejects(run(),/lost create receipt/);
      const receipt=await run();
      assert.deepEqual(receipt.installation,installation);
      assert.equal(receipt.target.binding.workspaceId,binding.workspaceId);
      const nextConfig=JSON.parse(await readFile(join(destUnit,'..','connector.json'),'utf8'));
      const nextHome=join(nextConfig.workspaceDirectory,'..','home');
      await assert.rejects(readFile(join(nextHome,'config.yaml')),{code:'ENOENT'});
      const note=JSON.parse(await readFile(join(nextHome,'harniqo-note.json')));
      assert.equal(note.text,'retained note');
      assert.notEqual(note.scope,mounted.memory.scope);
      assert.equal(note.scope,hash(['harniqo.memory.v1',ids.organizationId,ids.projectId,
        ids.principalId,binding.workspaceId,binding.deploymentRevisionId].join('\n')));
      const nextDb=new DatabaseSync(join(nextHome,procedure==='migration'?'sessions.db':'state.db'),{readOnly:true});
      assert.equal(nextDb.prepare('SELECT id FROM sessions').get().id,assignment.nativeSessionId);
      nextDb.close();
      await writeFile(join(nextConfig.workspaceDirectory,'retained'),'do not roll me back');
      await run();
      assert.equal(await readFile(join(nextConfig.workspaceDirectory,'retained'),'utf8'),'do not roll me back');
      await assert.rejects(reconcileManagedHost('prepare',profile,{...claim,installation:undefined},host),{code:'resource_conflict'});
      assert.equal(await readFile(join(config.workspaceDirectory,'retained'),'utf8'),'test');
    };
    await restore('migration');
    await restore('restore');
  });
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
