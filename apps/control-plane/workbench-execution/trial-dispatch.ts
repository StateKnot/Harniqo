import {setTimeout as delay} from 'node:timers/promises';
import {sql,type Kysely} from 'kysely';
import type {ExperimentManifest} from '@harniqo/client/runtime';
import {inScope} from '../workbench-store/index.ts';
import {snapshotFiles} from '../workbench-store/execution-manifest.ts';
import {executeHarborTrial,type NativeTerminal} from './harbor.ts';

type Db=Kysely<unknown>;
type Claim={project_id:string;principal_id:string;experiment_id:string;ordinal:number;
  run_id:string;attempt_id:string;token:string;observe:boolean};
export type HarborConfig={organizationId:string;python:string;scratch:string};
type Response=NativeTerminal|{state:'issued'|'pending'|'recorded'};
const lost=()=>Error('trial_exchange_unavailable');
class ObservationEnded extends Error {}

async function exchange(db:Db,config:HarborConfig,job:Claim,signal:AbortSignal) {
  const {project_id:projectId,principal_id:principalId,run_id:runId,attempt_id:attemptId,ordinal}=job;
  const scope={organizationId:config.organizationId,projectId,principalId};
  const assignment=await inScope(db,scope,async tx=>{
    const row=(await sql<{plan:ExperimentManifest;prompt:string;snapshot:string}>`
      SELECT e.manifest AS plan,r.prompt,r.input_snapshot_id AS snapshot
      FROM harniqo.trial_jobs j JOIN harniqo.experiment_manifests e ON e.id=j.experiment_id
      JOIN harniqo.runs r ON (r.organization_id,r.project_id,r.principal_id,r.session_id,r.id,r.input_snapshot_id)=
        (j.organization_id,j.project_id,j.principal_id,j.session_id,j.run_id,j.snapshot_id)
      WHERE j.experiment_id=${job.experiment_id} AND j.ordinal=${ordinal} AND j.run_id=${runId}
        AND j.project_id=${projectId} AND e.author_id=${principalId}`.execute(tx)).rows[0];
    if(!row || row.plan.draft.experiment_id!==job.experiment_id) throw lost();
    const files=await snapshotFiles(tx,scope,row.snapshot);
    return {plan:row.plan,prompt:row.prompt,files,ordinal,runId,attemptId};
  });
  const step=(action:'issue'|'observe'|'record',proof?:unknown)=>inScope(db,scope,async tx=>{
    await sql`SELECT set_config('app.project_id',${projectId},true)`.execute(tx);
    return (await sql<{result:Response|null}>`SELECT harniqo.harbor_exchange(
      ${runId},${attemptId},${job.token},${action},${proof?JSON.stringify(proof):null}::jsonb) AS result`.execute(tx)).rows[0]?.result;
  });
  const {receipt}=await executeHarborTrial(config,assignment,signal,async op=>{
    // This is the only change that can unblock native claim. A recovered
    // terminal projection has no path back into assignment or authorization.
    op.throwIfAborted();
    if(!job.observe && (await step('issue'))?.state!=='issued') throw lost();
    for(;;) {
      op.throwIfAborted();
      const result=await step('observe');
      // Null after issuance means this observer no longer owns a receipt.
      if(!result) throw new ObservationEnded();
      if('runId' in result) return result;
      if(result.state!=='pending' || job.observe) throw lost();
      await delay(1000,undefined,{signal:op});
    }
  });
  if((await step('record',receipt))?.state!=='recorded') throw lost();
}

// Bound the Python processes per dispatch process. No transactions, workspace
// leases or queue receipts are kept open while awaiting a remote result.
export function harborDispatcher(db:Db,config:HarborConfig,epoch:string) {
  const stop=new AbortController();
  const active=new Set<Promise<void>>();
  let checking:Promise<void>|undefined;
  async function fill() {
    while(active.size<4 && !stop.signal.aborted) {
      const job=(await sql<{job:Claim|null}>`SELECT harniqo.next_harbor(${config.organizationId},${epoch}) AS job`.execute(db)).rows[0]?.job;
      if(!job || stop.signal.aborted) return;
      const work=exchange(db,config,job,stop.signal).catch(error=>{
        if(!stop.signal.aborted && !(error instanceof ObservationEnded)) console.error('Trial exchange deferred',job.run_id,job.attempt_id);
      }).finally(()=>active.delete(work));
      active.add(work);
    }
  }
  return {
    poll() {
      checking??=fill().catch(()=>console.error('Trial executor store unavailable.')).finally(()=>checking=undefined);
      return checking;
    },
    async close() {
      stop.abort();
      await checking;
      await Promise.all(active);
    },
  };
}
