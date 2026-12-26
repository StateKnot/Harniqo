// Called from the HTTPS workbench integration test in a fresh process for each phase.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { setDefaultCACertificates } from 'node:tls';
import { DesktopWorkbench } from '../src/main/workbench';

async function main() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { dir, certPath, bearer, issuer, clientId, sessionId, prompt, key, expected,
    approval, rerun, cancellation, comparison, organizationId, projectId, quota } = JSON.parse(input);
  setDefaultCACertificates([readFileSync(certPath)]);
  const origin = 'https://127.0.0.1:10073';
  if (rerun) {
    const {runId,revision,key}=rerun;
    const deliveries:Response[]=[];
    let posts=0;
    const transport:typeof fetch=async(url,init)=>{
      if (!new URL(String(url)).pathname.endsWith('/rerun')) return fetch(url,init);
      posts++;
      // Deliver the first write twice concurrently and lose both real responses.
      deliveries.push(...await Promise.all([fetch(url,init),fetch(url,init)]));
      throw new TypeError('lost receipt');
    };
    const client=new DesktopWorkbench(origin,bearer,Date.now()+60_000,transport,
      {sourceCommit:'a'.repeat(40),appVersion:'0.1.0'});
    try {
      const tasks=await client.listTasks('attention',runId);
      assert.ok(tasks.ok && tasks.items.some(t=>t.id===runId && t.projectId===projectId));
      const source=await client.read(runId);
      assert.ok(source.ok && source.run.recovery?.canRerun && source.run.revision===revision);
      assert.deepEqual(await client.rerun(runId,revision,key),{ok:false,error:'business_unavailable'});
      assert.deepEqual(deliveries.map(r=>r.status),[202,202]);
      const [first,again]=await Promise.all(deliveries.map(r=>r.json()));
      assert.deepEqual(first,again);
      const recovered=await client.read(runId);
      assert.ok(recovered.ok && recovered.run.recovery?.nextRunId===first.run_id && !recovered.run.recovery?.canRerun);
      assert.deepEqual(await client.rerun(runId,revision,key),{ok:false,error:'task_changed'});
      assert.equal(posts,1);
      console.log(JSON.stringify({scope:'M3-07 desktop lost rerun',posts,deliveries:deliveries.length,foundByRead:true}));
    } finally { client.close(); }
    return;
  }
  let client = new DesktopWorkbench(origin, bearer, Date.now() + 60_000, fetch,
    {sourceCommit: 'a'.repeat(40), appVersion: '0.1.0'}, undefined, undefined,
    approval || cancellation || comparison ? undefined : {dir, origin, issuer, clientId, subject: 'authorized'});
  try {
    if (comparison) {
      const {id,project,output}=comparison;
      const scope=organizationId+'/'+project;
      const projects=await client.listWorkbenchProjects(undefined);
      assert.ok(projects.ok && projects.projects.includes(scope),'missing comparison project');
      const selected=client.switchProject(scope);
      assert.ok(selected);
      client=selected;
      const directory=await client.comparison('',{action:'directory',cursor:null});
      assert.ok(directory.ok && 'directory' in directory && directory.directory.items.some(item=>item.id===id));
      const record=await client.comparison('',{action:'read',id});
      assert.ok(record.ok && 'comparison' in record);
      const progress=await client.comparison('',{action:'progress',id});
      assert.ok(progress.ok && 'progress' in progress && !progress.progress.can_control);
      const jobs=progress.progress.items;
      assert.deepEqual(jobs.map(item=>item.state),['cancelled','failed']);
      const failed=jobs[1]!;
      const detail=await client.comparison('',{action:'result',id,runId:failed.run_id,before:null});
      assert.ok(detail.ok && 'detail' in detail && detail.detail.input_matches);
      assert.equal(detail.detail.error,'model_unavailable');
      assert.equal(detail.detail.output_text,'partial reply');
      assert.equal(detail.detail.artifacts.length,1);
      const analysis=await client.comparison('',{action:'analysis',id,cursor:null});
      assert.ok(analysis.ok && 'analysis' in analysis && analysis.analysis.can_review);
      const choice={action:'review',key:randomUUID(),id,body:{kind:'choice',root_id:failed.root_id,
        run_id:failed.run_id,snapshot_sha256:record.comparison.plan.snapshot_sha256,
        task_scope:'partial file extraction',reason:'retain the partial artifact'}};
      const receipt=await client.comparison('',choice);
      assert.ok(receipt.ok && 'receipt' in receipt);
      assert.deepEqual(await client.comparison('',choice),receipt);
      const recent=await client.comparison('',{action:'analysis',id,cursor:null});
      assert.ok(recent.ok && 'analysis' in recent && recent.analysis.items.some(r=>r.id===receipt.receipt.id));
      assert.deepEqual(await client.comparison('',{action:'export',id},async()=>output),{ok:true,exported:true});
      const raw=readFileSync(output,'utf8');
      const report=JSON.parse(raw) as import('@harniqo/client/runtime').ComparisonReport;
      assert.deepEqual(report.items.map(item=>[item.root_id,item.run_id,item.state]),
        jobs.map(item=>[item.root_id,item.run_id,item.state]));
      assert.deepEqual(report.items.map(item=>[item.choices,item.notes]),[[0,1],[3,0]]);
      const result=report.items[1]!;
      assert.equal(result.artifact_count,1);
      assert.equal(result.artifacts_sha256,createHash('sha256').update(detail.detail.artifacts[0]!.sha256).digest('hex'));
      assert.equal(result.output_sha256,createHash('sha256').update(detail.detail.output_text).digest('hex'));
      assert.equal(result.metrics?.tool_starts,25);
      assert.deepEqual(result.metrics?.model_cost,{precision:'unknown'});
      assert.doesNotMatch(raw,/private-args|partial reply|report.txt|endpoint_ref|partial file extraction|retain the partial artifact/);
      console.log(JSON.stringify({scope:'M5-06 desktop comparison',states:jobs.map(item=>item.state),
        choices:result.choices,notes:report.items[0]!.notes,choiceReplay:true,artifacts:result.artifact_count,
        toolStarts:result.metrics.tool_starts,modelCost:result.metrics.model_cost.precision}));
      return;
    }
    if (cancellation) {
      const {runId,phase}=cancellation;
      const tasks=await client.listTasks('all',runId);
      assert.ok(tasks.ok,tasks.ok?'':tasks.error);
      const task=tasks.items.find(item=>item.id===runId && item.projectId===projectId);
      assert.ok(task);
      const status=await client.read(runId);
      assert.ok(status.ok,status.ok?'':status.error);
      if (phase==='stop') {
        assert.equal(task.mayStop,true);
        const result=await client.stop(runId,status.run.revision,randomUUID());
        assert.ok(result.ok,result.ok?'':result.error);
        assert.equal(result.receipt.runId,runId);
        assert.equal(result.receipt.stopConfirmed,false);
        assert.ok(['stopping','reconciling'].includes(result.receipt.state));
        console.log(JSON.stringify({scope:'M2-05 desktop stop',state:result.receipt.state,confirmed:false}));
      } else {
        assert.equal(phase,'reopen');
        assert.equal(status.run.state,'cancelled');
        // The project grant remains. The terminal Run must block a second stop.
        assert.equal(task.state,'cancelled');
        assert.equal(task.mayStop,true);
        assert.deepEqual(await client.stop(runId,status.run.revision,randomUUID()),
          {ok:false,error:'run_already_terminal'});
        const usage=await client.usage(runId,undefined);
        assert.ok(usage.ok,usage.ok?'':usage.error);
        assert.equal(usage.records.length,0);
        assert.equal(usage.gateway?.authorizedRequests,1);
        assert.equal(usage.gateway?.confirmedResponses,0);
        assert.equal(usage.gateway?.reservedOutputTokens,1);
        assert.equal(usage.gateway?.execution?.authorizedToolSteps,1);
        assert.ok(usage.gateway?.execution && usage.gateway.execution.reservedInputTokens>0);
        console.log(JSON.stringify({scope:'M2-05 desktop reopen',state:status.run.state,unconfirmed:1,modelRecords:0}));
      }
      return;
    }
    if (approval) {
      const page = await client.listWorkbenchProjects(undefined);
      const scope = organizationId + '/' + projectId;
      assert.ok(page.ok && page.projects.includes(scope), page.ok ? 'missing approval project' : page.error);
      const selected = client.switchProject(scope);
      assert.ok(selected);
      client = selected;
      const approvals = await client.listApprovals(undefined);
      assert.ok(approvals.ok, approvals.ok ? '' : approvals.error);
      const item = approvals.items.find(value => value.id === approval.id);
      assert.ok(item);
      assert.equal(item.projectId,projectId);
      assert.equal(item.runId,approval.runId);
      assert.equal(item.attemptId,approval.attemptId);
      assert.equal(item.digest,approval.digest);
      const allow = () => client.respondApproval(item.id,item.digest,'allow');
      if (approval.action === 'verifyDenial') {
        assert.equal(item.delivery,'accepted');
        assert.equal(item.decision,'deny');
        assert.deepEqual(await allow(), {ok:false,error:'approval_expired'});
      } else {
        assert.equal(item.delivery,'waiting');
        if (approval.action === 'allow') {
          const result = await allow();
          assert.ok(result.ok, result.ok ? '' : result.error);
          assert.deepEqual(await allow(), {ok:false,error:'approval_expired'});
        } else assert.equal(approval.action,'inspect');
      }
      return;
    }
    const page = await client.list();
    assert.ok(page.ok, page.ok ? '' : page.error);
    const target = page.deployments.find(item => item.sessionId === sessionId);
    assert.ok(target);
    const { id, pendingTicket } = target;
    if (key) {
      assert.equal(pendingTicket, undefined);
      const files = await client.chooseFiles(id, async () => [join(dir, 'input.txt')]);
      assert.ok(files.ok, files.ok ? '' : files.error);
      const result = await client.start(id, prompt, key, files.files.map(file => file.handle), sessionId,
        false, ['clarification']);
      if (quota) {
        assert.deepEqual(result, {ok:false, error:'upload_quota_exceeded'});
        assert.deepEqual(await client.readUpload(key), {ok:true,
          progress:{stage:'prepare',verified:0,total:1,canEdit:true}});
        assert.deepEqual(await client.editUpload(key), files);
        assert.deepEqual(await client.removeFile(files.files[0]!.handle), {ok:true,files:[]});
        return;
      }
      assert.deepEqual(result, {ok:false, error:'business_unavailable'});
      return;
    }
    assert.equal(target.canSubmit, false);
    assert.ok(pendingTicket);
    const restored = await client.recoverSubmission(id, pendingTicket, false, async () => assert.fail('unexpected dismissal'));
    assert.ok(restored.ok, restored.ok ? '' : restored.error);
    assert.ok('item' in restored);
    assert.equal(restored.item.id, expected.id);
    assert.equal(restored.item.sessionId, sessionId);
    assert.equal(restored.item.promptPreview, prompt);
    const observed = await client.follow(restored.item.id, randomUUID());
    assert.ok(observed.ok, observed.ok ? '' : observed.error);
    assert.equal(observed.run.state, 'succeeded');
    assert.equal(observed.run.reply, expected.reply);
    const refreshed = await client.list();
    assert.ok(refreshed.ok && refreshed.deployments.some(item => item.id === id &&
      !item.pendingTicket && !item.recoveryUnavailable));
  } finally {
    client.close();
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
