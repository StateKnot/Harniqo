import { sql, type Kysely } from 'kysely';
import { requireAssetOwner, sweepSite } from './lifecycle.ts';
import { type ObjectStore, ObjectStoreError } from './object-store.ts';
import { verifyObject, recoverableObjectFailure } from './store.ts';

type DB = Kysely<unknown>;

// Publication is atomic with the authoritative reference. Never inspect an
// in-flight PUT, superseded upload, or an object already marked for removal.
const published = sql`o.state='registered' AND o.published_at IS NOT NULL AND (
  EXISTS (SELECT FROM harniqo.workbench_uploads u WHERE u.object_key=o.object_key AND u.state='ready')
  OR EXISTS (SELECT FROM harniqo.workbench_artifacts a WHERE a.object_key=o.object_key))`;

async function inspect(db: DB, store: ObjectStore) {
  const due = await sql<{id:string;object_key:string;size_bytes:number;sha256:string}>`
    SELECT o.id,o.object_key,o.size_bytes::integer,o.sha256 FROM harniqo.workbench_objects o
    LEFT JOIN harniqo.object_inspections i ON i.object_id=o.id
    WHERE ${published} AND (i.checked_at IS NULL OR i.checked_at<=statement_timestamp()-
        CASE WHEN i.unavailable OR i.observation<>'verified' THEN interval '5 minutes' ELSE interval '24 hours' END)
    ORDER BY COALESCE(i.checked_at,o.published_at),o.id LIMIT 25`.execute(db);
  let checked=0;
  const until=performance.now()+25_000;
  for (const item of due.rows) {
    const remaining=Math.floor(until-performance.now());
    if (remaining<1000) break;
    let result: 'verified'|'missing'|'corrupt'|null='verified';
    try {
      await verifyObject(store,item.object_key,item,AbortSignal.timeout(Math.min(15_000,remaining)),async()=>{});
    } catch (error) {
      result=recoverableObjectFailure(error) ? (error instanceof ObjectStoreError ? 'missing' : 'corrupt') : null;
    }
    // A timeout must not clear a previously confirmed integrity failure.
    await sql`INSERT INTO harniqo.object_inspections AS previous (object_id,unavailable,observation)
      SELECT o.id,${result===null},${result}::text FROM harniqo.workbench_objects o WHERE o.id=${item.id} AND ${published}
      ON CONFLICT(object_id) DO UPDATE SET checked_at=excluded.checked_at,unavailable=excluded.unavailable,
        observation=COALESCE(excluded.observation,previous.observation)`.execute(db);
    checked++;
  }
  return checked;
}

