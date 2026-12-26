import {createHash} from 'node:crypto';
import {sql,type Kysely} from 'kysely';
import {observeFaults,type ExperimentDraft,experimentSummary,trialOutcome,type ExperimentProgress,type ExperimentReport,type ExperimentUsage,
  type ReportTrial} from '@harniqo/client/runtime';
import {ObjectStoreError,type ObjectStore} from '../workbench-assets/object-store.ts';
import {readArtifact} from '../workbench-assets/store.ts';
import {checkMembership,inScope,RunStoreError,type ProjectPrincipal} from './index.ts';

type Facts=Omit<ReportTrial,'archived'|'delivery'|'first'|'final'> & {
  archive_id:string|null;requires_file:boolean;digest:string|null;output_intact:boolean|null;
};
type Snapshot={draft:ExperimentDraft;transitions:Record<number,number>;progress:ExperimentProgress;usage:ExperimentUsage;items:Facts[];
  reviews:{can_review:boolean;counts:Record<number,number>}};

export async function checkDeliveryFile(store:Pick<ObjectStore,'get'>,key:string,size:number,sha:string,signal:AbortSignal):
  Promise<ReportTrial['delivery']> {
  try {
    const hash=createHash('sha256');
    let seen=0;
    for await(const bytes of await store.get(key,signal)) {
      signal.throwIfAborted();
      seen+=bytes.byteLength;
      if(seen>size) return 'unavailable';
      hash.update(bytes);
    }
    signal.throwIfAborted();
    return seen===size && hash.digest('hex')===sha?'verified':'unavailable';
  } catch(error) {
    return error instanceof ObjectStoreError && ['not_found','invalid_object'].includes(error.code)?'unavailable':'unknown';
  }
}

export async function experimentReport(db:Kysely<unknown>,scope:ProjectPrincipal,id:string,store?:ObjectStore):Promise<ExperimentReport> {
  const {projectId:pid}=scope;
  const {progress,usage,items:facts,reviews,draft,transitions}=await inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    // One statement snapshot even during live dispatch, grading and adjustments.
    const snapshot=(await sql<Snapshot>`SELECT harniqo.experiment_execution(${pid},${id}) AS progress,
      harniqo.experiment_usage(${pid},${id},0) AS usage,harniqo.report_facts(${pid},${id}) AS items,
      harniqo.trial_review_summary(${pid},${id}) AS reviews,e.manifest->'draft' AS draft,
      COALESCE((SELECT jsonb_object_agg(t.ordinal,t.seq) FROM (
        SELECT j.ordinal,min(v.seq) AS seq
        FROM jsonb_array_elements_text(e.manifest#>'{draft,injections,runner_after_start}') n(value)
        JOIN harniqo.trial_jobs j ON j.experiment_id=e.id AND j.ordinal=n.value::integer
        JOIN harniqo.runs r ON r.id=j.run_id
        JOIN harniqo.run_events v ON v.run_id=r.id AND v.seq>r.events_pruned_through
        WHERE v.platform->>'type'='run.status_changed' AND v.platform#>>'{payload,state}'='reconciling'
          AND v.platform#>>'{payload,previous_state}' IN ('running','waiting_input','waiting_approval','stopping')
          AND v.persisted_at>=r.started_at
        GROUP BY j.ordinal
        UNION ALL
        SELECT j.ordinal,min(v.seq)
        FROM jsonb_array_elements_text(e.manifest#>'{draft,injections,run_cancel}') n(value)
        JOIN harniqo.trial_jobs j ON j.experiment_id=e.id AND j.ordinal=n.value::integer
        JOIN harniqo.runs r ON r.id=j.run_id AND r.state='cancelled'
        JOIN harniqo.run_events v ON v.run_id=r.id AND v.seq>r.events_pruned_through
        WHERE v.platform->>'type'='run.status_changed' AND v.platform#>>'{payload,state}'='running'
        GROUP BY j.ordinal
      ) t),'{}'::jsonb) AS transitions
      FROM harniqo.experiment_manifests e
      WHERE (e.organization_id,e.project_id,e.author_id,e.id)=(${scope.organizationId},${pid},${scope.principalId},${id})`.execute(tx)).rows[0];
    if(!snapshot?.usage || !snapshot.items || !snapshot.progress || !snapshot.reviews) throw new RunStoreError('NOT_FOUND');
    return snapshot;
  });
  if(facts.length!==usage.planned || facts.length!==progress.items.length) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
  progress.can_review=reviews.can_review;
  const items=facts.map(({archive_id,requires_file,digest,output_intact,...row},i):ReportTrial=>{
    const status=progress.items[i]!;
    if(row.ordinal!==i+1 || status.ordinal!==row.ordinal) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
    if(reviews.counts[row.ordinal]) status.review_count=reviews.counts[row.ordinal]!;
    const archived=!!archive_id && archive_id===status.verification?.id;
    const final=trialOutcome(status,{archived,execution_ms:row.execution_ms});
    return {...row,archived,final,first:status.retry?'infrastructure_error':final,
      delivery:final!=='passed'?'not_passed':!output_intact?'unavailable':!requires_file?'verified':
        !row.artifact_id||!digest?'unavailable':'unknown'};
  });

  // No open DB transaction while streaming objects. A timeout never proves delivery.
  if(store && items.some(r=>r.delivery==='unknown')) {
    const signal=AbortSignal.timeout(12000);
    const pending=items.filter(r=>r.delivery==='unknown').values();
    const inspect=async()=>{
      for(const row of pending) {
        if(signal.aborted) return;
        const index=row.ordinal-1,status=progress.items[index]!;
        try {
          const file=await readArtifact(db,scope,row.artifact_id!);
          row.delivery=file.run_id!==status.run_id || file.attempt_id!==status.attempt_id || file.sha256!==facts[index]!.digest
            ?'unavailable':await checkDeliveryFile(store,file.object_key,file.size_bytes,file.sha256,signal);
        } catch(error) {
          if(!(error instanceof RunStoreError) || error.code!=='NOT_FOUND') throw error;
          row.delivery='unavailable';
        }
      }
    };
    await Promise.all(Array.from({length:4},inspect));
    await inScope(db,scope,tx=>checkMembership(tx,scope,false));
  }
  return {format:'harniqo.report.v1',progress,usage,items,
    ...(draft.purpose==='reliability'&&{reliability:observeFaults(draft.injections,items,progress,transitions)}),
    summary:experimentSummary(items,progress)};
}
