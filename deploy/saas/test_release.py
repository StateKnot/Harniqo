"""Real migrations, role-scoped replica clients and cutover transactions on disposable PG17."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'private'))
from bundle import run, IMAGES
from control import ROOT
from test_recovery_plan import exercise
from test_recovery_authority import ENROLL

SCRIPT = r"""
import {Pool} from 'pg';
import {randomUUID, createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {startReplica} from './workbench-worker/replica.ts';
const dir=process.argv[1];
const read=name=>readFileSync(join(dir,name),'utf8').trim();
const pool=name=>new Pool({connectionString:read(name+'.database-url')});
let ctrl=pool('control'), runner=pool('runner_api');
const config=JSON.parse(read('workbench.json')), platform=config.platform, org=config.access.organizationId;
const release=join(dir,'release.json'), path=join(dir,'site-plan.json');
const raw=JSON.stringify({format:'harniqo.linux-amd64.v1',identity:'external',revision:platform.build_id});
writeFileSync(release,raw);
const digest=createHash('sha256').update(raw).digest('hex');
const bootstrap=async(...args)=>JSON.parse((await promisify(execFile)(process.execPath,
  ['../../deploy/workbench/bootstrap.mjs',dir,...args],{timeout:15000})).stdout);
const plan=await bootstrap('schema-plan');
let {revision}=await bootstrap('intake','status');
const expected={organization:org,platform,source:plan.fingerprint,target:plan.fingerprint,prior:digest,control:digest,
  replicas:['api/a','dispatch/b','runner/a'],runners:JSON.parse(read('runners.json'))};
const step=async(action,spec=expected)=>{
  writeFileSync(path,JSON.stringify(spec),{mode:0o600});
  const data=await bootstrap('saas-rollout',path,action,revision);
  if(data.revision) revision=data.revision;
  return data;
};
const fail=async(fn,code)=>assert.rejects(fn,e=>JSON.parse(e.stderr).code===code);
const live=[];
const dispatchId=randomUUID();
const report=(db,kind,name,id,site=org)=>startReplica(db,kind,site,platform,
  {HARNIQO_FLEET_NODE:name,HARNIQO_FLEET_RELEASE_FILE:release},id);
try {
  const assets=join(dir,'offline-assets.json');
  const site=[org,platform.platform_id,platform.platform_epoch];
  const check=(scope=site)=>bootstrap('saas-restored-data',...scope,assets);
  const configFor=endpoint=>writeFileSync(assets,JSON.stringify({endpoint,region:'test',bucket:'offline-files',
    accessKeyId:'offline',secretAccessKey:randomUUID()}),{mode:0o600});
  configFor('http://objects.invalid');
  await fail(()=>check(),'INVALID_RESTORE_STORAGE');
  configFor('https://objects.invalid');
  for(const field of [0,1,2]) {
    await fail(()=>check(site.with(field,randomUUID())),'RESTORED_SITE_MISMATCH');
  }
  assert.deepEqual(await check(),{ok:true,verifiedFiles:{inputs:0,artifacts:0,bytes:'0'}});
  await fail(()=>step('drain',{...expected,organization:randomUUID()}),'FLEET_SITE_MISMATCH');
  await fail(()=>step('drain'),'FLEET_REPLICAS_PENDING');
  const prior=[await report(ctrl,'api','a'),await report(runner,'runner','a'),await report(ctrl,'dispatch','b',dispatchId)];
  await ctrl.query('SELECT harniqo.dispatch_heartbeat($1,$2,$3,$4,true)',
    [org,platform.platform_id,platform.platform_epoch,dispatchId]);
  await fail(()=>step('drain',{...expected,prior:'1'.repeat(64)}),'FLEET_REPLICAS_PENDING');
  assert.equal((await step('drain')).mode,'draining');
  await ctrl.query('SELECT harniqo.dispatch_heartbeat($1,$2,$3,$4,false)',
    [org,platform.platform_id,platform.platform_epoch,dispatchId]);
  await Promise.all(prior.map(stop=>stop()));
  await Promise.all([ctrl.end(),runner.end()]);
  ctrl=pool('control');
  runner=pool('runner_api');
  assert.equal((await step('seal')).mode,'sealed');
  assert.equal((await step('migrate')).schema,expected.target);
  const {hosts,bindings}=await step('tickets');
  assert.deepEqual(bindings,{});
  assert.equal(hosts.length,1);
  assert.equal(hosts[0].organizationId,org);
  const different=structuredClone(expected);
  different.runners[hosts[0].runnerId].pins={interactive_reserve:1,trial_reserve:0};
  await fail(()=>step('tickets',different),'FLEET_RUNNERS_CHANGED');
  const changed=structuredClone(expected);
  changed.runners[hosts[0].runnerId].project=randomUUID();
  await fail(()=>step('tickets',changed),'FLEET_RUNNERS_CHANGED');
  await assert.rejects(report(ctrl,'runner','a'),{code:'42501'});
  await assert.rejects(report(runner,'api','a'),{code:'42501'});
  await assert.rejects(report(ctrl,'api','a',randomUUID(),randomUUID()),{code:'42501'});
  live.push(await report(ctrl,'api','a'),await report(runner,'runner','a'),await report(ctrl,'dispatch','b',dispatchId));
  await fail(()=>step('resume'),'FLEET_REPLICAS_PENDING');
  await ctrl.query('SELECT harniqo.dispatch_heartbeat($1,$2,$3,$4,true)',
    [org,platform.platform_id,platform.platform_epoch,dispatchId]);
  await fail(()=>step('resume',{...expected,control:'0'.repeat(64)}),'FLEET_REPLICAS_PENDING');
  await fail(()=>step('resume',{...expected,runners:{}}),'FLEET_RUNNERS_CHANGED');
  await step('ready');
  const duplicate=await report(ctrl,'api','a');
  await fail(()=>step('resume'),'FLEET_REPLICAS_PENDING');
  assert.equal((await step('status')).gate.mode,'sealed');
  await duplicate();
  assert.equal((await step('resume')).mode,'accepting');
  await step('live');
  await fail(()=>step('tickets'),'FLEET_INTAKE_CHANGED');
  await live.pop()();
  await fail(()=>step('live'),'FLEET_REPLICAS_PENDING');
  console.log('SaaS identity, role, manifest, dispatch liveness, Runner roster, duplicate replica, atomic reopen and post-open loss OK');
} finally {
  await Promise.all(live.map(stop=>stop()));
  await Promise.all([ctrl.end(),runner.end()]);
}
"""


def suite(root,server):
    config=root/'config'
    wb=json.loads((config/'workbench.json').read_text())
    p=wb['platform']
    epoch=p['platform_epoch']
    cmd=['node',ROOT/'deploy/workbench/bootstrap.mjs',config,'organization',wb['access']['organizationId']]
    run(*cmd,'register','0','test-register','600','50')
    run(*cmd,'bind',p['platform_id'],epoch)
    run(*cmd,'activate','1','test-activate')
    fields=[p['platform_id'],epoch,p['build_id'],p['software_version'],p['selected_contract_version'],
            p['minimum_component_versions']['runner']]
    policy=hashlib.sha256(json.dumps(fields,separators=(',',':')).encode()).hexdigest()
    sql=ENROLL % ("'"+epoch+"'")+f"""
      UPDATE harniqo.runner_registrations SET fingerprint=repeat('1',64),certificate_pem='fixture',
        certificate_expires_at=clock_timestamp()+interval '1 hour',last_request=gen_random_uuid(),
        last_csr_hash=repeat('2',64),build_id='{p["build_id"]}',policy_hash='{policy}',
        heartbeat_until=clock_timestamp()+interval '30 seconds';
      INSERT INTO harniqo.vm_preparation_hosts
        SELECT runner_id,organization_id,project_id,execution_target_id,platform_epoch,1,'{{}}'
          FROM harniqo.runner_registrations;
      SELECT jsonb_object_agg(runner_id,jsonb_build_object('kind','workspace','slots',1,
        'project',project_id,'target',execution_target_id,'pins','{{}}'::jsonb)) FROM harniqo.vm_preparation_hosts;"""
    (config/'runners.json').write_text(run('docker','exec','-u','postgres',server,'psql','-XqAtw','-U','harniqo_admin',
        '-d','harniqo','-v','ON_ERROR_STOP=1','-c',sql))
    subprocess.run(['node','--input-type=module','-e',SCRIPT,config],cwd=ROOT/'apps/control-plane',check=True,timeout=80)


if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp).resolve()
        exercise(root,IMAGES['postgres'],capture=True,coordinated=lambda server:suite(root,server))