async function snapshot(db: DB) {
  const {rows}=await sql<Record<string,number>>`
    WITH live AS (SELECT id,state,active_attempt_id,accepted_at,runner_route_id FROM harniqo.runs WHERE ended_at IS NULL),
    pending AS (SELECT a.*,reg.heartbeat_until,reg.revoked_at FROM harniqo.runner_assignments a
      JOIN harniqo.runner_registrations reg USING(runner_id) WHERE a.terminal_result IS NULL),
    due AS MATERIALIZED (
      SELECT DISTINCT experiment_id FROM harniqo.trial_jobs j
      WHERE j.run_id IS NULL AND j.issue IS NULL AND j.ready_at<=statement_timestamp()
      AND (SELECT body->>'action' FROM harniqo.experiment_commands WHERE experiment_id=j.experiment_id
          ORDER BY revision DESC LIMIT 1) IN ('start','resume')
    ), capacity AS MATERIALIZED (
      SELECT d.experiment_id,c.candidate,c.waiting,harniqo.trial_full(d.experiment_id) AS full_pool
      FROM due d CROSS JOIN LATERAL harniqo.trial_capacity(d.experiment_id) c
    ), assets AS (
      SELECT o.published_at,i.checked_at,i.observation,i.unavailable FROM harniqo.workbench_objects o
      LEFT JOIN harniqo.object_inspections i ON i.object_id=o.id WHERE ${published}
    )
    SELECT
      (SELECT count(*)::int FROM live WHERE state IN ('accepted','queued')) AS queued,
      (SELECT COALESCE(max(greatest(0,extract(epoch FROM statement_timestamp()-accepted_at))),0)::int
        FROM live WHERE state IN ('accepted','queued')) AS queue_seconds,
      (SELECT count(*)::int FROM capacity c JOIN harniqo.trials t USING(experiment_id,candidate)
        JOIN harniqo.trial_jobs j USING(experiment_id,ordinal)
        WHERE j.run_id IS NULL AND j.issue IS NULL AND j.ready_at<=statement_timestamp()
          AND (c.waiting IS NOT NULL OR (c.full_pool AND j.session_id IS NULL AND j.claim IS NULL))) AS capacity_wait,
      (SELECT COALESCE(sum(capacity),0)::int FROM harniqo.runner_registrations WHERE revoked_at IS NULL
        AND certificate_expires_at>statement_timestamp() AND heartbeat_until>statement_timestamp()) AS online_capacity,
      (SELECT count(*)::int FROM live WHERE state='reconciling') AS reconciling,
      (SELECT count(*)::int FROM harniqo.hermes_attempts WHERE released_at IS NULL) AS writers,
      (SELECT count(*)::int FROM harniqo.hermes_attempts WHERE retry_of IS NOT NULL AND released_at IS NULL) AS retries,
      (SELECT count(*)::int FROM harniqo.hermes_attempts h LEFT JOIN live l ON l.id=h.run_id
        WHERE h.released_at IS NULL AND l.active_attempt_id IS DISTINCT FROM h.attempt_id) AS unmatched_writers,
      -- Direct Workers have no runner_assignments row. Check the same binding as readAttempt.
      (SELECT count(*)::int FROM live l JOIN harniqo.hermes_attempts h
        ON h.run_id=l.id AND h.attempt_id=l.active_attempt_id
        WHERE l.runner_route_id IS NULL AND h.released_at IS NULL AND NOT EXISTS (
          SELECT FROM harniqo.hermes_execution_bindings b WHERE b.enabled AND b.ready_until>statement_timestamp()
            AND (b.organization_id,b.project_id,b.principal_id,b.execution_target_id,b.deployment_revision_id,
              b.workspace_id,b.runtime_instance_id,b.harness_release_id,b.platform_epoch,b.instance_generation)=
              (h.organization_id,h.project_id,h.principal_id,h.execution_target_id,h.deployment_revision_id,
              h.workspace_id,h.runtime_instance_id,h.harness_release_id,h.platform_epoch,h.instance_generation)
        )) AS direct_binding_unavailable,
      (SELECT count(*)::int FROM pending WHERE heartbeat_until IS NULL OR heartbeat_until<=statement_timestamp()
        OR revoked_at IS NOT NULL OR expires_at<=statement_timestamp()) AS lost_assignments,
      (SELECT count(*)::int FROM pending WHERE vm_launch IS NOT NULL AND vm_stop IS NULL) AS vm_open,
      (SELECT count(*)::int FROM pending p JOIN live l ON l.id=p.run_id WHERE p.vm_launch IS NOT NULL AND p.vm_stop IS NULL
        AND (p.expires_at<=statement_timestamp() OR l.state IN ('stopping','reconciling'))) AS vm_stop_pending,
      (SELECT count(*)::int FROM harniqo.verification_leases WHERE finished_at IS NULL AND expires_at<=statement_timestamp()) AS grading_stop_pending,
      (SELECT count(*)::int FROM harniqo.workspace_model_requests WHERE response_at IS NULL
        AND authorized_at<=statement_timestamp()-interval '5 minutes') AS model_pending,
      (SELECT count(*)::int FROM harniqo.run_spend_holds h WHERE h.state='released'
        AND EXISTS(SELECT FROM harniqo.hermes_attempts a WHERE a.run_id=h.run_id)) AS released_after_attempt,
      (SELECT count(*)::int FROM harniqo.workbench_budget_reservations WHERE finalized_at IS NULL) AS reserved,
      (SELECT count(*)::int FROM harniqo.run_spend_holds WHERE state='awaiting_bill') AS billing_pending,
      (SELECT count(*)::int FROM harniqo.verification_spend_holds WHERE state='awaiting_bill') AS grading_pending,
      (SELECT count(*)::int FROM assets WHERE observation='missing') AS missing,
      (SELECT count(*)::int FROM assets WHERE observation='corrupt') AS corrupt,
      (SELECT count(*)::int FROM assets WHERE unavailable) AS unavailable,
      (SELECT count(*)::int FROM assets WHERE COALESCE(checked_at,published_at)<statement_timestamp()-interval '25 hours') AS overdue,
      (SELECT count(*)::int FROM harniqo.workbench_objects WHERE state='deleting') AS deletion_pending
  `.execute(db);
  return rows[0]!;
}

