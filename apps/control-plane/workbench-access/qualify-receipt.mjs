// Disposable external site with no worker or model.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkbenchAccessError } from './index.ts';

export function disconnectReceipt(server, observed, platform, admin, profile) {
  if (process.env.HARNIQO_TEST_RECEIPT_MODE==='--installed-matrix') {
    observed.previews=[];
    server.addHook('onSend',async (request,reply,payload)=>{
      const path=request.url.split('?')[0];
      if (request.method==='POST' && path.endsWith('/runs')) observed.posts++;
      if (path.endsWith('/run-submissions:lookup')) observed.lookups++;
      if (path.endsWith('/experiments/preview') && reply.statusCode===200) {
        const {draft,eligible,trials,sha256}=JSON.parse(String(payload));
        observed.previews.push({purpose:draft.purpose,eligible,total:trials.length,
          ...(draft.purpose==='baseline'?{incompatible:trials.filter(t=>t.issues.includes('release')).length}:{sha256})});
      }
      return payload;
    });
    return;
  }
  if (process.env.HARNIQO_TEST_RECEIPT_MODE==='--installed-dataset') {
    // This hook belongs to the disposable qualification site only. Change the
    // grant atomically and let the actual route enforce it on the pending read.
    const {organizationId,projectId,principalId}=profile;
    const other=randomUUID();
    const experiments=id=>`/v1/organizations/${organizationId}/projects/${id}/experiments`;
    observed.reads=[];
    server.addHook('preHandler',async request=>{
      if(request.method!=='GET' || request.url.split('?')[0]!==experiments(projectId)) return;
      assert.ok(observed.dataset && observed.publications===2 && !observed.reads.length);
      const result=await admin.query(`WITH previous AS (
        UPDATE harniqo.project_memberships SET can_read=false,can_submit=false,can_manage_deployments=false,can_approve=false
        WHERE organization_id=$1 AND project_id=$2 AND principal_id=$3 AND can_read AND can_submit
        RETURNING organization_id,principal_id
      ), remaining AS (
        INSERT INTO harniqo.workbench_project_budgets (organization_id,project_id,budget_policy_id,run_limit,concurrent_limit)
        SELECT organization_id,$4,gen_random_uuid(),1,1 FROM previous RETURNING organization_id,project_id
      )
      INSERT INTO harniqo.project_memberships (organization_id,project_id,principal_id,can_read,can_submit,can_manage_deployments,can_approve)
      SELECT r.organization_id,r.project_id,p.principal_id,true,false,false,false
      FROM remaining r JOIN previous p USING (organization_id)`,[organizationId,projectId,principalId,other]);
      assert.equal(result.rowCount,1);
    });
    server.addHook('onSend',async (request,reply,payload)=>{
      const path=request.url.split('?')[0];
      if(request.method==='POST' && path.endsWith('/runs')) observed.posts++;
      if(request.method==='POST' && path.endsWith('/datasets')) observed.publications=(observed.publications??0)+1;
      if(request.method==='GET' && path.includes('/datasets/') && reply.statusCode===200)
        observed.dataset=path.split('/').at(-1);
      if(request.method==='GET' && path.endsWith('/experiments')) {
        const scope=path===experiments(projectId)?'previous':path===experiments(other)?'remaining':'unexpected';
        observed.reads.push([scope,reply.statusCode]);
      }
      return payload;
    });
    return;
  }
  if (process.env.HARNIQO_TEST_RECEIPT_MODE==='--installed-version') {
    // Let the actual desktop negotiate and load the authorized session.
    // Change only this disposable site's minimum. The production handshake
    // and metadata routes must produce the rejection and the explanation.
    server.addHook('onSend',async (request,reply,payload)=>{
      const path=request.url.split('?')[0];
      if (request.method==='GET' && path.endsWith('/runs') && reply.statusCode===200) {
        platform.minimum_component_versions.desktop='0.1.10';
        observed.raised=true;
      }
      if (path==='/v1/handshakes' && reply.statusCode===409 && observed.raised) {
        observed.rejected=JSON.parse(String(payload)).code==='VERSION_INCOMPATIBLE';
      }
      if (path==='/v1/meta' && reply.statusCode===200 && observed.rejected) observed.explained=true;
      if (request.method==='POST' && path.endsWith('/runs')) observed.posts++;
      if (path.endsWith('/run-submissions:lookup')) observed.lookups++;
      return payload;
    });
    return;
  }
  // Fail only the first authenticated lookup in the live window. Use the
  // normal workbench error handler so this also checks the response header.
  if (process.env.HARNIQO_TEST_RECEIPT_MODE==='--installed-lookup') {
    server.addHook('preHandler',async request=>{
      if (request.url.endsWith('/run-submissions:lookup') && observed.lookups===0) {
        throw new WorkbenchAccessError('QUOTA_EXCEEDED');
      }
    });
  }
  server.addHook('onSend',async (request,reply,payload)=>{
    if (request.method==='POST' && request.url.endsWith('/runs')) {
      observed.posts++;
      if (observed.posts===1 && reply.statusCode===202) {
        observed.key=request.headers['idempotency-key'];
        observed.run=JSON.parse(String(payload)).run_id;
        reply.hijack();
        reply.raw.destroy();
      }
    } else if (request.url.endsWith('/run-submissions:lookup')) {
      observed.lookups++;
      if (observed.lookups===1 && reply.statusCode===429) {
        observed.limited=reply.getHeader('x-harniqo-limit-scope')==='organization-requests'
          && request.headers['idempotency-key']===observed.key;
      }
      observed.matched=reply.statusCode===200 && request.headers['idempotency-key']===observed.key
        && JSON.parse(String(payload)).run_id===observed.run;
    }
    return payload;
  });
}

