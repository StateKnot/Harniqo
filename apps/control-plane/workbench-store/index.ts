import { type HarnessId } from '../../../packages/client/harness-id.ts';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely, Transaction } from 'kysely';

type Db = Kysely<unknown>;
type Tx = Transaction<unknown>;
export type Principal = { organizationId: string; principalId: string };
export type ProjectPrincipal = Principal & { projectId: string };
export type RunTarget = {
  organization_id: string;
  project_id: string;
  session_id: string;
  workspace_id: string;
  deployment_id: string;
  deployment_name: string;
  deployment_revision_id: string;
  configuration_revision_id: string;
  input_snapshot_id: string;
  budget_policy_id: string;
  execution_target_id: string;
  accepts_files: boolean;
};
type WorkbenchDeploymentTarget = Omit<RunTarget, 'workspace_id' | 'execution_target_id' | 'deployment_id' | 'deployment_name'> & {
  id: string;
  name: string;
  harness: HarnessId;
  can_submit?: boolean;
  can_stop?: boolean;
  can_upload?: boolean;
  has_previous_sessions?: boolean;
  handoff_mode?: 'managed'|'fresh'|'reserved'|'unavailable';
};
export type SubmitRun = {
  deployment_revision_id: string;
  configuration_revision_id: string;
  input_snapshot_id: string;
  budget_policy_id: string;
  prompt: string;
  required_capabilities: string[];
  handoff_source_run_id?: string;
};
export type AcceptedRun = {
  run_id: string;
  command_id: string;
  initial_state: 'accepted';
  accepted_at: string;
};
export type ReserveAndEnqueue = (
  tx: Tx,
  run: {
    scope: ProjectPrincipal;
    runId: string;
    commandId: string;
    target: RunTarget;
    request: SubmitRun;
  },
) => Promise<void>;

export class RunStoreError extends Error {
  readonly code:
    'FORBIDDEN' | 'NOT_FOUND' | 'VALIDATION_FAILED' | 'IDEMPOTENCY_CONFLICT' | 'CAPABILITY_UNSUPPORTED' | 'BUDGET_EXCEEDED' | 'QUOTA_EXCEEDED'
    | 'INTERACTION_EXPIRED' | 'CURSOR_EXPIRED' | 'ARTIFACT_NOT_READY' | 'UPLOAD_EXPIRED' | 'UPSTREAM_UNAVAILABLE'
    | 'DEPLOYMENT_DRAINING' | 'REVISION_CONFLICT' | 'CONFIGURATION_UNAVAILABLE';
  constructor(code: RunStoreError['code']) {
    super(code);
    this.code = code;
  }
}

export function inScope<T>(db: Db, principal: Principal, work: (tx: Tx) => Promise<T>): Promise<T> {
  // The comparison dispatcher already holds the candidate lock. Keep its
  // receipt, Run, budget reservation and queue job in that same transaction.
  if (db.isTransaction) return (async()=>{
    const match=await sql`SELECT 1 WHERE current_setting('app.organization_id')::uuid=${principal.organizationId}::uuid
      AND current_setting('app.principal_id')::uuid=${principal.principalId}::uuid`.execute(db);
    if(!match.rows.length) throw new RunStoreError('FORBIDDEN');
    return work(db as Tx);
  })();
  return db.transaction().execute(async (tx) => {
    await sql`SELECT
      set_config('app.organization_id', ${principal.organizationId}, true),
      set_config('app.principal_id', ${principal.principalId}, true)`.execute(tx);
    return work(tx);
  });
}

export function interactionInbox(db: Db, principal: Principal, cursor: string | null, limit: number, type: 'approval' | 'question', projectId: string | null = null) {
  const query = type === 'question' ? sql`harniqo.input_inbox` : sql`harniqo.output_inbox`;
  return inScope(db, principal, async tx => {
    const { rows } = await sql<{ item: { request: { id: string } } }>`SELECT item FROM
      ${query}(${cursor},${limit + 1},${projectId}::uuid) AS page(item)`.execute(tx);
    return { items: rows.slice(0, limit).map(row => row.item),
      ...(rows.length > limit ? { next_cursor: rows[limit - 1]!.item.request.id } : {}) };
  });
}

export async function respondInteraction(db: Db, scope: ProjectPrincipal, id: string, key: string, body: unknown, type: 'approval' | 'question') {
  const query = type === 'question' ? sql`harniqo.answer_input` : sql`harniqo.decide_output`;
  // A rejected race is auditable too. Commit the audit before mapping it to HTTP.
  const result = await inScope(db, scope, async tx => (await sql<{ result: object | RunStoreError['code'] }>`
    SELECT ${query}(${scope.projectId},${id},${key},${JSON.stringify(body)}::jsonb) AS result
  `.execute(tx)).rows[0]!.result);
  if (typeof result === 'string') throw new RunStoreError(result);
  return result;
}