// One physical connection for the entire cycle, no transaction across S3.
export async function operate(db: DB, store: ObjectStore, apply: boolean, expireTraces=false, expireFiles=false,
  content:{history:boolean;audit:boolean;reports?:boolean}={history:false,audit:false}) {
  return db.connection().execute(async conn=>{
    await conn.transaction().execute(requireAssetOwner);
    const lock=sql`hashtextextended('harniqo-site-maintenance',0)`;
    const acquired=await sql<{ok:boolean}>`SELECT pg_try_advisory_lock(${lock}) AS ok`.execute(conn);
    if (!acquired.rows[0]?.ok) throw Error('maintenance_busy');
    try {
      const checked=await inspect(conn,store);
      const reportsEnabled=apply&&content.reports===true;
      const reports=(await sql<{n:number}>`SELECT harniqo.expire_reports(${reportsEnabled}) AS n`.execute(conn)).rows[0]!.n;
      const filesEnabled=apply&&expireFiles;
      const files=await sql<{n:number}>`SELECT harniqo.expire_files(${filesEnabled}) AS n`.execute(conn);
      const gc=await sweepSite(conn,store,apply);
      const clear=apply&&expireTraces;
      const {rows}=await sql<{n:number}>`SELECT harniqo.expire_traces(${clear}) AS n`.execute(conn);
      const historyEnabled=apply&&content.history;
      const auditEnabled=apply&&content.audit;
      const totals=await sql<{history:number;audit:number}>`SELECT
        harniqo.expire_content('history',${historyEnabled}) AS history,
        harniqo.expire_content('audit',${auditEnabled}) AS audit`.execute(conn);
      const {history,audit}=totals.rows[0]!;
      return {...await snapshot(conn), checked, trace_enabled:Number(clear),
        reports_enabled:Number(reportsEnabled),reports_candidates:reports,reports_deleted:reportsEnabled?reports:0,
        history_enabled:Number(historyEnabled),history_candidates:history,history_deleted:historyEnabled?history:0,
        audit_enabled:Number(auditEnabled),audit_candidates:audit,audit_deleted:auditEnabled?audit:0,
        file_retention_enabled:Number(filesEnabled),file_candidates:files.rows[0]!.n,file_detached:filesEnabled?files.rows[0]!.n:0,
        trace_candidates:rows[0]!.n, trace_deleted:clear?rows[0]!.n:0, apply:Number(apply), expired:gc.expiredUploads,
        candidates:gc.eligibleObjects, deleted:gc.deletedObjects, failed_deletes:gc.failedDeletes, backlog:Number(gc.hasMore)};
    } finally {
      await sql`SELECT pg_advisory_unlock(${lock})`.execute(conn);
    }
  });
}