export async function launchInstalled({app,browser,dir,deploymentId,timeout,drill,chooseFolder}) {
  // The child only needs the disposable browser fixture. Never forward the
  // database password, site administration path or unrelated smoke options.
  const allowed=['PATH','HOME','TMPDIR','LANG','NODE_EXTRA_CA_CERTS','HARNIQO_TEST_ISSUER',
    'HARNIQO_TEST_USERNAME','HARNIQO_TEST_PASSWORD_FILE','HARNIQO_TEST_CERT','HARNIQO_TEST_CHROME'];
  const offline=drill.HARNIQO_SMOKE_LOCAL_PICKER==='folder';
  const env=offline?{PATH:process.env.PATH,HOME:dir,LANG:'C.UTF-8'}:
    Object.fromEntries(allowed.filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  if(process.platform==='linux') {
    for(const key of ['DISPLAY','XAUTHORITY']) if(process.env[key]) env[key]=process.env[key];
  }
  const child=spawn(app,[],{stdio:['ignore','pipe','ignore'],timeout,killSignal:'SIGKILL',env:{
    ...env,HARNIQO_SMOKE:'1',HARNIQO_SMOKE_EXPECT_PACKAGED:'1',HARNIQO_SMOKE_PROFILE:dir,
    ...(!offline && {HARNIQO_SMOKE_BROWSER_EXECUTABLE:browser,HARNIQO_SMOKE_LOGIN_ORIGIN:'http://127.0.0.1:10056',
      HARNIQO_SMOKE_API_ORIGIN:'https://127.0.0.1:10057',HARNIQO_SMOKE_LOGIN_ISSUER:env.HARNIQO_TEST_ISSUER,
      HARNIQO_SMOKE_LOGIN_CLIENT_ID:'company-native',HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:deploymentId}),
    ...(chooseFolder && {GTK_USE_PORTAL:'0',GSETTINGS_BACKEND:'memory'}),...drill,
  }});
  let output='';
  child.stdout.setEncoding('utf8').on('data',chunk=>{output=(output+chunk).slice(-65536);});
  const picker=chooseFolder&&spawn('bash',['apps/desktop/scripts/ubuntu-audit-picker.sh',
    String(child.pid),offline?'open':'save',chooseFolder],{timeout,stdio:['ignore','ignore','inherit']});
  const selected=picker&&once(picker,'close');
  const [code]=await once(child,'close');
  // Allow the successful picker's final window check to finish even if
  // the fresh offline process exits before the X server reports closure.
  if(code!==0 && picker && picker.exitCode===null) picker.kill();
  const records=output.split(/\r?\n/).filter(line=>line.startsWith('HARNIQO_SMOKE_RESULT='));
  assert.equal(records.length,1);
  const result=JSON.parse(records[0].slice('HARNIQO_SMOKE_RESULT='.length));
  if(code===0&&selected) assert.equal((await selected)[0],0,'native folder selection failed');
  return {code,result};
}

export async function qualifyReceipt(admin,profile,observed,browser,app,targets) {
  const revision=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const dir=await realpath(await mkdtemp(join(process.env.HARNIQO_TEST_SITE,'desktop-')));
  const mode=process.env.HARNIQO_TEST_RECEIPT_MODE;
  const phases=mode==='--installed-matrix' ? ['matrix'] : mode==='--installed-dataset' ? ['dataset'] : mode==='--installed-version' ? ['version']
    : mode==='--installed-lookup' ? ['live'] : ['submit','recover'];
  for(const phase of phases) {
    const {code,result}=await launchInstalled({app,browser,dir,deploymentId:profile.deploymentId,
      timeout:phase==='matrix'?90000:38000,drill:phase==='matrix'
        ? {HARNIQO_SMOKE_COMPARISON_DRILL:['starter20',targets.openclaw,targets.opencode].join(':')}
        : {HARNIQO_SMOKE_RECEIPT_DRILL:phase}});
    if(code!==0 && /^[A-Z_]+$/.test(result.error)) console.error('FAIL',phase,result.error);
    assert.equal(code,0);
    assert.partialDeepStrictEqual(result,{status:'passed',sourceCommit:revision,sourceDirty:false,
      runtime:{isPackaged:true},rendered:true,probe:{browserLogin:true,signedOutLocally:true,workbench:{
        deploymentId:profile.deploymentId,...(phase==='matrix' ? {directSubmissions:0} : {
        receipt:phase,submittedRuns:['recover','version','dataset'].includes(phase)?0:1,
        observed:phase==='dataset'?observed.dataset:phase==='version'?'upgrade_required':phase==='submit'?'unconfirmed':observed.run}),
      }}});
    const {rows:[counts]}=await admin.query(`SELECT
      (SELECT count(*) FROM harniqo.commands WHERE operation='submit_run')::int AS commands,
      (SELECT count(*) FROM harniqo.runs)::int AS runs,
      (SELECT count(*) FROM harniqo.run_events)::int AS events,
      (SELECT count(*) FROM harniqo_queue.job)::int AS jobs,
      (SELECT count(*) FROM harniqo.workbench_budget_reservations)::int AS holds`);
    if (phase==='matrix') {
      const { verifyMatrix }=await import('./qualify-matrix.mjs');
      assert.deepEqual(counts,{commands:0,runs:0,events:0,jobs:0,holds:0});
      Object.assign(counts,await verifyMatrix(admin,profile,targets,result.probe.workbench,observed));
    } else if (phase==='dataset') {
      const {rows}=await admin.query(`SELECT id,version,previous_id,sha256,confidential,task_count
        FROM harniqo.dataset_versions WHERE project_id=$1 AND name='Harniqo Starter 20' ORDER BY version`,[profile.projectId]);
      assert.equal(rows.length,2);
      const [first,second]=rows;
      assert.equal(first.previous_id,null);
      assert.equal(second.previous_id,first.id);
      assert.notEqual(first.sha256,second.sha256);
      assert.deepEqual(rows.map(v=>[v.version,v.confidential,v.task_count]),[[1,false,20],[2,true,20]]);
      assert.deepEqual(observed,{posts:0,lookups:0,publications:2,dataset:first.id,reads:[['previous',403],['remaining',200]]});
      assert.deepEqual(counts,{commands:0,runs:0,events:0,jobs:0,holds:0});
      const {rows:[totals]}=await admin.query(`SELECT
        (SELECT count(*) FROM harniqo.dataset_publications)::int AS publications,
        (SELECT count(*) FROM harniqo.experiment_manifests)::int AS experiments`);
      assert.deepEqual(totals,{publications:2,experiments:0});
      Object.assign(counts,totals,{reopened:first.version,latest:second.version,reads:observed.reads});
    } else if (phase==='version') {
      assert.deepEqual(observed,{raised:true,rejected:true,explained:true,posts:0,lookups:0});
      assert.deepEqual(counts,{commands:0,runs:0,events:0,jobs:0,holds:0});
    } else {
      assert.ok(observed.key && observed.run);
      assert.equal(observed.posts,1);
      assert.equal(observed.lookups,phase==='submit'?0:phase==='live'?2:1);
      if(phase==='live') assert.equal(observed.limited,true);
      if(phase!=='submit') assert.equal(observed.matched,true);
      assert.deepEqual(counts,{commands:1,runs:1,events:1,jobs:1,holds:1});
    }
    console.log(JSON.stringify({phase,revision,posts:observed.posts,lookups:observed.lookups,...counts}));
  }
}
