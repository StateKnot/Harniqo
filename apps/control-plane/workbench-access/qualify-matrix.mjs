// M6-02 only. Three preview catalog entries in the disposable OIDC site.
// No runners, provider credentials or release qualification.
import support from '../../../deploy/workbench/runtime-support.json' with { type:'json' };
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { seedDatabase } from '../../../deploy/workbench/bootstrap.mjs';
import { manageRuntime } from '../../../deploy/workbench/runtime-catalog.mjs';
import { registerFixture } from '../workbench-store/runtime-catalog.integration.ts';
import { manifestHash } from '../workbench-store/execution-manifest.ts';

export async function prepareMatrix(admin, owner, seed, hermes) {
  const targets = {};
  const policy = {
    model:'qualification-only', endpoint_ref:randomUUID(),
    limits:{vcpus:1,memory_mib:1024,disk_mib:8192,wall_time_seconds:60,max_output_bytes:2000},
    environment_sha256:'a'.repeat(64),network_sha256:'b'.repeat(64),parameters_sha256:'c'.repeat(64),
    tool_policy:{read_inputs:true,write_output:'disabled',clarify:false},memory_policy:'disabled',
  };
  for (const harness of ['hermes','openclaw','opencode']) {
    const p = harness==='hermes' ? seed.profile : {
      ...seed.profile,harness,name:'Preview '+harness,sessionId:randomUUID(),workspaceId:randomUUID(),
      deploymentId:randomUUID(),deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),
      inputSnapshotId:randomUUID(),executionTargetId:randomUUID(),runtimeInstanceId:randomUUID(),harnessReleaseId:randomUUID(),
      ...(harness==='opencode'?{opencodeSessionId:'ses_'+randomUUID().replaceAll('-','').slice(0,26)}:{}),
    };
    if (p!==seed.profile) await seedDatabase(admin,{...seed,profile:p});
    const scope = [p.organizationId,p.projectId,p.sessionId];
    const release = harness==='hermes' ? hermes : await registerFixture(owner,{
      harness_release_id:p.harnessReleaseId,adapter_release_id:randomUUID(),
      image_digest:support.find(row=>row.harness===harness).image_digest,
    },'dedicated',[...scope,p.deploymentRevisionId],harness);
    await admin.query('UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=$1',[p.sessionId]);
    await admin.query(`UPDATE harniqo.hermes_execution_bindings SET ready_until=now()+interval '60 seconds'
      WHERE runtime_instance_id=$1`,[p.runtimeInstanceId]);
    await manageRuntime(admin,['pin-comparison',...scope,p.configurationRevisionId,release.id,'/fixture'],
      // One model label, with different partitions for endpoints and network
      // policy. These opaque references have no upstream or credentials.
      async()=>JSON.stringify({...policy,
        endpoint_ref:harness==='opencode'?randomUUID():policy.endpoint_ref,
        network_sha256:harness==='openclaw'?'b'.repeat(63)+'c':policy.network_sha256}));
    targets[harness] = p.deploymentId;
  }
  return targets;
}

export async function verifyMatrix(admin, profile, targets, {original,rerun}, observed) {
  assert.notEqual(original,rerun);
  const {rows} = await admin.query(`SELECT id,manifest FROM harniqo.experiment_manifests
    WHERE organization_id=$1 AND project_id=$2 AND author_id=$3`,
    [profile.organizationId,profile.projectId,profile.principalId]);
  assert.equal(rows.length,2);
  const first = rows.find(row=>row.id===original)?.manifest;
  const second = rows.find(row=>row.id===rerun)?.manifest;
  assert.ok(first && second);
  assert.equal(first.draft.rerun_of,undefined);
  assert.deepEqual(observed,{posts:0,lookups:0,previews:[
    {purpose:'baseline',eligible:0,total:180,incompatible:180},
    {purpose:'exploratory',eligible:180,total:180,sha256:first.sha256},
    {purpose:'exploratory',eligible:180,total:180,sha256:second.sha256},
  ]});
  const {sha256,...body} = first;
  assert.equal(manifestHash(body),sha256);
  const fixed = {...body,draft:{...first.draft,experiment_id:rerun,rerun_of:{experiment_id:original,sha256}}};
  assert.deepEqual(second,{...fixed,sha256:manifestHash(fixed)});
  assert.equal(first.draft.experiment_id,original);
  assert.equal(first.draft.purpose,'exploratory');
  assert.equal(first.dataset.name,'Harniqo Starter 20');
  assert.equal(first.dataset.version,1);
  assert.equal(first.tasks.length,20);
  assert.equal(new Set(first.tasks.map(t=>t.id)).size,20);
  assert.deepEqual(first.blockers,[]);
  assert.equal(first.eligible,180);
  assert.equal(first.candidates.length,3);
  assert.deepEqual(Object.fromEntries(first.candidates.map(({pin})=>{
    assert.equal(pin.stage,'preview');
    return [pin.harness,pin.deployment_id];
  })),targets);
  const pins=first.candidates.map(c=>c.pin);
  const groups=key=>new Set(pins.map(p=>p[key])).size;
  const conditions={models:groups('model'),endpoints:groups('endpoint_ref'),networks:groups('network_sha256')};
  assert.deepEqual(conditions,{models:1,endpoints:2,networks:2});
  const byHarness=Object.fromEntries(pins.map(p=>[p.harness,p]));
  assert.equal(byHarness.hermes.endpoint_ref,byHarness.openclaw.endpoint_ref);
  assert.equal(byHarness.hermes.network_sha256,byHarness.opencode.network_sha256);
  // Derive the Cartesian product independently of the planner and the SQL trigger.
  const positions = Array.from({length:180},(_,i)=>({
    ordinal:i+1,task:1+Math.floor(i/9),candidate:1+Math.floor(i/3)%3,repetition:1+i%3,issues:[],
  }));
  assert.deepEqual(first.trials,positions);
  for (const id of [original,rerun]) {
    const trials = await admin.query(`SELECT ordinal,task,candidate,repetition,issues FROM harniqo.trials
      WHERE experiment_id=$1 ORDER BY ordinal`,[id]);
    assert.deepEqual(trials.rows,positions);
  }
  const {rows:[totals]} = await admin.query(`SELECT
    (SELECT count(*) FROM harniqo.dataset_publications)::int AS publications,
    (SELECT count(*) FROM harniqo.experiment_commands)::int AS starts,
    (SELECT count(*) FROM harniqo.trial_jobs)::int AS scheduled`);
  assert.deepEqual(totals,{publications:1,starts:0,scheduled:0});
  return {...totals,experiments:rows.length,positions:positions.length,conditions,fixedRerun:true,baselineEligible:0};
}