const targetFields = sql`t.organization_id, t.project_id, t.session_id, t.workspace_id,
  t.deployment_id, t.deployment_name, t.deployment_revision_id, t.configuration_revision_id,
  t.input_snapshot_id, t.budget_policy_id, t.execution_target_id, t.accepts_files`;

export function listRunTargets(db: Db, principal: Principal, currentEpoch?: string, includeHistory = false, includeHandoff = false, projectId: string | null = null): Promise<readonly WorkbenchDeploymentTarget[]> {
  return inScope(db, principal, async (tx) => {
    const ready = currentEpoch ? sql`harniqo.hermes_execution_ready(t.organization_id, t.project_id, t.principal_id,
      t.execution_target_id, t.deployment_revision_id, t.workspace_id, ${currentEpoch}::uuid)` : sql`true`;
    const { rows } = await sql<WorkbenchDeploymentTarget>`
      SELECT t.deployment_id AS id, t.deployment_name AS name, t.harness,
        t.organization_id, t.project_id, t.session_id, t.deployment_revision_id,
        t.configuration_revision_id, t.input_snapshot_id, t.budget_policy_id
        ${includeHandoff ? sql`, harniqo.handoff_mode(t.session_id,${currentEpoch}::uuid) AS handoff_mode` : sql``}
        ${includeHistory ? sql`, (m.can_submit AND a.mode='accepting' AND ${ready}) AS can_submit, (m.can_read AND m.can_submit) AS can_stop,
          (m.can_submit AND a.mode='accepting' AND t.accepts_files AND ${ready}) AS can_upload,
          EXISTS (SELECT 1 FROM harniqo.run_targets prior
            WHERE (prior.organization_id, prior.project_id, prior.principal_id, prior.deployment_id) =
              (t.organization_id, t.project_id, t.principal_id, t.deployment_id)
              AND NOT prior.is_branch AND prior.session_id <> t.session_id) AS has_previous_sessions` : sql`, t.accepts_files AS can_upload`}
      FROM harniqo.run_targets t
      JOIN harniqo.deployment_admissions a USING (organization_id, project_id, deployment_id)
      JOIN harniqo.project_memberships m USING (organization_id, project_id, principal_id)
      WHERE t.organization_id = ${principal.organizationId}
        AND t.principal_id = ${principal.principalId}
        AND (${projectId}::uuid IS NULL OR t.project_id=${projectId}::uuid)
        AND t.enabled AND NOT t.is_branch AND ${includeHistory ? sql`m.can_read` : sql`m.can_submit AND a.mode='accepting' AND ${ready}`}
      ORDER BY t.deployment_name, t.deployment_id LIMIT 100`.execute(tx);
    return rows;
  });
}

export async function checkMembership(tx: Tx, scope: ProjectPrincipal, submit: boolean): Promise<void> {
  const { rows } = await sql`SELECT 1 FROM harniqo.project_memberships
    WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId}
      AND principal_id = ${scope.principalId} AND can_read AND (NOT ${submit} OR can_submit)`.execute(tx);
  if (rows.length === 0) throw new RunStoreError('FORBIDDEN');
}

async function findCommand(tx: Tx, scope: ProjectPrincipal, key: string) {
  const { rows } = await sql<AcceptedRun & { sha256: string; session_id: string }>`
    SELECT c.resource_id AS run_id, c.id AS command_id, 'accepted' AS initial_state,
      to_char(r.accepted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS accepted_at,
      c.canonical_request_sha256 AS sha256, r.session_id
    FROM harniqo.commands c
    JOIN harniqo.runs r ON (r.organization_id, r.project_id, r.principal_id, r.id) =
      (c.organization_id, c.project_id, c.principal_id, c.resource_id)
    WHERE c.organization_id = ${scope.organizationId} AND c.project_id = ${scope.projectId}
      AND c.principal_id = ${scope.principalId}
      AND c.operation = 'submit_run' AND c.idempotency_key = ${key}`.execute(tx);
  return rows[0];
}

type Rerun = {runId:string; revision:number};

export async function rerunFailed(db:Db, scope:ProjectPrincipal, source:Rerun, key:string,
  enqueue:ReserveAndEnqueue, epoch:string) {
  // Never accept prompt, target or input overrides from the retrying client.
  const original = await inScope(db,scope,async tx => {
    await checkMembership(tx,scope,true);
    const {rows} = await sql<SubmitRun & {session_id:string}>`
      SELECT session_id,deployment_revision_id,configuration_revision_id,input_snapshot_id,
        budget_policy_id,prompt,required_capabilities FROM harniqo.runs r
      WHERE to_jsonb(r)->>'history_removed_at' IS NULL AND (organization_id,project_id,principal_id,id) =
        (${scope.organizationId},${scope.projectId},${scope.principalId},${source.runId})`.execute(tx);
    if (!rows[0]) throw new RunStoreError('NOT_FOUND');
    return rows[0];
  });
  const {session_id,...request} = original;
  return acceptRun(db,scope,session_id,key,request,enqueue,epoch,source);
}

