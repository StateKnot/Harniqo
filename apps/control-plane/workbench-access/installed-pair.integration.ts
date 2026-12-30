// Optional native installation qualification. Only the desktop can publish,
// launch or retrieve the mixed experiment. The test API observes those calls.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {sql,type Kysely} from 'kysely';
import {createControlPlane} from '../discovery.ts';
import {loadWorkbench} from '../workbench-runtime.ts';
import {verifyPluginTrials} from '../workbench-store/plugin-trials.integration.ts';
import type {DedicatedEnvironment,targetFixture} from '../workbench-worker/dedicated-fixture.integration.ts';
import {drivePrograms} from '../workbench-worker/installed-programs.integration.ts';

type Target=ReturnType<typeof targetFixture>;
type Plan={id:string;sha:string};
type Step='shortage'|'start'|'read';
export type InstalledPair={
  plugin:'plugin-langgraph';
  manifestSha:string;
  save(native:Target,external:Target):Promise<Plan>;
  execute(native:Target,plugin:Target,prompt:string,run:()=>Promise<void>):Promise<void>;
  launch(step:Step):Promise<void>;
};
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const json=async(path:string)=>JSON.parse(await readFile(path,'utf8'));

export async function verifyInstalledPair(owner:Kysely<unknown>,env:DedicatedEnvironment,runnerUrl:URL,
  configPath:string,urlPath:string,assetsFile:string) {
  const {temp,organizationId,principalId}=env;
  const {installedBuild}=await import(new URL('../../desktop/scripts/installed-smoke.mjs',import.meta.url).href);
  const {launchInstalled}=await import(new URL('./qualify-receipt.mjs',import.meta.url).href);
  const {sdkDeployment}=await import(new URL('../../../deploy/workbench/sdk-provider.mjs',import.meta.url).href);
  const {manifest}=sdkDeployment('langgraph');
  const {app,expected,evidence}=await installedBuild(process.env.HARNIQO_TEST_MIXED_RELEASE,
    process.env.HARNIQO_TEST_MIXED_INSTALLER,process.env.HARNIQO_TEST_MIXED_APP);
  const revision=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  assert.equal(expected.sourceCommit,revision);
  const browser=await realpath('deploy/identity/test-browser.mjs');
  const issuer=process.env.HARNIQO_TEST_ISSUER,subject=process.env.HARNIQO_TEST_EXTERNAL_SUBJECT;
  assert.equal(issuer,'https://127.0.0.1:10055/realms/company');
  assert.ok(subject);
  const meta=await json(process.env.HARNIQO_TEST_DISCOVERY_FILE!);
  const config=await json(configPath);
  Object.assign(config.access,{issuer,jwksUri:issuer+'/protocol/openid-connect/certs',
    desktopClientId:'company-native',audience:'company-api'});
  const site=join(temp,'installed-site.json');
  await writeFile(site,JSON.stringify(config),{mode:0o600,flag:'wx'});
  const api=await loadWorkbench(meta,site,urlPath,assetsFile,temp);
  const discovery=createControlPlane(meta,null);
  const secure=createControlPlane(meta,{key:await readFile(process.env.HARNIQO_TEST_KEY_FILE!),
    cert:await readFile(process.env.HARNIQO_TEST_CERT!)},api);
  const posts:string[]=[];
  let archives=0;
  secure.addHook('onResponse',async(req,res)=>{
    const path=req.url.split('?')[0]!;
    if(req.method==='POST') posts.push(path);
    if(req.method==='GET' && res.statusCode===200 && path.includes('/evidence/')) archives++;
  });
  const count=(suffix:string)=>posts.filter(path=>path.endsWith(suffix)).length;
  let roots:[Target,Target],plan:Plan;
  const phases:string[]=[];
  let recovery:Awaited<ReturnType<typeof drivePrograms>>|undefined;
  const launch=async(step:'save'|Step)=>{
    console.info('mixed phase '+step);
    const phase=step==='shortage'?'start':step;
    const [native,plugin]=roots;
    // Interactive directory only. Both independent trial bindings must be
    // renewed by their own mTLS readiness probes.
    for(const root of roots) {
      const updated=await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until=now()+interval '1 minute'
        WHERE project_id=${root.projectId} AND runtime_instance_id=${root.b.runtimeInstanceId}`.execute(owner);
      assert.equal(updated.numAffectedRows,1n);
    }
    const dial=[phase,'openclaw','plugin-langgraph',plugin.deployment];
    if(phase!=='save') dial.push(plan.id,plan.sha);
    const dir=await mkdtemp(join(temp,'desktop-'));
    const {code,result}=await launchInstalled({app,browser,dir,timeout:110000,deploymentId:native.deployment,
      drill:{HARNIQO_SMOKE_MIXED_DRILL:dial.join(':')}});
    phases.push(step);
    if(step==='shortage') {
      assert.equal(code,1);
      assert.deepEqual(result,{schemaVersion:1,status:'failed',error:'HARNESS_MIXED_GRADING_UNAVAILABLE'});
      assert.equal(count('/execution'),0);
      return;
    }
    assert.equal(code,0,'packaged '+phase+' failed '+(/^[A-Z_0-9]+$/.test(result.error)?result.error:''));
    assert.partialDeepStrictEqual(result,{status:'passed',sourceCommit:revision,sourceDirty:false,
      runtime:{isPackaged:true},rendered:true,probe:{browserLogin:true,signedOutLocally:true,workbench:{
        deploymentId:native.deployment,directSubmissions:0,mixed:{phase}}}});
    const mixed=result.probe.workbench.mixed;
    if(phase==='save') {
      plan={id:mixed.id,sha:mixed.sha};
      assert.equal(count('/execution'),0);
      return;
    }
    assert.deepEqual({id:mixed.id,sha:mixed.sha},plan);
    assert.equal(count('/execution'),1);
    if(phase==='start') {
      assert.deepEqual(mixed.availability,[1,1]);
      assert.equal(mixed.graders,2);
      return;
    }
    assert.equal(mixed.compared,true);
    const {rows}=await sql<{id:string;trial_id:string;agent_attempt_id:string;run_id:string;output_text:string;harness:string}>
      `SELECT v.id,v.trial_id,v.agent_attempt_id,v.run_id,r.output_text,t.harness
      FROM harniqo.verification_attempts v JOIN harniqo.runs r ON r.id=v.run_id
      JOIN harniqo.run_targets t ON r.session_id=t.session_id
      WHERE v.experiment_id=${plan.id} ORDER BY v.ordinal`.execute(owner);
    assert.equal(rows.length,2);
    assert.equal(mixed.rows.length,2);
    for(const [index,row] of rows.entries()) {
      assert.equal(row.harness,index===0?'openclaw':'plugin-langgraph');
      assert.equal(row.output_text,index===0?'24':'25');
      assert.partialDeepStrictEqual(mixed.rows[index],{harness:row.harness,trial:row.trial_id,run:row.run_id,
        attempt:row.agent_attempt_id,grade:row.id,output:hash(row.output_text),passed:index===1});
    }
  };
  try {
    await sql`INSERT INTO harniqo.external_identities (issuer,subject,organization_id,principal_id)
      VALUES (${issuer},${subject},${organizationId},${principalId})`.execute(owner);
    await discovery.listen({host:'127.0.0.1',port:10056});
    await secure.listen({host:'127.0.0.1',port:10057});
    await verifyPluginTrials(owner,env,runnerUrl,{
      plugin:'plugin-langgraph',manifestSha:hash(JSON.stringify(manifest)),
      save:async(a,b)=>{roots=[a,b];await launch('save');return plan;},
      launch,execute:async(a,b,prompt,run)=>{recovery=await drivePrograms(env,manifest,a,b,prompt,run);},
    });
    assert.deepEqual(phases,['save','shortage','start','read']);
    assert.equal(count('/datasets'),1);
    assert.equal(count('/experiments'),1);
    assert.equal(count('/runs'),0);
    assert.equal(archives,2);
    await writeFile(process.env.HARNIQO_TEST_MIXED_RESULT!,JSON.stringify({
      revision,...evidence,phases,commands:count('/execution'),archives,recovery,
      programs:['openclaw','plugin-langgraph'],model:'scripted-local',matched:[1,1],passed:[false,true],compared:true,
    })+'\n',{mode:0o600,flag:'wx'});
  } finally {
    await discovery.close();
    await secure.close();
    await api.close?.();
  }
}
