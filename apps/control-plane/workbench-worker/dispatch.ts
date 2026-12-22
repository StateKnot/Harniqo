import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { harborDispatcher } from '../workbench-execution/trial-dispatch.ts';
import { dispatchComparison } from '../workbench-store/comparison-dispatch.ts';
import { dispatchTrial } from '../workbench-store/experiment-dispatch.ts';
import type { WorkbenchOptions } from '../workbench-routes.ts';

export type Site = {organizationId:string; platformId:string; epoch:string};
type Db=Kysely<unknown>;

export async function requireSite(pool:Pool,site:Site|undefined) {
  if (!site) {
    // Preserve startup against pre-104 private schemas, but never run embedded
    // dispatchers or a private Runner API against a bound SaaS database.
    const table=await pool.query("SELECT to_regclass('harniqo.saas_site') IS NOT NULL AS installed");
    if (!table.rows[0]?.installed) return;
    if ((await pool.query('SELECT 1 FROM harniqo.saas_site')).rowCount) throw Error('saas_site_required');
    return;
  }
  const result=await pool.query(`SELECT 1 FROM harniqo.saas_site WHERE
    (organization_id,platform_id,platform_epoch)=($1,$2,$3)`,[site.organizationId,site.platformId,site.epoch]);
  if (!result.rowCount) throw Error('wrong_saas_site');
}

export async function workerAvailable(db:Db) {
  const result=await sql`SELECT 1 FROM harniqo.dispatch_workers WHERE expires_at>clock_timestamp() LIMIT 1`.execute(db);
  return result.rows.length>0;
}

// One in-flight drain per queue and process. A slow snapshot transfer must not
// starve unrelated comparisons or cause a concurrent retry in this process.
export function startDispatch(options:WorkbenchOptions,epoch:string) {
  const {db,reserveAndEnqueue,assets}=options;
  const harbor=options.harbor && harborDispatcher(db,options.harbor,epoch);
  let closing=false;
  function loop(label:string,step:()=>Promise<boolean>,poll?:()=>Promise<void>) {
    let active:Promise<void>|undefined;
    function kick() {
      if (closing || active) return;
      active=(async()=>{
        void poll?.();
        for(let n=0;n<16 && !closing;n++) if(!await step()) break;
        if (!closing) void poll?.();
      })().catch(()=>console.error(label+' queue unavailable, retrying.')).finally(()=>{active=undefined;});
    }
    const timer=setInterval(kick,1500);
    timer.unref();
    return {kick,stop(){clearInterval(timer); return active;}};
  }
  // Reclaim completed slots even while new candidates keep arriving.
  const cleanup=loop('Execution workspace cleanup',async ()=>
    (await sql<{queued:boolean}>`SELECT harniqo.release_execution_workspace() AS queued`.execute(db)).rows[0]?.queued===true);
  const comparisons=loop('Comparison',()=>dispatchComparison(db,epoch,reserveAndEnqueue));
  const trials=harbor && loop('Trial',()=>dispatchTrial(db,epoch,reserveAndEnqueue,assets),harbor.poll);
  return {
    compare:comparisons.kick, trials:trials?.kick,
    async close() {
      closing=true;
      await Promise.all([cleanup.stop(),comparisons.stop(),trials?.stop(),harbor?.close()]);
    },
  };
}

export async function startDispatchWorker(options:WorkbenchOptions) {
  const {db,site,harbor}=options;
  if(!site || !harbor || site.organizationId!==harbor.organizationId || !options.assets)
    throw Error('incomplete_dispatch_worker');
  const instance=randomUUID();
  const {organizationId,platformId,epoch}=site;
  async function beat(running:boolean) {
    const response=await sql<{ok:boolean}>`SELECT harniqo.dispatch_heartbeat(${organizationId},
      ${platformId},${epoch},${instance},${running}) AS ok`.execute(db);
    if(response.rows[0]?.ok!==true) throw Error('wrong_dispatch_site');
  }
  await options.activateReplica?.(instance);
  await beat(true);
  const dispatcher=startDispatch(options,site.epoch);
  let active:Promise<void>|undefined;
  const timer=setInterval(()=>{
    active??=beat(true).catch(()=>console.error('Dispatch heartbeat unavailable.')).finally(()=>{active=undefined;});
  },4000);
  return async()=>{
    clearInterval(timer);
    const draining=dispatcher.close();
    await active;
    try {await beat(false);}
    finally {await draining;}
  };
}