export function acceptRun(
  db: Db, scope: ProjectPrincipal, sessionId: string, key: string, request: SubmitRun,
  reserveAndEnqueue: ReserveAndEnqueue, currentEpoch?: string, source?:Rerun,
): Promise<AcceptedRun> {
  const sha256 = createHash('sha256').update(JSON.stringify([
    sessionId.toLowerCase(), request.deployment_revision_id.toLowerCase(),
    request.configuration_revision_id.toLowerCase(), request.input_snapshot_id.toLowerCase(),
    request.budget_policy_id.toLowerCase(), request.prompt, [...request.required_capabilities].sort(),
    ...(request.handoff_source_run_id ? ['handoff',request.handoff_source_run_id.toLowerCase()] : []),
    ...(source ? ['explicit_rerun',source.runId,source.revision] : []),
  ])).digest('hex');
  return inScope(db, scope, async (tx) => {
    if (currentEpoch) await sql`SELECT set_config('app.platform_epoch', ${currentEpoch}, true)`.execute(tx);
    await checkMembership(tx, scope, true);
    // Serialize requests for this exact command key. Hash collisions only make
    // unrelated transactions wait, since the command lookup uses the full key.
    const lockKey = JSON.stringify([
      scope.organizationId.toLowerCase(), scope.projectId.toLowerCase(),
      scope.principalId.toLowerCase(), 'submit_run', key,
    ]);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(tx);
    await checkMembership(tx, scope, true);
    const existing = await findCommand(tx, scope, key);
    if (existing) {
      if (existing.sha256 !== sha256) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      const { sha256: _hash, session_id: _session, ...receipt } = existing;
      return receipt;
    }
    // The insert trigger resolves the actual session, policy, file snapshot
    // and release evidence in the same transaction as queue admission.
    const { rows } = await sql<RunTarget>`
      SELECT ${targetFields} FROM harniqo.run_targets t
      WHERE t.organization_id = ${scope.organizationId} AND t.project_id = ${scope.projectId}
        AND t.principal_id = ${scope.principalId} AND t.session_id = ${sessionId} AND t.enabled
        AND t.deployment_revision_id = ${request.deployment_revision_id}
        AND t.configuration_revision_id = ${request.configuration_revision_id}
        AND t.budget_policy_id = ${request.budget_policy_id}`.execute(tx);
    const target = rows[0];
    if (!target) throw new RunStoreError('NOT_FOUND');
    const admission = await sql<{ mode: string | null }>`SELECT harniqo.lock_run_admission(
      ${scope.projectId}::uuid,${sessionId}::uuid,${target.deployment_id}::uuid) AS mode`.execute(tx);
    if (admission.rows[0]?.mode === 'draining') throw new RunStoreError('DEPLOYMENT_DRAINING');
    if (admission.rows[0]?.mode !== 'accepting') throw new RunStoreError('NOT_FOUND');
    // Serialize ordinary submissions with explicit retries before checking
    // that the failed turn is still the latest turn of this session.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${sessionId.toLowerCase()}, 1))`.execute(tx);
    if (source) {
      const allowed = await sql`SELECT 1 FROM harniqo.runs r WHERE
        (r.organization_id,r.project_id,r.principal_id,r.id,r.session_id,r.revision)=
        (${scope.organizationId},${scope.projectId},${scope.principalId},${source.runId},${sessionId},${source.revision})
        AND harniqo.run_recovery(r.id)->>'can_rerun'='true'`.execute(tx);
      if (!allowed.rows.length) throw new RunStoreError('REVISION_CONFLICT');
    }
    if (request.handoff_source_run_id) {
      await sql`SELECT set_config('app.handoff_source_run_id', ${request.handoff_source_run_id}, true)`.execute(tx);
    }
    if (target.input_snapshot_id === request.input_snapshot_id) {
      await sql`INSERT INTO harniqo.input_snapshots (organization_id,project_id,principal_id,id)
        VALUES (${scope.organizationId},${scope.projectId},${scope.principalId},${target.input_snapshot_id}) ON CONFLICT DO NOTHING`.execute(tx);
    }
    const input = await sql<{ has_files: boolean }>`SELECT EXISTS (SELECT 1 FROM harniqo.input_snapshot_files f
      WHERE (f.organization_id,f.project_id,f.principal_id,f.snapshot_id)=(s.organization_id,s.project_id,s.principal_id,s.id)) AS has_files
      FROM harniqo.input_snapshots s WHERE organization_id=${scope.organizationId} AND project_id=${scope.projectId}
        AND principal_id=${scope.principalId} AND id=${request.input_snapshot_id}`.execute(tx);
    if (!input.rows[0]) throw new RunStoreError('NOT_FOUND');
    if (input.rows[0].has_files && !target.accepts_files) throw new RunStoreError('CAPABILITY_UNSUPPORTED');
    target.input_snapshot_id = request.input_snapshot_id;
    const runId = randomUUID();
    const commandId = randomUUID();
    const acceptedAt = new Date().toISOString();
    const inserted = await sql<{ id: string }>`INSERT INTO harniqo.runs (
      organization_id, project_id, principal_id, id, session_id, workspace_id, deployment_revision_id,
      configuration_revision_id, input_snapshot_id, budget_policy_id, execution_target_id,
      required_capabilities, prompt, state, revision, last_seq, accepted_at ${source ? sql`,rerun_of` : sql``}
    ) VALUES (
      ${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${runId},
      ${target.session_id}, ${target.workspace_id}, ${target.deployment_revision_id},
      ${target.configuration_revision_id}, ${target.input_snapshot_id}, ${target.budget_policy_id},
      ${target.execution_target_id}, ${request.required_capabilities},
      ${request.prompt}, 'accepted', 1, 1, ${acceptedAt} ${source ? sql`,${source.runId}` : sql``}
    ) ON CONFLICT (session_id) WHERE ended_at IS NULL DO NOTHING
    RETURNING id`.execute(tx).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error && (error.code === 'HQ051'
        || (error.code === '23514' && 'constraint' in error && error.constraint === 'runs_required_capabilities_check'))) {
        throw new RunStoreError('CAPABILITY_UNSUPPORTED');
      }
      if (error && typeof error === 'object' && 'code' in error && error.code === 'HQ017') throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
      throw error;
    });
    if (inserted.rows.length === 0) throw new RunStoreError('QUOTA_EXCEEDED');
    await sql`INSERT INTO harniqo.commands (
      organization_id, project_id, principal_id, id, operation, idempotency_key,
      canonical_request_sha256, state, resource_id, created_at
    ) VALUES (
      ${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${commandId}, 'submit_run',
      ${key}, ${sha256}, 'accepted', ${runId}, ${acceptedAt}
    )`.execute(tx);
    await sql`INSERT INTO harniqo.run_events (
      organization_id, project_id, principal_id, event_id, run_id, seq, persisted_at, platform
    ) VALUES (
      ${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${randomUUID()}, ${runId}, 1,
      ${acceptedAt}, '{"type":"run.status_changed","payload":{"state":"accepted","run_revision":1}}'
    )`.execute(tx);
    await reserveAndEnqueue(tx, { scope, runId, commandId, target, request });
    return { run_id: runId, command_id: commandId, initial_state: 'accepted', accepted_at: acceptedAt };
  });
}

