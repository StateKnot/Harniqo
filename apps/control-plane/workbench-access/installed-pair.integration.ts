// Optional native installation qualification. Only the desktop can publish,
// launch or retrieve the mixed experiment. The test API observes those calls.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {sql,type Kysely} from 'kysely';
import {createControlPlane} from '../discovery.ts';
import {loadWorkbench} from '../workbench-runtime.ts';
import {publishPluginPair,verifyPluginTrials} from '../workbench-store/plugin-trials.integration.ts';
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
  const admissions:{path:string;status:number}[]=[];
  const archiveReads=new Map<string,number>();
  let usageReads=0;
  secure.addHook('onResponse',async(req,res)=>{
    const path=req.url.split('?')[0]!;
    if(req.method==='GET'&&path.includes('/experiments/')&&path.endsWith('/usage')) usageReads++;
    if(req.method==='POST') posts.push(path);
    if(req.method==='PUT' && path.endsWith('/admission')) admissions.push({path,status:res.statusCode});
    if(req.method==='GET' && res.statusCode===200 && path.includes('/evidence/')) {
      const id=path.split('/').at(-1)!;
      archiveReads.set(id,(archiveReads.get(id)??0)+1);
    }
  });
  const count=(suffix:string)=>posts.filter(path=>path.endsWith(suffix)).length;
  let roots:[Target,Target],plan:Plan;
  const phases:string[]=[];
  let recovery:Awaited<ReturnType<typeof drivePrograms>>|undefined;
  const startClient=async(phase:string,native:Target,plugin:Target,ref?:Plan,chooseFolder?:string)=>{
    console.info('mixed phase '+phase);
    const dial=[phase,'openclaw','plugin-langgraph',plugin.deployment];
    if(ref) dial.push(ref.id,ref.sha);
    const dir=await mkdtemp(join(temp,'desktop-'));
    return launchInstalled({app,browser,dir,timeout:110000,deploymentId:native.deployment,chooseFolder,
      drill:{HARNIQO_SMOKE_MIXED_DRILL:dial.join(':')}});
  };
  const launch=async(step:'save'|Step)=>{
    const phase=step==='shortage'?'start':step==='read'?'audit':step;
    const [native,plugin]=roots;
    // Interactive directory only. Both independent trial bindings must be
    // renewed by their own mTLS readiness probes.
    for(const root of roots) {
      const updated=await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until=now()+interval '1 minute'
        WHERE project_id=${root.projectId} AND runtime_instance_id=${root.b.runtimeInstanceId}`.execute(owner);
      assert.equal(updated.numAffectedRows,1n);
    }
    const destination=phase==='audit'?await mkdtemp(join(temp,'export-')):undefined;
    const {code,result}=await startClient(phase,native,plugin,phase==='save'?undefined:plan,destination);
    phases.push(destination?'audit':step);
    if(step==='shortage') {
      assert.equal(code,1);
      assert.deepEqual(result,{schemaVersion:1,status:'failed',error:'HARNESS_MIXED_GRADING_UNAVAILABLE'});
      assert.equal(count('/execution'),0);
      return;
    }
    if(code!==0&&destination) {
      // The picker, API and renderer finish independently. Keep diagnostics
      // limited to counters from this disposable project.
      const files=(await readdir(destination)).length;
      const reads=[...archiveReads.values()].reduce((sum,n)=>sum+n,0);
      console.info('HARNESS_MIXED_DIRECTORIES_'+files+'_READS_'+reads+'_USAGE_'+usageReads);
    }
    if(code!==0) {
      // The CI filter drops unprefixed login and startup failures. Report
      // only a known smoke code and write counts, never the child output.
      const failure=typeof result.error==='string' &&
        /^(?:HARNESS_[A-Z_0-9]+|LOGIN_(?:DISCOVERY_SMOKE_FAILED|SMOKE_FAILED|CONFIRMATION_BYPASSED)|LOCAL_SIGN_OUT_SMOKE_FAILED|RENDERER_GONE|STARTUP_FAILED|NATIVE_SMOKE_FAILED)$/.test(result.error)
        ? result.error : 'UNKNOWN';
      assert.fail('HARNESS_MIXED_'+step.toUpperCase()+'_FAILED_'+failure+
        '_DATASETS_'+count('/datasets')+'_PLANS_'+count('/experiments')+'_STARTS_'+count('/execution'));
    }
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
    assert.ok(destination);
    const folders=await readdir(destination);
    assert.equal(folders.length,1);
    assert.match(folders[0]!,/^harniqo-[0-9a-f-]{36}$/u);
    const folder=join(destination,folders[0]!);
    assert.equal((await readdir(folder)).length,3);
    console.info('mixed phase offline');
    const offline=await launchInstalled({app,dir:await mkdtemp(join(temp,'offline-')),timeout:35000,
      drill:{HARNIQO_SMOKE_LOCAL_PICKER:'folder'},chooseFolder:folder});
    assert.equal(offline.code,0,'offline '+(/^[A-Z_0-9]+$/.test(offline.result.error)?offline.result.error:''));
    assert.partialDeepStrictEqual(offline.result,{status:'passed',sourceCommit:revision,sourceDirty:false,
      runtime:{isPackaged:true},rendered:true,probe:{userActionRequired:true}});
    const local=offline.result.probe.localPicker;
    assert.equal(local.sha,plan.sha);
    assert.equal(local.rows.length,2);
    phases.push('offline');
    const {rows}=await sql<{id:string;trial_id:string;agent_attempt_id:string;run_id:string;output_text:string;harness:string}>
      `SELECT v.id,v.trial_id,v.agent_attempt_id,v.run_id,r.output_text,t.harness
      FROM harniqo.verification_attempts v JOIN harniqo.runs r ON r.id=v.run_id
      JOIN harniqo.run_targets t ON r.session_id=t.session_id
      WHERE v.experiment_id=${plan.id} ORDER BY v.ordinal`.execute(owner);
    assert.equal(rows.length,2);
    assert.equal(mixed.rows.length,2);
    // The LangGraph connector was restarted between submission and reply.
    // Its original SDK counts must reach the installed client's ledger once.
    const audit=await json(join(folder,'harniqo-audit-'+plan.id+'.json'));
    assert.equal(audit.manifest_sha256,plan.sha);
    assert.equal(audit.report.ledger.length,1);
    const ledger=audit.report.ledger[0];
    assert.equal(ledger.items.length,2);
    for(const [index,row] of rows.entries()) {
      assert.equal(row.harness,index===0?'openclaw':'plugin-langgraph');
      assert.equal(row.output_text,index===0?'24':'25');
      const entry=ledger.items[index];
      assert.equal(entry.run_id,row.run_id);
      assert.equal(entry.attempts.length,1);
      assert.equal(entry.attempts[0].attempt_id,row.agent_attempt_id);
      if(row.harness==='plugin-langgraph') {
        assert.partialDeepStrictEqual(entry.attempts[0],{input_tokens:8,output_tokens:5,total_tokens:13});
      }
      // Comparison, trial detail, archive viewer and export each read the
      // same grade. The fresh offline process cannot access the platform.
      assert.equal(archiveReads.get(row.id),4);
      assert.deepEqual(local.rows[index],{grade:row.id,archive:mixed.rows[index].archive,
        output:hash(row.output_text),passed:index===1});
      assert.partialDeepStrictEqual(mixed.rows[index],{harness:row.harness,trial:row.trial_id,run:row.run_id,
        attempt:row.agent_attempt_id,grade:row.id,output:hash(row.output_text),passed:index===1});
    }
  };
  try {
    await sql`INSERT INTO harniqo.external_identities (issuer,subject,organization_id,principal_id)
      VALUES (${issuer},${subject},${organizationId},${principalId})`.execute(owner);
    await discovery.listen({host:'127.0.0.1',port:10056});
    await secure.listen({host:'127.0.0.1',port:10057});
    if(process.env.HARNIQO_TEST_HANDOFF_PROGRAMS==='true') {
      const {native,external,project}=await publishPluginPair(owner,env,'plugin-langgraph',true);
      await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=true
        WHERE (organization_id,project_id,principal_id)=(${organizationId},${project},${principalId})`.execute(owner);
      const pending=await sql<{release_id:string}>`SELECT x.release_id FROM harniqo.external_deployments x
        JOIN harniqo.deployment_admissions a USING (organization_id,project_id,deployment_id)
        WHERE (x.organization_id,x.project_id,x.deployment_id)=(${organizationId},${project},${external.deployment})
          AND a.connection_pending AND a.mode='draining'`.execute(owner);
      assert.equal(pending.rows.length,1);
      const id=pending.rows[0]!.release_id;
      const pin={id,sha:hash(JSON.stringify(['connect',native.deployment,external.deployment,id]))};
      const prompt='Return the sum of 17 and 8 as digits.';
      const summary='24\n\nRecheck 17 + 8. Reply with digits only.';
      const followUp='【引用的回复】\n25\n\n【本次指令】\nDouble the quoted number. Reply with digits only.';
      let source:Plan|undefined,target:string|undefined,answer:string|undefined;
      recovery=await drivePrograms(env,manifest,native,external,prompt,async()=>{
        const connection=await startClient('connect',native,external,pin);
        assert.equal(connection.code,0,/^\w+$/.test(connection.result.error)?connection.result.error:'HARNESS_HANDOFF_CLIENT');
        assert.partialDeepStrictEqual(connection.result,{status:'passed',sourceCommit:revision,sourceDirty:false,
          runtime:{isPackaged:true},rendered:true,probe:{browserLogin:true,signedOutLocally:true,workbench:{
            deploymentId:native.deployment,directSubmissions:0,mixed:{phase:'connect',...pin}}}});
        assert.deepEqual(admissions,[{status:200,
          path:`/v1/organizations/${organizationId}/projects/${project}/deployments/${external.deployment}/admission`}]);
        const confirmation=await sql`SELECT c.connected_release_id,c.principal_id,a.mode,a.connection_pending
          FROM harniqo.deployment_admission_commands c
          JOIN harniqo.deployment_admissions a USING (organization_id,project_id,deployment_id)
          WHERE (c.organization_id,c.project_id,c.deployment_id)=(${organizationId},${project},${external.deployment})`.execute(owner);
        assert.deepEqual(confirmation.rows,[{connected_release_id:id,principal_id:principalId,mode:'accepting',connection_pending:false}]);
        assert.equal(count('/runs')+count('/branches'),0);
        phases.push('connect');
        for(const phase of ['offer','accept','trace','followup','reopen']) {
          const ref=phase==='followup'?target:phase==='reopen'?answer:undefined;
          const pin=ref?{id:ref,sha:hash(JSON.stringify([phase,native.deployment,external.deployment,ref,followUp]))}:source;
          const {code,result}=await startClient(phase,native,external,pin);
          assert.equal(code,0,/^\w+$/.test(result.error)?result.error:'HARNESS_HANDOFF_CLIENT');
          assert.partialDeepStrictEqual(result,{status:'passed',sourceCommit:revision,sourceDirty:false,
            runtime:{isPackaged:true},rendered:true,probe:{browserLogin:true,signedOutLocally:true,workbench:{
              deploymentId:phase==='offer'?native.deployment:external.deployment,
              directSubmissions:phase==='trace'||phase==='reopen'?0:1,mixed:{phase}}}});
          const receipt=result.probe.workbench.mixed;
          if(phase==='offer') {
            source={id:receipt.id,sha:hash(JSON.stringify([native.deployment,external.deployment,receipt.id,summary]))};
            assert.equal(receipt.sha,source.sha);
          } else {
            assert.equal(receipt.id,pin!.id);
            if(phase==='accept') target=receipt.run;
            else if(phase==='followup') {
              answer=receipt.run;
              assert.notEqual(answer,target);
            } else assert.equal(receipt.run,phase==='trace'?target:answer);
          }
          assert.equal(count('/branches'),1);
          assert.equal(count('/runs'),phase==='offer'?1:ref?3:2);
          phases.push(phase);
        }
      },summary,followUp);
      assert.notEqual(native.b.workspaceId,external.b.workspaceId);
      const {rows}=await sql`SELECT r.id,r.session_id,r.prompt,r.output_text,r.state FROM harniqo.runs r
        WHERE r.project_id=${project} ORDER BY r.accepted_at`.execute(owner);
      assert.deepEqual(rows,[
        {id:source!.id,session_id:native.sid,prompt,output_text:'24',state:'succeeded'},
        {id:target,session_id:external.sid,prompt:summary,output_text:'25',state:'succeeded'},
        {id:answer,session_id:external.sid,prompt:followUp,output_text:'50',state:'succeeded'}]);
      const history=await sql`SELECT session_id,source_run_id,summary,include_prompt,transfer_snapshot_id
        FROM harniqo.session_branches WHERE project_id=${project}`.execute(owner);
      assert.deepEqual(history.rows,[{session_id:external.sid,source_run_id:source!.id,summary,include_prompt:false,transfer_snapshot_id:null}]);
      assert.equal(count('/execution'),0);
      await writeFile(process.env.HARNIQO_TEST_MIXED_RESULT!,JSON.stringify({revision,...evidence,phases,
        confirmedConnections:admissions.length,commands:count('/runs'),reservations:count('/branches'),recovery,programs:['openclaw','plugin-langgraph'],
        model:'scripted-local',matched:[1,2],replies:['24','25','50'],reopened:true})+'\n',{mode:0o600,flag:'wx'});
      return;
    }
    await verifyPluginTrials(owner,env,runnerUrl,{
      plugin:'plugin-langgraph',manifestSha:hash(JSON.stringify(manifest)),
      save:async(a,b)=>{roots=[a,b];await launch('save');return plan;},
      launch,execute:async(a,b,prompt,run)=>{recovery=await drivePrograms(env,manifest,a,b,prompt,run);},
    });
    assert.deepEqual(phases,['save','shortage','start','audit','offline']);
    assert.equal(count('/datasets'),1);
    assert.equal(count('/experiments'),1);
    assert.equal(count('/runs'),0);
    assert.equal(archiveReads.size,2);
    await writeFile(process.env.HARNIQO_TEST_MIXED_RESULT!,JSON.stringify({
      revision,...evidence,phases,commands:count('/execution'),archives:archiveReads.size,archiveReadsPerGrade:4,recovery,
      offline:{files:3,matched:2,freshProfile:true},
      programs:['openclaw','plugin-langgraph'],model:'scripted-local',matched:[1,1],passed:[false,true],compared:true,
    })+'\n',{mode:0o600,flag:'wx'});
  } finally {
    await discovery.close();
    await secure.close();
    await api.close?.();
  }
}
