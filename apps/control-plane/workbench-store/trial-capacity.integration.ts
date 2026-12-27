import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client,type Pool,type PoolClient } from 'pg';
import type { ExperimentManifest } from '@harniqo/client/runtime';

export async function configurePool(db:Client|PoolClient,pool:string,refs:string[],revision:number,limit:number,reserve:number) {
  const {configureProvider}=await import(new URL('../../../deploy/workbench/provider-pool.mjs',import.meta.url).href);
  const spec={pool_id:pool,endpoint_refs:refs,expected_revision:revision,concurrent_limit:limit,interactive_reserve:reserve};
  await db.query('BEGIN');
  try {
    const receipt=await configureProvider(db,['/fixture'],async()=>JSON.stringify(spec));
    await db.query('COMMIT');
    return receipt;
  } catch(err) {
    await db.query('ROLLBACK');
    throw err;
  }
}

// No fixture plans are visible to the background dispatcher. This exercises
// the same database selector on a deep queue, with no Run or model side effects.
async function verifyFairTurns(db:Client,plan:ExperimentManifest,ownerUrl:URL) {
  const actor=randomUUID();
  const alpha=randomUUID(),beta=randomUUID(),a1=randomUUID(),a2=randomUUID(),b=randomUUID();
  const create=async(org:string,pid:string)=>{
    const id=randomUUID(),dataset=randomUUID();
    await db.query(`INSERT INTO harniqo.workbench_organization_budgets(organization_id,run_limit,concurrent_limit)
      VALUES($1,500,8) ON CONFLICT DO NOTHING`,[org]);
    await db.query(`INSERT INTO harniqo.workbench_project_budgets(organization_id,project_id,budget_policy_id,run_limit,concurrent_limit)
      VALUES($1,$2,gen_random_uuid(),500,8) ON CONFLICT DO NOTHING`,[org,pid]);
    await db.query(`INSERT INTO harniqo.dataset_versions(id,organization_id,project_id,author_id,name,license,confidential,
      version,sha256,task_count) VALUES($1,$2,$3,$4,$1::uuid::text,'MIT',false,1,$5,20)`,[dataset,org,pid,actor,dataset.replaceAll('-','').repeat(2)]);
    const frozen={...plan,draft:{...plan.draft,experiment_id:id,dataset_id:dataset,concurrency:8},
      dataset:{...plan.dataset,id:dataset,organization_id:org,project_id:pid}};
    await db.query(`INSERT INTO harniqo.experiment_manifests(organization_id,project_id,author_id,id,dataset_id,request_key,manifest)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[org,pid,actor,id,dataset,randomUUID(),frozen]);
    await db.query(`INSERT INTO harniqo.experiment_commands VALUES($1,$2,$3,$4,$5,'{"action":"start"}',1)`,[org,pid,actor,id,randomUUID()]);
    await db.query(`INSERT INTO harniqo.trial_jobs(organization_id,project_id,principal_id,experiment_id,ordinal)
      SELECT $1,$2,$3,$4,ordinal FROM harniqo.trials WHERE experiment_id=$4 AND cardinality(issues)=0`,[org,pid,actor,id]);
    return id;
  };
  await db.query('BEGIN');
  try {
    const first=await create(alpha,a1);
    const sibling=await create(alpha,a1);
    const another=await create(alpha,a2);
    const other=await create(beta,b);
    const next=async()=>(await db.query('SELECT * FROM harniqo.next_trial()')).rows[0];
    // An unrelated organization must still get a turn while another replica
    // is holding the same experiment locks used by pause/cancel/dispatch.
    const busy=new Client({connectionString:ownerUrl.href});
    await db.query('SAVEPOINT contention');
    await busy.connect();
    try {
      await busy.query('BEGIN');
      await busy.query('SELECT pg_advisory_xact_lock(hashtextextended(id::text,86)) FROM unnest($1::uuid[]) AS x(id)',
        [[first,sibling,another]]);
      const free=await next();
      assert.equal(free.experiment_id,other,'a busy organization hid a runnable experiment');
      const second=await next();
      assert.equal(second.experiment_id,other);
      assert.notEqual(second.ordinal,free.ordinal);
      const claims=new Set([free.claim,second.claim]);
      for (let i=2;i<8;i++) {
        const step=await next();
        assert.equal(step.experiment_id,other);
        claims.add(step.claim);
      }
      assert.equal(claims.size,8);
      assert.equal((await next()).claim,null,'no ninth claim while the other experiments are locked');
      await busy.query('ROLLBACK');
      assert.equal((await next()).experiment_id,first,'unlocked organization lost its turn');
    } finally {
      await busy.end();
      await db.query('ROLLBACK TO contention');
    }
    const turns=[];
    for(let i=0;i<8;i++) turns.push(await next());
    assert.equal(turns[0].experiment_id,first);
    assert.deepEqual(turns.map(t=>t.organization_id),[alpha,beta,alpha,beta,alpha,beta,alpha,beta]);
    const alphaTurns=turns.filter(t=>t.organization_id===alpha);
    assert.deepEqual(alphaTurns.map(t=>t.project_id),[a1,a2,a1,a2]);
    assert.notEqual(alphaTurns[0].experiment_id,alphaTurns[2].experiment_id);
    assert.equal(new Set(turns.map(t=>t.claim)).size,8);
    console.log(JSON.stringify({scope:'M6-03 contention',busyExperiments:3,otherClaims:8,overflow:false,
      resumedFirst:true,organizations:2,projects:3,rotation:turns.length}));
  } finally {await db.query('ROLLBACK');}
}

export async function checkPool(db:Client,plan:ExperimentManifest,ownerUrl:URL) {
  const refs=plan.candidates.flatMap(c=>c.pin?[c.pin.endpoint_ref]:[]);
  const id=randomUUID();
  await verifyFairTurns(db,plan,ownerUrl);
  await assert.rejects(configurePool(db,id,refs,0,1,1),/INVALID_PROVIDER_POOL/);
  await assert.rejects(configurePool(db,id,[...refs,refs[0]!],0,2,1),/INVALID_PROVIDER_POOL/);
  const receipt=await configurePool(db,id,refs,0,2,1);
  assert.deepEqual(await configurePool(db,id,[...refs].reverse(),0,2,1),receipt);
  await assert.rejects(configurePool(db,id,refs,0,3,1),/PROVIDER_POOL_CHANGED/);
  await assert.rejects(configurePool(db,randomUUID(),refs,0,2,1),/ENDPOINT_ALREADY_ASSIGNED/);
  return id;
}

// Only the competing tenant's accepted Trial is a fixture. Reserve through
// the real budget and provider checks. Leave it undispatched while the other
// tenant submits via HTTPS, receives a Runner reply and obtains a score.
export async function holdBatchCapacity(owner:Pool,endpoint:string,epoch:string) {
  const pool=randomUUID(),ref=randomUUID(),org=randomUUID(),project=randomUUID(),actor=randomUUID();
  const dataset=randomUUID(),experiment=randomUUID(),root=randomUUID(),session=randomUUID();
  const snapshot=randomUUID(),policy=randomUUID(),claim=randomUUID(),run=randomUUID(),command=randomUUID();
  const scope=[org,project,actor];
  const capacity=async(free:number,waiting:string|null)=>{
    const row=await owner.query(`SELECT p.free::int,p.trial_free::int,c.waiting FROM harniqo.provider_capacity p
      CROSS JOIN harniqo.trial_capacity($2) c WHERE p.id=$1`,[pool,experiment]);
    assert.deepEqual(row.rows,[{free,trial_free:free===2?1:0,waiting}]);
  };
  const db=await owner.connect();
  try {
    await configurePool(db,pool,[ref,endpoint],0,2,1);
    await db.query('BEGIN');
    await db.query(`INSERT INTO harniqo.project_memberships(organization_id,project_id,principal_id,can_read,can_submit)
      VALUES($1,$2,$3,true,true)`,scope);
    await db.query('INSERT INTO harniqo.workbench_organization_budgets(organization_id,run_limit,concurrent_limit) VALUES($1,4,4)',[org]);
    await db.query(`INSERT INTO harniqo.workbench_project_budgets(organization_id,project_id,budget_policy_id,run_limit,concurrent_limit)
      VALUES($1,$2,$3,4,4)`,[org,project,policy]);
    await db.query('INSERT INTO harniqo.input_snapshots(organization_id,project_id,principal_id,id) VALUES($1,$2,$3,$4)',[...scope,snapshot]);
    await db.query(`INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,
      deployment_id,deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,is_branch)
      SELECT $1,$2,$3,sid,gen_random_uuid(),$4,'capacity fixture',$5,$6,$7,$8,$9,sid<>$10
      FROM unnest($11::uuid[]) s(sid)`,[...scope,randomUUID(),randomUUID(),randomUUID(),snapshot,policy,randomUUID(),root,[root,session]]);
    const release=(await db.query(`SELECT id FROM harniqo.runtime_releases WHERE retired_at IS NULL
      AND manifest @> '{"profile":"dedicated","harness":"hermes","integration_mode":"managed_native"}'
      ORDER BY id LIMIT 1`)).rows[0].id;
    await db.query(`INSERT INTO harniqo.legacy_runtime_links SELECT session_id,deployment_revision_id,$2
      FROM harniqo.run_targets WHERE session_id=ANY($1::uuid[])`,[[root,session],release]);
    await db.query(`INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,
      execution_target_id,deployment_revision_id,workspace_id,runtime_instance_id,harness_release_id,platform_epoch,
      instance_generation,enabled)
      SELECT t.organization_id,t.project_id,t.principal_id,t.execution_target_id,t.deployment_revision_id,t.workspace_id,
        gen_random_uuid(),(c.manifest->>'harness_release_id')::uuid,$3,1,true
      FROM harniqo.run_targets t JOIN harniqo.runtime_releases c ON c.id=$2 WHERE session_id=ANY($1::uuid[])`,
      [[root,session],release,epoch]);
    await db.query(`INSERT INTO harniqo.comparison_profiles SELECT session_id,configuration_revision_id,$2,$3
      FROM harniqo.run_targets WHERE session_id=$1`,[root,release,{endpoint_ref:ref}]);
    await db.query(`INSERT INTO harniqo.dataset_versions(organization_id,project_id,author_id,id,name,license,confidential,version,sha256,task_count)
      VALUES($1,$2,$3,$4,'capacity fixture','MIT',false,1,$5,1)`,[...scope,dataset,'c'.repeat(64)]);
    await db.query(`INSERT INTO harniqo.dataset_material(organization_id,project_id,id,samples,document)
      VALUES($1,$2,$3,'[]',$4)`,[org,project,dataset,{tasks:[{prompt:'held trial'}]}]);
    const manifest={draft:{experiment_id:experiment,concurrency:2},dataset:{id:dataset},platform_epoch:epoch,
      candidates:[{pin:{endpoint_ref:ref}}],trials:[1,2].map(ordinal=>({ordinal,task:1,candidate:1,repetition:ordinal,issues:[]}))};
    await db.query(`INSERT INTO harniqo.experiment_manifests(organization_id,project_id,author_id,id,dataset_id,request_key,manifest)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[...scope,experiment,dataset,randomUUID(),manifest]);
    await db.query(`INSERT INTO harniqo.comparison_workspaces(session_id,root_id,workspace_id,release_id,experiment_id,trial_ordinal)
      SELECT session_id,$2,workspace_id,$3,$4,1 FROM harniqo.run_targets WHERE session_id=$1`,[session,root,release,experiment]);
    await db.query(`INSERT INTO harniqo.trial_jobs(organization_id,project_id,principal_id,experiment_id,ordinal,session_id,snapshot_id,claim)
      VALUES($1,$2,$3,$4,1,$5,$6,$7)`,[...scope,experiment,session,snapshot,claim]);
    await db.query(`SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true),
      set_config('app.trial_claim',$3,true)`,[org,actor,claim]);
    await db.query(`INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,
      deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,required_capabilities,
      prompt,state,revision,last_seq,accepted_at) SELECT organization_id,project_id,principal_id,$2,session_id,workspace_id,
      deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,'{}','held trial','accepted',1,1,now()
      FROM harniqo.run_targets WHERE session_id=$1`,[session,run]);
    await db.query(`INSERT INTO harniqo.commands(organization_id,project_id,principal_id,id,operation,idempotency_key,
      canonical_request_sha256,state,resource_id,created_at) VALUES($1,$2,$3,$4,'submit_run',$5,$6,'accepted',$7,now())`,
      [...scope,command,randomUUID(),'d'.repeat(64),run]);
    await db.query(`INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
      VALUES($1,$2,$3,gen_random_uuid(),$4,1,now(),'{"type":"run.status_changed","payload":{"state":"accepted","run_revision":1}}')`,
      [...scope,run]);
    assert.equal((await db.query('SELECT harniqo.reserve_workbench_run($1,$2) AS result',[run,command])).rows[0].result,'reserved');
    await db.query('UPDATE harniqo.trial_jobs SET run_id=$2,claim=NULL WHERE experiment_id=$1',[experiment,run]);
    await db.query('COMMIT');
  } catch(error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {db.release();}
  await capacity(1,'PROVIDER_INTERACTIVE_RESERVE');
  return {
    async admitted(id:string) {
      await capacity(0,'PROVIDER_CONCURRENCY');
      const other=await owner.query(`SELECT r.organization_id<>$2 AS independent,p.trial FROM harniqo.runs r
        JOIN harniqo.run_provider p ON p.run_id=r.id WHERE r.id=$1 AND p.endpoint_ref=$3`,[id,org,endpoint]);
      assert.deepEqual(other.rows,[{independent:true,trial:false}]);
    },
    async release() {
      await capacity(1,'PROVIDER_INTERACTIVE_RESERVE');
      // Keep the second Trial private to this observer so a background worker
      // cannot win the claim between the independent release and our next poll.
      const observer=await owner.connect();
      try {
        await observer.query('BEGIN');
        await observer.query(`INSERT INTO harniqo.experiment_commands VALUES($1,$2,$3,$4,$5,'{"action":"start"}',1)`,
          [...scope,experiment,randomUUID()]);
        await observer.query(`INSERT INTO harniqo.trial_jobs(organization_id,project_id,principal_id,experiment_id,ordinal)
          VALUES($1,$2,$3,$4,2)`,[...scope,experiment]);
        const next=async()=>(await observer.query('SELECT * FROM harniqo.next_trial() WHERE claim IS NOT NULL')).rows;
        assert.deepEqual(await next(),[]);
        await owner.query("SELECT harniqo.runner_status($1,'cancelled','')",[run]);
        await capacity(2,null);
        const rows=await next();
        assert.equal(rows.length,1);
        assert.equal(rows[0].experiment_id,experiment);
        assert.equal(rows[0].ordinal,2);
        assert.deepEqual(await next(),[]);
      } finally {
        try { await observer.query('ROLLBACK'); }
        finally { observer.release(); }
      }
      const client=await owner.connect();
      try { await configurePool(client,pool,[],1,2,1); }
      finally {client.release();}
      console.log(JSON.stringify({scope:'M8-03 provider isolation',organizations:2,batchHeld:1,interactive:1,
        verificationCompleted:true,freeSlots:[1,0,1,2],resumedOrdinal:2,duplicateClaims:0}));
    },
  };
}