function checkStopReason(reason: string | undefined): asserts reason is string {
  if (!reason?.trim() || /[\p{Cc}\p{Cf}]/u.test(reason) || [...reason].length>240) throw new RunStoreError('VALIDATION_FAILED');
}

export async function stopProjectExecution(tx: Tx, pid: string, id: string, key: string, reason: string,
  target: {kind:'comparison'; snapshot:string; root:string} | {kind:'experiment'; snapshot:string; revision:number}) {
  checkStopReason(reason);
  await sql`SELECT harniqo.stop_project_execution(${pid},${target.kind},${id},${key},${target.snapshot},
    ${target.kind==='comparison'?target.root:null},${target.kind==='experiment'?target.revision:null},${reason})`.execute(tx);
}

export type StopRequest = {
  administrator_reason?: string;
  reason: 'user_requested' | 'administrator_requested' | 'budget_limit' | 'policy_violation';
  expected_run_revision: number;
};
export type StopReceipt = {
  run_id: string;
  command_id: string;
  state: 'stopping' | 'reconciling' | 'succeeded' | 'failed' | 'cancelled';
  stop_confirmed: boolean;
};

// A receipt acknowledges durable intent, not a native abort or stopped writer.
// The coordinator shares the Run lock for start authorization and terminal
// evidence; a committed stop prevents any new start authorization.
export function requestRunStop(
  db: Db, scope: ProjectPrincipal, runId: string, key: string, request: StopRequest,
): Promise<StopReceipt> {
  const sha256 = createHash('sha256').update(JSON.stringify([
    runId.toLowerCase(), request.reason, request.expected_run_revision,
  ])).digest('hex');
  return inScope(db, scope, async tx => {
    await checkMembership(tx, scope, true);
    // A delegated stop has its own actor-scoped ledger. The personal path stays submitter-only.
    if (request.reason === 'administrator_requested') {
      const reason=request.administrator_reason;
      checkStopReason(reason);
      const digest=createHash('sha256').update(JSON.stringify([sha256,reason])).digest('hex');
      const {rows}=await sql<{receipt:StopReceipt}>`SELECT harniqo.stop_project_run(
        ${scope.projectId},${runId},${key},${request.expected_run_revision},${reason},${digest}) AS receipt`.execute(tx);
      return rows[0]!.receipt;
    }
    if (request.reason !== 'user_requested') throw new RunStoreError('FORBIDDEN');
    const lockKey = JSON.stringify([
      scope.organizationId.toLowerCase(), scope.projectId.toLowerCase(),
      scope.principalId.toLowerCase(), 'request_stop', key,
    ]);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(tx);
    await checkMembership(tx, scope, true);
    const existing = await sql<{ command_id: string; run_id: string; sha256: string; state: StopReceipt['state'] }>`
      SELECT c.id AS command_id, r.id AS run_id, c.canonical_request_sha256 AS sha256, r.state
      FROM harniqo.commands c JOIN harniqo.runs r ON
        (r.organization_id, r.project_id, r.principal_id, r.id) =
        (c.organization_id, c.project_id, c.principal_id, c.resource_id)
      WHERE c.organization_id = ${scope.organizationId} AND c.project_id = ${scope.projectId}
        AND c.principal_id = ${scope.principalId} AND c.operation = 'request_stop'
        AND c.idempotency_key = ${key}`.execute(tx);
    const previous = existing.rows[0];
    if (previous) {
      if (previous.sha256 !== sha256) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      return { run_id: previous.run_id, command_id: previous.command_id,
        state: previous.state, stop_confirmed: previous.state === 'cancelled' };
    }
    const { rows } = await sql<{ state: string; revision: string; last_seq: string }>`
      SELECT state, revision, last_seq FROM harniqo.runs
      WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId}
        AND principal_id = ${scope.principalId} AND id = ${runId} FOR UPDATE`.execute(tx);
    const run = rows[0];
    if (!run) throw new RunStoreError('NOT_FOUND');
    await checkMembership(tx, scope, true);
    const terminal = run.state === 'succeeded' || run.state === 'failed' || run.state === 'cancelled';
    if (!terminal && Number(run.revision) !== request.expected_run_revision) {
      throw new RunStoreError('VALIDATION_FAILED');
    }
    const state = (terminal || run.state === 'reconciling' ? run.state : 'stopping') as StopReceipt['state'];
    const commandId = randomUUID();
    await sql`INSERT INTO harniqo.commands (
      organization_id, project_id, principal_id, id, operation, idempotency_key,
      canonical_request_sha256, state, resource_id, created_at
    ) VALUES (${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${commandId}, 'request_stop',
      ${key}, ${sha256}, ${terminal ? 'applied' : 'accepted'}, ${runId}, statement_timestamp())`.execute(tx);
    if (state !== run.state) {
      const revision = Number(run.revision) + 1;
      const sequence = Number(run.last_seq) + 1;
      await sql`UPDATE harniqo.runs SET state = 'stopping', revision = ${revision}, last_seq = ${sequence}
        WHERE id = ${runId}`.execute(tx);
      await sql`INSERT INTO harniqo.run_events (
        organization_id, project_id, principal_id, event_id, run_id, seq, persisted_at, platform
      ) VALUES (${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${randomUUID()}, ${runId},
        ${sequence}, statement_timestamp(), ${JSON.stringify({ type: 'run.status_changed', payload: {
          previous_state: run.state, state: 'stopping', run_revision: revision, reason: 'user_requested',
        } })}::jsonb)`.execute(tx);
    }
    return { run_id: runId.toLowerCase(), command_id: commandId, state, stop_confirmed: state === 'cancelled' };
  });
}

