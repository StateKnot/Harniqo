import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { ExperimentManifest } from '@harniqo/client/runtime';

export async function configurePool(db:Client,pool:string,refs:string[],revision:number,limit:number,reserve:number) {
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