export function lookupRunSubmission(
  db: Db, scope: ProjectPrincipal, sessionId: string, key: string,
): Promise<AcceptedRun> {
  return inScope(db, scope, async (tx) => {
    // A former submitter may still read their own history. Replaying a POST
    // stays behind the separate submit checks in acceptRun.
    await checkMembership(tx, scope, false);
    const existing = await findCommand(tx, scope, key);
    if (!existing || existing.session_id !== sessionId.toLowerCase()) throw new RunStoreError('NOT_FOUND');
    const { sha256: _hash, session_id: _session, ...receipt } = existing;
    return receipt;
  });
}

type HistoryEntry = {
  id: string; deployment_revision_id: string; session_id?: string; accepted_at: string; state: string; prompt_preview: string;
};
type HistoryPosition = { acceptedAt: string; id: string };

export function listSessionRuns(
  db: Db, scope: ProjectPrincipal, sessionId: string, limit: number, position?: HistoryPosition, includePrevious = false,
): Promise<readonly HistoryEntry[]> {
  return inScope(db, scope, async (tx) => {
    await checkMembership(tx, scope, false);
    const { rows } = await sql<{ runs: HistoryEntry[] }>`
      SELECT COALESCE((
        SELECT jsonb_agg(to_jsonb(item) ORDER BY item.accepted_at DESC, item.id DESC) FROM (
          SELECT r.id, r.deployment_revision_id, r.state, ${includePrevious ? sql`r.session_id,` : sql``} left(r.prompt, 200) AS prompt_preview,
            to_char(r.accepted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS accepted_at
          FROM harniqo.run_targets prior
          CROSS JOIN LATERAL (
            SELECT h.id, h.session_id, h.deployment_revision_id, h.state, h.prompt, h.accepted_at
            FROM harniqo.runs h
            WHERE (h.organization_id, h.project_id, h.principal_id, h.session_id) =
              (prior.organization_id, prior.project_id, prior.principal_id, prior.session_id)
              ${position ? sql`AND (h.accepted_at, h.id) < (${position.acceptedAt}::timestamptz, ${position.id}::uuid)` : sql``}
            ORDER BY h.accepted_at DESC, h.id DESC LIMIT ${limit + 1}
          ) r
          WHERE (prior.organization_id, prior.project_id, prior.principal_id, prior.deployment_id) =
            (t.organization_id, t.project_id, t.principal_id, t.deployment_id)
            ${includePrevious ? sql`AND (prior.session_id = t.session_id OR (NOT prior.is_branch AND NOT t.is_branch))` : sql`AND prior.session_id = t.session_id`}
          ORDER BY r.accepted_at DESC, r.id DESC LIMIT ${limit + 1}
        ) item
      ), '[]'::jsonb) AS runs
      FROM harniqo.run_targets t
      WHERE t.organization_id = ${scope.organizationId} AND t.project_id = ${scope.projectId}
        AND t.principal_id = ${scope.principalId} AND t.session_id = ${sessionId}`.execute(tx);
    const row = rows[0];
    if (!row) throw new RunStoreError('NOT_FOUND');
    return row.runs;
  });
}

// The last 12 retained summaries match the live desktop window. The extra
// row distinguishes a longer history without scanning or counting all events.
const terminalActivity = sql`CASE WHEN r.ended_at IS NOT NULL THEN (
  SELECT jsonb_build_object('activity', jsonb_strip_nulls(jsonb_build_object(
    'state', harniqo.terminal_activity_state(r.id), 'pruned', r.events_pruned_through > 0,
    'has_earlier', count(*) > 12, 'tools', COALESCE(jsonb_agg(jsonb_build_object(
      'tool_call_id', t.payload->'tool_call_id', 'outcome', t.payload->'outcome', 'elapsed_ms', t.payload->'elapsed_ms'
    ) ORDER BY t.seq) FILTER (WHERE t.position <= 12), '[]'::jsonb)
  ))) FROM (
    SELECT e.seq, e.source->'payload' AS payload, row_number() OVER (ORDER BY e.seq DESC) AS position
    FROM harniqo.run_events e
    WHERE (e.organization_id,e.project_id,e.principal_id,e.run_id) = (r.organization_id,r.project_id,r.principal_id,r.id)
      AND e.source->>'type'='tool.completed' AND e.seq > r.events_pruned_through
    ORDER BY e.seq DESC LIMIT 13
  ) t
) ELSE '{}'::jsonb END`;

export function readRunSnapshot(db: Db, scope: ProjectPrincipal, runId: string,
  includePrompt = false, includeOutput = false): Promise<object> {
  return inScope(db, scope, async (tx) => {
    await checkMembership(tx, scope, false);
    await sql`SELECT set_config('app.read_run_id', ${runId}, true)`.execute(tx);
    const { rows } = await sql<{ snapshot: object }>`
      SELECT jsonb_build_object(
        'run', jsonb_strip_nulls(jsonb_build_object(
          'id', r.id, 'scope', jsonb_build_object('organization_id', r.organization_id, 'project_id', r.project_id),
          'purpose', 'interactive', 'session_id', r.session_id, 'workspace_id', r.workspace_id,
          'configuration_revision_id', r.configuration_revision_id, 'configuration_sha256', r.configuration_sha256, 'input_snapshot_id', r.input_snapshot_id,
          ${includePrompt || includeOutput ? sql`'configuration_summary', CASE WHEN r.configuration_sha256 IS NOT NULL
            THEN harniqo.run_configuration_summary(r.id) END,` : sql``}
          'deployment_revision_id', r.deployment_revision_id, 'state', r.state, 'revision', r.revision,
          'accepted_at', to_char(r.accepted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'started_at', to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'ended_at', to_char(r.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )) || jsonb_build_object('native_session', r.native_session, 'active_attempt_id', r.active_attempt_id),
        'last_seq', r.last_seq, 'events_pruned_through', r.events_pruned_through,
        'snapshot_at', to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'pending_approvals', harniqo.pending_outputs(r.id), 'pending_inputs', harniqo.pending_inputs(r.id)
      ) || CASE WHEN to_jsonb(r)->>'history_removed_at' IS NOT NULL THEN '{"history_removed":true}'::jsonb ELSE '{}'::jsonb END
      ${includePrompt ? sql`|| jsonb_build_object('prompt', r.prompt)` : sql``}
      ${includeOutput ? sql`|| CASE WHEN r.output_text IS NOT NULL THEN
        jsonb_build_object('output', jsonb_build_object('text', r.output_text, 'through_seq', r.last_seq))
        ELSE '{}'::jsonb END` : sql``}
      ${includePrompt || includeOutput ? sql`|| ${terminalActivity}
        || jsonb_strip_nulls(jsonb_build_object('execution',harniqo.run_execution_reference(r.id),
          'continuation_refusal',r.continuation_refusal,'recovery',harniqo.run_recovery(r.id)))` : sql``} AS snapshot
      FROM harniqo.runs r
      WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId}
        AND id = ${runId}`.execute(tx);
    const row = rows[0];
    if (!row) throw new RunStoreError('NOT_FOUND');
    return row.snapshot;
  });
}

export async function readRunEvents(
  db: Db, scope: ProjectPrincipal, runId: string, after = 0, limit = 100, includeNative = false,
): Promise<object> {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 256) {
    throw new RunStoreError('VALIDATION_FAILED');
  }
  return inScope(db, scope, async (tx) => {
    await checkMembership(tx, scope, false);
    await sql`SELECT set_config('app.read_run_id', ${runId}, true)`.execute(tx);
    const { rows } = await sql<{ events: (object & { seq: number })[]; events_pruned_through: number }>`
      SELECT r.events_pruned_through::float8 AS events_pruned_through, COALESCE((
        SELECT jsonb_agg(to_jsonb(e) ORDER BY e.seq) FROM (
          SELECT v.event_id, v.run_id, v.seq,
            to_char(v.persisted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS persisted_at,
            CASE WHEN v.platform->'payload'->>'state' IN ('succeeded','failed','cancelled') THEN
              jsonb_set(v.platform, '{payload}', (v.platform->'payload') ||
                jsonb_strip_nulls(jsonb_build_object('activity_state', harniqo.terminal_activity_state(r.id))))
              ELSE v.platform END AS platform, v.source${includeNative ? sql`, v.native_log` : sql``}
          FROM harniqo.run_events v
          WHERE (v.organization_id, v.project_id, v.principal_id, v.run_id) =
            (r.organization_id, r.project_id, r.principal_id, r.id) AND v.seq > ${after}
            AND ${after} >= r.events_pruned_through
          ORDER BY v.seq LIMIT ${limit + 1}
        ) e
      ), '[]'::jsonb) AS events
      FROM harniqo.runs r
      WHERE r.organization_id = ${scope.organizationId} AND r.project_id = ${scope.projectId}
        AND r.id = ${runId}`.execute(tx);
    const row = rows[0];
    if (!row) throw new RunStoreError('NOT_FOUND');
    if (after < row.events_pruned_through) throw new RunStoreError('CURSOR_EXPIRED');
    const page = row.events.slice(0, limit);
    const events = page.map((event) => Object.fromEntries(Object.entries(event).filter(([, value]) => value !== null)));
    return { run_id: runId.toLowerCase(), events, next_after: page.at(-1)?.seq ?? after, has_more: row.events.length > limit };
  });
}

export function readProjectBudget(db: Db, scope: ProjectPrincipal) {
  return inScope(db, scope, async tx => {
    await checkMembership(tx, scope, false);
    const { rows } = await sql<{ budget: object | null }>`
      SELECT harniqo.project_run_budget(${scope.projectId}::uuid) AS budget`.execute(tx);
    const budget = rows[0]?.budget;
    if (!budget) throw new RunStoreError('NOT_FOUND');
    return budget;
  });
}

export async function readRunUsage(db: Db, scope: ProjectPrincipal, runId: string, after: string | null, limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RunStoreError('VALIDATION_FAILED');
  return inScope(db, scope, async tx => {
    await checkMembership(tx, scope, false);
    await sql`SELECT set_config('app.read_run_id', ${runId}, true)`.execute(tx);
    // Every Attempt has one allocation, including those with no native model
    // receipt. Page claims first so later token reports never split an Attempt.
    type Usage = { attempt_id: string };
    const result = await sql<{ environment: Usage | null; model: Usage | null; gateway: object | null; spend: object | null }>`
      SELECT harniqo.run_spend_summary(r.id) AS spend, CASE WHEN b.run_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
          'max_requests', b.max_requests, 'max_request_tokens', b.max_request_tokens, 'max_output_tokens', b.max_output_tokens,
          'authorized_requests', b.authorized_requests, 'confirmed_responses', b.confirmed_responses,
          'max_tool_steps', b.max_tool_steps, 'authorized_tool_steps', b.authorized_tool_steps,
          'max_input_tokens', b.max_input_tokens, 'reserved_input_tokens', b.reserved_input_tokens,
          'reserved_output_tokens', b.reserved_output_tokens, 'last_denial', b.last_denial
        )) END AS gateway,
        CASE WHEN e.attempt_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
          'usage_id', e.usage_id, 'attempt_id', e.attempt_id, 'category', 'environment',
          'source', 'platform_allocation', 'precision', CASE WHEN e.duration_ms IS NULL THEN 'unknown' ELSE 'actual' END,
          'allocated_at', to_char(e.allocated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'released_at', to_char(e.released_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'duration_ms', e.duration_ms,
          'cost', CASE WHEN p.environment_per_second IS NOT NULL AND e.duration_ms IS NOT NULL
            THEN jsonb_build_object('precision','estimated','source','operator_rate_card',
              'price_version',p.price_version,'currency',p.currency,
              'environment_per_second',p.environment_per_second::text,
              'amount',trim_scale(e.duration_ms * p.environment_per_second * 0.001)::text)
            ELSE jsonb_build_object('precision','unknown') END,
          'limits', CASE WHEN e.vcpus IS NOT NULL THEN jsonb_build_object(
            'vcpus', e.vcpus, 'memory_mib', e.memory_mib, 'disk_mib', e.disk_mib) END
        )) END AS environment,
        CASE WHEN u.usage_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
          'usage_id', u.usage_id, 'attempt_id', u.attempt_id, 'source_id', u.native_run_id,
          'category', 'model', 'precision', u.precision, 'source', u.source, 'model', u.reported_model,
          'tokens', CASE WHEN u.precision = 'actual' THEN jsonb_build_object(
            'input', u.input_tokens, 'output', u.output_tokens, 'total', u.total_tokens) END,
          'cost', CASE WHEN p.model = u.served_model AND p.model = u.reported_model AND p.input_per_million IS NOT NULL
              AND u.input_tokens IS NOT NULL AND u.output_tokens IS NOT NULL
              AND (u.total_tokens IS NULL OR u.total_tokens = u.input_tokens + u.output_tokens)
            THEN jsonb_build_object('precision','estimated','source','operator_rate_card',
              'price_version',p.price_version,'currency',p.currency,
              'input_per_million',p.input_per_million::text,'output_per_million',p.output_per_million::text,
              'amount',trim_scale((u.input_tokens * p.input_per_million + u.output_tokens * p.output_per_million) * 0.000001)::text)
            ELSE jsonb_build_object('precision','unknown') END,
          'recorded_at', to_char(u.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )) END AS model
      FROM harniqo.runs r LEFT JOIN harniqo.attempt_environment_usage e
        ON (e.organization_id, e.project_id, e.principal_id, e.run_id) =
           (r.organization_id, r.project_id, r.principal_id, r.id)
        ${after ? sql`AND e.attempt_id > ${after}::uuid` : sql``}
      LEFT JOIN harniqo.run_rate_snapshots p ON p.run_id = r.id
      LEFT JOIN harniqo.run_model_budgets b ON b.run_id = r.id
      LEFT JOIN LATERAL (
        SELECT a.*, harniqo.reported_attempt_model(a.organization_id,a.project_id,a.principal_id,
          a.run_id,a.attempt_id) AS reported_model FROM harniqo.attempt_model_usage a
        WHERE (a.organization_id, a.project_id, a.principal_id, a.run_id, a.attempt_id) =
              (e.organization_id, e.project_id, e.principal_id, e.run_id, e.attempt_id)
        ORDER BY (a.precision = 'actual') DESC LIMIT 1
      ) u ON true
      WHERE (r.organization_id, r.project_id, r.id) =
        (${scope.organizationId}, ${scope.projectId}, ${runId})
      ORDER BY e.attempt_id LIMIT ${limit + 1}`.execute(tx);
    if (!result.rows.length) throw new RunStoreError('NOT_FOUND');
    const page = result.rows.slice(0, limit);
    const environments = page.flatMap(row => row.environment ?? []);
    const records = page.flatMap(row => row.model ?? []);
    const {gateway, spend} = result.rows[0]!;
    return { run_id: runId.toLowerCase(), records, ...(environments.length && { environments }), ...(gateway && { gateway }),
      ...(spend && { spend }), next_cursor: result.rows.length > limit ? environments.at(-1)!.attempt_id : null };
  });
}
