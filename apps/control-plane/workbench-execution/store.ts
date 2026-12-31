import type { NativeDiagnostic, RunDiagnostic } from '@harniqo/hermes-adapter';
import { nativeProgress, type NativeEventPage } from '../workbench-connector/event-protocol.ts';
import { recordAttemptModelUsage, type ModelTokens } from '../workbench-usage/index.ts';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Kysely, Transaction } from 'kysely';

export type HermesJob = {
  organizationId: string;
  projectId: string;
  principalId: string;
  runId: string;
  commandId: string;
};

export type AssignmentIdentity = HermesJob & {
  attemptId: string;
  workspaceId: string;
  executionTargetId: string;
  deploymentRevisionId: string;
  configurationRevisionId: string;
  configurationSha256?: string;
  inputSnapshotId: string;
  budgetPolicyId: string;
  runtimeInstanceId: string;
  harnessReleaseId: string;
  platformEpoch: string;
  instanceGeneration: number;
  leaseGeneration: number;
  nativeSessionId: string;
};

type State = 'accepted' | 'queued' | 'provisioning' | 'running' | 'stopping' |
  'waiting_approval' | 'waiting_input' | 'reconciling' | 'succeeded' | 'failed' | 'cancelled';
type TerminalState = 'succeeded' | 'failed' | 'cancelled';

export type Db = Kysely<unknown>;
type Tx = Transaction<unknown>;

type RunRow = {
  id: string;
  session_id: string;
  configuration_revision_id: string;
  configuration_sha256: string | null;
  input_snapshot_id: string;
  budget_policy_id: string;
  state: State;
  revision: string;
  last_seq: string;
  active_attempt_id: string | null;
  prompt: string;
  target_enabled: boolean;
  preview_limit: number;
  reserved: boolean;
  can_submit: boolean;
  stop_requested: boolean;
};
type AssignedRun = RunRow & {
  assignment: AssignmentIdentity;
  bindingLive: boolean;
  bindingCurrent: boolean;
  nativeRunId: string | null;
  nativeCursor: number;
  nativeSourceSeq: number;
  nativePreviewBytes: number;
  nativeEventState: string;
  startAuthorizedAt: Date | null;
};

export class HermesExecutionError extends Error {
  readonly code: 'invalid_job' | 'assignment_unavailable' | 'workspace_busy' | 'missing_reservation';
  constructor(code: HermesExecutionError['code']) {
    super(code);
    this.code = code;
  }
}

const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function isHermesJob(job: unknown): job is HermesJob {
  if (!job || typeof job !== 'object') return false;
  const record = job as Record<string, unknown>;
  return ['organizationId', 'projectId', 'principalId', 'runId', 'commandId'].every(name =>
    typeof record[name] === 'string' && idPattern.test(record[name]));
}

export function isTerminal(state: State): state is TerminalState {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}

async function withScope<T>(db: Db, scope: Pick<HermesJob, 'organizationId' | 'projectId' | 'principalId'>,
  work: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction().execute(async tx => {
    await sql`SELECT set_config('app.organization_id', ${scope.organizationId}, true),
      set_config('app.project_id', ${scope.projectId}, true),
      set_config('app.principal_id', ${scope.principalId}, true)`.execute(tx);
    return work(tx);
  });
}

async function lockRun(tx: Tx, job: HermesJob): Promise<RunRow> {
  // At READ COMMITTED a waiting FOR UPDATE can return the updated Run with
  // pre-wait snapshots of its commands and reservations. Read them in a new
  // statement after acquiring the lock, including stops committed while waiting.
  const locked = await sql`SELECT 1 FROM harniqo.runs
    WHERE (organization_id, project_id, principal_id, id) =
      (${job.organizationId}, ${job.projectId}, ${job.principalId}, ${job.runId})
    FOR UPDATE`.execute(tx);
  if (!locked.rows.length) throw new HermesExecutionError('assignment_unavailable');
  const { rows } = await sql<RunRow>`
    SELECT r.id, r.session_id, r.state, r.revision, r.last_seq, r.active_attempt_id, r.prompt,
      r.configuration_revision_id, r.configuration_sha256, r.input_snapshot_id, r.budget_policy_id,
      least(262144, coalesce(r.configuration_max_output_bytes / 4, 262144))::int AS preview_limit,
      (t.enabled OR t.superseded) AS target_enabled,
      EXISTS (SELECT 1 FROM harniqo.commands stop WHERE
        (stop.organization_id, stop.project_id, stop.principal_id, stop.resource_id) =
          (r.organization_id, r.project_id, r.principal_id, r.id)
        AND stop.operation = 'request_stop' AND stop.state IN ('accepted', 'applied')) AS stop_requested,
      EXISTS (SELECT 1 FROM harniqo.project_memberships m WHERE
        (m.organization_id, m.project_id, m.principal_id) = (r.organization_id, r.project_id, r.principal_id)
        AND m.can_submit) AS can_submit,
      EXISTS (SELECT 1 FROM harniqo.workbench_budget_reservations br
        WHERE br.organization_id = r.organization_id AND br.project_id = r.project_id
          AND br.principal_id = r.principal_id AND br.run_id = r.id
          AND br.budget_policy_id = r.budget_policy_id AND br.command_id = c.id
          AND br.finalized_at IS NULL) AS reserved
    FROM harniqo.runs r
    JOIN harniqo.commands c ON (c.organization_id, c.project_id, c.principal_id, c.resource_id) =
      (r.organization_id, r.project_id, r.principal_id, r.id)
    JOIN harniqo.run_targets t ON (t.organization_id, t.project_id, t.principal_id, t.session_id) =
      (r.organization_id, r.project_id, r.principal_id, r.session_id)
    WHERE (r.organization_id, r.project_id, r.principal_id, r.id, c.id) =
      (${job.organizationId}, ${job.projectId}, ${job.principalId}, ${job.runId}, ${job.commandId})
      AND c.operation = 'submit_run' AND c.state IN ('accepted', 'applied')`.execute(tx);
  const run = rows[0];
  if (!run) throw new HermesExecutionError('assignment_unavailable');
  return run;
}

const assignmentFields = sql`a.attempt_id AS "attemptId", a.workspace_id AS "workspaceId",
  a.execution_target_id AS "executionTargetId", a.deployment_revision_id AS "deploymentRevisionId",
  a.runtime_instance_id AS "runtimeInstanceId", a.harness_release_id AS "harnessReleaseId",
  a.platform_epoch AS "platformEpoch", a.instance_generation::float8 AS "instanceGeneration",
  a.lease_generation::float8 AS "leaseGeneration", a.native_session_id AS "nativeSessionId"`;

function scopedJob(job: HermesJob): HermesJob {
  const { organizationId, projectId, principalId, runId, commandId } = job;
  return { organizationId, projectId, principalId, runId, commandId };
}

async function readAttempt(tx: Tx, job: HermesJob, run: RunRow): Promise<AssignedRun> {
  type Row = Omit<AssignmentIdentity, keyof HermesJob | 'configurationRevisionId' | 'inputSnapshotId' | 'budgetPolicyId'> & {
    cursor: number; source_seq: number; preview_bytes: number; event_state: string; live: boolean; current: boolean; native_run_id: string | null; start_authorized_at: Date | null;
  };
  const { rows } = await sql<Row>`
    SELECT ${assignmentFields}, a.native_run_id, a.start_authorized_at,
      a.native_event_cursor::float8 AS cursor, a.native_event_state AS event_state,
      a.native_source_seq AS source_seq, a.native_preview_bytes AS preview_bytes,
      EXISTS (SELECT 1 FROM harniqo.hermes_execution_bindings b WHERE b.enabled AND b.ready_until > statement_timestamp()
        AND (b.organization_id, b.project_id, b.principal_id, b.execution_target_id, b.deployment_revision_id,
          b.workspace_id, b.runtime_instance_id, b.harness_release_id, b.platform_epoch, b.instance_generation) =
        (a.organization_id, a.project_id, a.principal_id, a.execution_target_id, a.deployment_revision_id,
          a.workspace_id, a.runtime_instance_id, a.harness_release_id, a.platform_epoch, a.instance_generation)) AS live,
      EXISTS (SELECT 1 FROM harniqo.hermes_execution_bindings b WHERE
        (b.organization_id, b.project_id, b.principal_id, b.execution_target_id, b.deployment_revision_id,
          b.workspace_id, b.runtime_instance_id, b.harness_release_id, b.platform_epoch, b.instance_generation) =
        (a.organization_id, a.project_id, a.principal_id, a.execution_target_id, a.deployment_revision_id,
          a.workspace_id, a.runtime_instance_id, a.harness_release_id, a.platform_epoch, a.instance_generation)) AS current
    FROM harniqo.hermes_attempts a
    WHERE a.run_id = ${job.runId} AND a.attempt_id = ${run.active_attempt_id} AND a.released_at IS NULL`.execute(tx);
  const row = rows[0];
  if (!row) throw new HermesExecutionError('assignment_unavailable');
  const { live, current, cursor, source_seq, preview_bytes, event_state, native_run_id, start_authorized_at, ...binding } = row;
  return {
    ...run,
    assignment: {
      ...scopedJob(job),
      ...binding,
      configurationRevisionId: run.configuration_revision_id,
      ...(run.configuration_sha256 ? { configurationSha256: run.configuration_sha256 } : {}),
      inputSnapshotId: run.input_snapshot_id,
      budgetPolicyId: run.budget_policy_id,
    },
    bindingLive: live && run.target_enabled && run.reserved,
    bindingCurrent: current && run.reserved,
    nativeRunId: native_run_id,
    nativeCursor: cursor,
    nativeSourceSeq: source_seq,
    nativePreviewBytes: preview_bytes,
    nativeEventState: event_state,
    startAuthorizedAt: start_authorized_at,
  };
}

function nativeSession(identity: AssignmentIdentity, recoveryKind: 'new' | 'native_resume') {
  return {
    harness_release_id: identity.harnessReleaseId,
    workspace_id: identity.workspaceId,
    runtime_instance_id: identity.runtimeInstanceId,
    instance_generation: identity.instanceGeneration,
    native_id: identity.nativeSessionId,
    recovery_kind: recoveryKind,
  };
}

async function appendEvent(tx: Tx, job: HermesJob, sequence: number, kind: 'platform' | 'source', event: object, record?: object) {
  await sql`INSERT INTO harniqo.run_events
    (organization_id, project_id, principal_id, event_id, run_id, seq, persisted_at, ${sql.ref(kind)}, native_log)
    VALUES (${job.organizationId}, ${job.projectId}, ${job.principalId}, ${randomUUID()}, ${job.runId},
      ${sequence}, statement_timestamp(), ${JSON.stringify(event)}::jsonb, ${record ? JSON.stringify(record) : null}::jsonb)`.execute(tx);
}

async function transition(tx: Tx, job: HermesJob, run: RunRow, state: State, options: {
  attemptId?: string;
  native?: ReturnType<typeof nativeSession>;
  reason?: string;
  writtenEvents?: number;
  output?: string;
} = {}) {
  const revision = Number(run.revision) + 1;
  const sequence = Number(run.last_seq) + (options.writtenEvents ?? 0) + 1;
  await sql`UPDATE harniqo.runs SET state = ${state}, revision = ${revision}, last_seq = ${sequence},
    active_attempt_id = CASE WHEN ${isTerminal(state)} THEN NULL ELSE COALESCE(${options.attemptId ?? null}, active_attempt_id) END,
    native_session = COALESCE(${options.native ? JSON.stringify(options.native) : null}::jsonb, native_session),
    started_at = CASE WHEN ${state === 'running'} THEN COALESCE(started_at, statement_timestamp()) ELSE started_at END,
    ended_at = CASE WHEN ${isTerminal(state)} THEN statement_timestamp() ELSE ended_at END,
    output_text = CASE WHEN ${isTerminal(state)} THEN ${options.output ?? ''} ELSE output_text END
    WHERE id = ${job.runId}`.execute(tx);
  await appendEvent(tx, job, sequence, 'platform', {
    type: 'run.status_changed',
    payload: {
      previous_state: run.state,
      state,
      run_revision: revision,
      ...(options.reason ? { reason: options.reason } : {}),
    },
  });
}

async function finalizeReservation(tx: Tx, job: HermesJob) {
  const finalized = await sql`UPDATE harniqo.workbench_budget_reservations SET finalized_at = statement_timestamp()
    WHERE run_id = ${job.runId} AND command_id = ${job.commandId} AND finalized_at IS NULL RETURNING run_id`.execute(tx);
  if (!finalized.rows.length) throw new HermesExecutionError('missing_reservation');
  await sql`UPDATE harniqo.commands SET state = 'applied'
    WHERE resource_id = ${job.runId} AND operation = 'request_stop' AND state = 'accepted'`.execute(tx);
}

async function cancelUnstarted(tx: Tx, job: HermesJob, run: RunRow): Promise<boolean> {
  if (!run.stop_requested) return false;
  if (run.active_attempt_id) {
    const attempt = await readAttempt(tx, job, run);
    if (attempt.startAuthorizedAt) return false;
    await sql`UPDATE harniqo.hermes_attempts SET released_at = statement_timestamp()
      WHERE run_id = ${job.runId} AND attempt_id = ${run.active_attempt_id}`.execute(tx);
  }
  // authorizeStart takes this same Run lock and requires provisioning. Committing
  // a terminal Run here fences every pending dispatch before releasing its writer.
  await transition(tx, job, run, 'cancelled', { reason: 'cancelled_before_native_start' });
  await finalizeReservation(tx, job);
  return true;
}

export function cancelUnstartedAssignment(db: Db, job: HermesJob): Promise<boolean> {
  return withScope(db, job, async tx => {
    const run = await lockRun(tx, job);
    return isTerminal(run.state) || cancelUnstarted(tx, job, run);
  });
}

export async function assignHermesJob(db: Db, job: unknown): Promise<'assigned' | 'waiting' | 'terminal'> {
  if (!isHermesJob(job)) throw new HermesExecutionError('invalid_job');
  return withScope(db, job, async tx => {
    const run = await lockRun(tx, job);
    if (isTerminal(run.state)) return 'terminal';
    if (await cancelUnstarted(tx, job, run)) return 'terminal';
    if (run.active_attempt_id) {
      await readAttempt(tx, job, run);
      return 'assigned';
    }
    if (!run.reserved) throw new HermesExecutionError('missing_reservation');
    if (run.state !== 'accepted' || !run.target_enabled) throw new HermesExecutionError('assignment_unavailable');
    if (!run.can_submit) {
      await transition(tx, job, run, 'failed', { reason: 'project_submission_revoked' });
      await finalizeReservation(tx, job);
      return 'terminal';
    }
    // Harbor issuance holds the same Run lock. Until then harbor_first
    // suppresses INSERT, which would look like a workspace conflict.
    const gate = await sql<{ waiting: boolean }>`SELECT harniqo.worker_waiting_for_harbor(${job.runId}) AS waiting`.execute(tx);
    if (gate.rows[0]?.waiting) return 'waiting';
    const attemptId = randomUUID();
    const result = await sql<{ attempt_id: string }>`
      INSERT INTO harniqo.hermes_attempts (organization_id, project_id, principal_id, run_id, attempt_id,
        workspace_id, execution_target_id, deployment_revision_id, runtime_instance_id, harness_release_id,
        platform_epoch, instance_generation, native_session_id)
      SELECT r.organization_id, r.project_id, r.principal_id, r.id, ${attemptId}, b.workspace_id,
        b.execution_target_id, b.deployment_revision_id, b.runtime_instance_id, b.harness_release_id,
        b.platform_epoch, b.instance_generation,
        CASE t.harness WHEN 'octop' THEN 'octop:' || t.octop_thread_id
          WHEN 'opencode' THEN t.opencode_session_id
          WHEN 'openclaw' THEN 'agent:main:harniqo-' || r.session_id::text
          WHEN 'hermes' THEN 'harniqo_' || r.session_id::text
          ELSE 'plugin:' || r.session_id::text END
      FROM harniqo.runs r JOIN harniqo.run_targets t USING(organization_id,project_id,principal_id,session_id)
      JOIN harniqo.hermes_execution_bindings b ON
        (b.organization_id, b.project_id, b.principal_id, b.execution_target_id, b.deployment_revision_id, b.workspace_id) =
        (r.organization_id, r.project_id, r.principal_id, r.execution_target_id, r.deployment_revision_id, r.workspace_id)
      WHERE r.id = ${job.runId} AND b.enabled AND b.ready_until > statement_timestamp()
      ON CONFLICT (workspace_id) WHERE released_at IS NULL DO NOTHING RETURNING attempt_id`.execute(tx);
    if (!result.rows[0]) {
      const { rows } = await sql`SELECT 1 FROM harniqo.runs r
        JOIN harniqo.hermes_execution_bindings b ON
          (b.organization_id, b.project_id, b.principal_id, b.execution_target_id, b.deployment_revision_id, b.workspace_id) =
          (r.organization_id, r.project_id, r.principal_id, r.execution_target_id, r.deployment_revision_id, r.workspace_id)
        WHERE r.id = ${job.runId} AND b.enabled AND b.ready_until > statement_timestamp()`.execute(tx);
      throw new HermesExecutionError(rows.length ? 'workspace_busy' : 'assignment_unavailable');
    }
    await transition(tx, job, run, 'queued', { attemptId:result.rows[0].attempt_id });
    return 'assigned';
  });
}

export async function listHermesAssignments(db: Db,
  scope: Pick<HermesJob, 'organizationId' | 'projectId' | 'principalId'>): Promise<readonly HermesJob[]> {
  return withScope(db, scope, async tx => {
    const { rows } = await sql<HermesJob>`SELECT r.organization_id AS "organizationId",
      r.project_id AS "projectId", r.principal_id AS "principalId", r.id AS "runId", c.id AS "commandId"
      FROM harniqo.runs r
      JOIN harniqo.commands c ON (c.organization_id, c.project_id, c.principal_id, c.resource_id) =
        (r.organization_id, r.project_id, r.principal_id, r.id)
      JOIN harniqo.hermes_attempts a ON (a.organization_id, a.project_id, a.principal_id, a.run_id, a.attempt_id) =
        (r.organization_id, r.project_id, r.principal_id, r.id, r.active_attempt_id)
      WHERE a.released_at IS NULL AND c.operation = 'submit_run' AND c.state IN ('accepted', 'applied')
        AND r.state IN ('queued', 'provisioning', 'running', 'waiting_approval', 'waiting_input', 'stopping', 'reconciling')
      ORDER BY r.accepted_at, r.id LIMIT 100`.execute(tx);
    return rows;
  });
}

export function readAssignedRun(db: Db, job: HermesJob): Promise<AssignedRun | undefined> {
  return withScope(db, job, async tx => {
    const run = await lockRun(tx, job);
    if (isTerminal(run.state)) return;
    return readAttempt(tx, job, run);
  });
}

async function resolvedSession(tx: Tx, job: HermesJob, run: AssignedRun) {
  const { rows } = await sql<{ native_session: ReturnType<typeof nativeSession> }>`
    SELECT native_session FROM harniqo.runs WHERE session_id = ${run.session_id}
    AND id <> ${job.runId} AND native_session IS NOT NULL ORDER BY accepted_at DESC, id DESC LIMIT 1`.execute(tx);
  const previous = rows[0]?.native_session;
  const session = nativeSession(run.assignment, previous ? 'native_resume' : 'new');
  if (previous && (previous.native_id !== session.native_id || previous.harness_release_id !== session.harness_release_id ||
    previous.workspace_id !== session.workspace_id || previous.runtime_instance_id !== session.runtime_instance_id ||
    previous.instance_generation !== session.instance_generation)) return;
  return session;
}

async function refuseResume(tx: Tx, job: HermesJob, run: RunRow, reason: 'native_session_unavailable' | 'native_session_binding_changed') {
  // The Run lock also serializes authorizeStart. Never release a possible writer.
  const released = await sql`UPDATE harniqo.hermes_attempts SET released_at=statement_timestamp()
    WHERE run_id=${job.runId} AND attempt_id=${run.active_attempt_id} AND released_at IS NULL
      AND start_authorized_at IS NULL AND native_run_id IS NULL RETURNING attempt_id`.execute(tx);
  if (!released.rows.length) throw new HermesExecutionError('assignment_unavailable');
  await transition(tx,job,run,'failed',{ reason });
  await sql`UPDATE harniqo.runs SET continuation_refusal=${reason} WHERE id=${job.runId}`.execute(tx);
  await finalizeReservation(tx,job);
}

// Only a scoped connector retirement receipt may take this path, including
// after a lost response to attach/start. Never release a recorded native Run.
export function recordRetiredRefusal(db:Db,job:HermesJob,attemptId:string,reason:NativeDiagnostic) {
  return withScope(db,job,async tx=>{
    const run=await lockRun(tx,job);
    if (isTerminal(run.state)) return true;
    if (run.active_attempt_id!==attemptId || !['provisioning','stopping','reconciling'].includes(run.state)) return false;
    const attempt=await readAttempt(tx,job,run);
    if (!attempt.bindingCurrent || attempt.nativeRunId) return false;
    const released=await sql`UPDATE harniqo.hermes_attempts a SET released_at=statement_timestamp()
      FROM harniqo.run_targets t WHERE a.run_id=${job.runId} AND a.attempt_id=${attemptId} AND a.released_at IS NULL
        AND a.native_run_id IS NULL AND ((t.harness='opencode' AND t.opencode_session_id=a.native_session_id)
          OR (t.harness='octop' AND 'octop:' || t.octop_thread_id=a.native_session_id))
        AND (a.organization_id,a.project_id,a.principal_id,a.workspace_id)=(t.organization_id,t.project_id,t.principal_id,t.workspace_id)
      RETURNING a.attempt_id`.execute(tx);
    if (released.rows.length!==1) return false;
    await transition(tx,job,run,run.stop_requested?'cancelled':'failed',{reason});
    await finalizeReservation(tx,job);
    return true;
  });
}

export function refuseMissingSession(db: Db, job: HermesJob, attemptId: string) {
  return withScope(db,job,async tx=>{
    const run = await lockRun(tx,job);
    if (isTerminal(run.state) || await cancelUnstarted(tx,job,run)) return true;
    if (run.active_attempt_id !== attemptId || run.state !== 'provisioning') return false;
    const attempt = await readAttempt(tx,job,run);
    if (attempt.startAuthorizedAt || attempt.nativeRunId || !attempt.bindingCurrent) return false;
    await refuseResume(tx,job,run,'native_session_unavailable');
    return true;
  });
}

export function beginProvisioning(db: Db, job: HermesJob, attemptId: string):
  Promise<'new' | 'native_resume' | 'terminal' | undefined> {
  return withScope(db, job, async tx => {
    const run = await lockRun(tx, job);
    if (run.active_attempt_id !== attemptId || !['queued', 'provisioning'].includes(run.state)) return;
    const attempt = await readAttempt(tx, job, run);
    if (!attempt.bindingLive || attempt.startAuthorizedAt) return;
    if (!run.can_submit) {
      await transition(tx, job, run, 'failed', { reason: 'project_submission_revoked' });
      await sql`UPDATE harniqo.hermes_attempts SET released_at = statement_timestamp()
        WHERE run_id = ${job.runId} AND attempt_id = ${attemptId}`.execute(tx);
      await finalizeReservation(tx, job);
      return 'terminal';
    }
    const session = await resolvedSession(tx, job, attempt);
    if (!session) {
      await refuseResume(tx,job,run,'native_session_binding_changed');
      return 'terminal';
    }
    if (run.state === 'queued') await transition(tx, job, run, 'provisioning');
    return session.recovery_kind;
  });
}

export function authorizeStart(db: Db, job: HermesJob, attemptId: string): Promise<boolean> {
  return withScope(db, job, async tx => {
    const run = await lockRun(tx, job);
    if (run.state !== 'provisioning' || run.active_attempt_id !== attemptId) return false;
    const attempt = await readAttempt(tx, job, run);
    if (!attempt.bindingLive || attempt.startAuthorizedAt || !run.can_submit) return false;
    const session = await resolvedSession(tx, job, attempt);
    if (!session) return false;
    await sql`UPDATE harniqo.hermes_attempts SET start_authorized_at = statement_timestamp()
      WHERE run_id = ${job.runId} AND attempt_id = ${attemptId}`.execute(tx);
    await sql`UPDATE harniqo.runs SET native_session = ${JSON.stringify(session)}::jsonb
      WHERE id = ${job.runId}`.execute(tx);
    return true;
  });
}

export function recordStarted(db: Db, job: HermesJob, attemptId: string, nativeRunId: string): Promise<boolean> {
  return withScope(db, job, async tx => {
    const run = await lockRun(tx, job);
    if (run.active_attempt_id !== attemptId || !['provisioning', 'running', 'stopping', 'reconciling'].includes(run.state)) return false;
    const attempt = await readAttempt(tx, job, run);
    if (!attempt.bindingCurrent) return false;
    if (!attempt.startAuthorizedAt || (attempt.nativeRunId && attempt.nativeRunId !== nativeRunId)) {
      throw new HermesExecutionError('assignment_unavailable');
    }
    if (attempt.nativeRunId === nativeRunId) return true;
    await sql`UPDATE harniqo.hermes_attempts SET native_run_id = ${nativeRunId}
      WHERE run_id = ${job.runId} AND attempt_id = ${attemptId}`.execute(tx);
    if (run.stop_requested) return true;
    if (attempt.bindingLive) await transition(tx, job, run, 'running');
    else if (run.state === 'provisioning') {
      await transition(tx, job, run, 'reconciling', { reason: 'execution_binding_unavailable' });
    }
    return true;
  });
}

type QuestionDispatch = { promptId: string; generation: number; commandId: string; answer: string | string[]; expiresAtMs: number };
export function syncQuestion(db: Db, identity: AssignmentIdentity, nativeRunId: string,
  prompt?: import('@harniqo/hermes-adapter').HermesQuestion, received?: string) {
  return withScope(db, identity, async tx => (await sql<{ dispatch: QuestionDispatch | null }>`
    SELECT harniqo.worker_question(${identity.runId},${identity.attemptId},${nativeRunId},
      ${prompt ? JSON.stringify(prompt) : null}::jsonb,${received ?? null}) AS dispatch`.execute(tx)).rows[0]!.dispatch);
}

type ApprovalDispatch = { decision: 'allow' | 'deny'; expiresAtMs: number; commandId: string };
export function syncApproval(db: Db, identity: AssignmentIdentity, nativeRunId: string,
  prompt?: import('@harniqo/hermes-adapter').HermesApproval, received?: string) {
  return withScope(db, identity, async tx => (await sql<{ dispatch: ApprovalDispatch | null }>`
    SELECT harniqo.worker_output(${identity.runId},${identity.attemptId},${nativeRunId},
      ${prompt ? JSON.stringify(prompt) : null}::jsonb,${received ?? null}) AS dispatch`.execute(tx)).rows[0]!.dispatch);
}

export function markReconciling(db: Db, job: HermesJob, attemptId: string, reason: string): Promise<void> {
  return withScope(db, job, async tx => {
    const run = await lockRun(tx, job);
    if (run.active_attempt_id === attemptId && ['provisioning', 'running', 'waiting_approval', 'waiting_input', 'stopping'].includes(run.state)) {
      await transition(tx, job, run, 'reconciling', { reason });
    }
  });
}

function eventSource(identity: AssignmentIdentity) {
  return {
    contract_version: '0.1.0',
    scope: { organization_id: identity.organizationId, project_id: identity.projectId },
    run_id: identity.runId,
    attempt_id: identity.attemptId,
    runtime_instance_id: identity.runtimeInstanceId,
    binding: { platform_epoch: identity.platformEpoch, lease_generation: identity.leaseGeneration },
    stream_id: identity.attemptId,
    observed_at: new Date().toISOString(),
  };
}

// The native cursor counts every frame, including private/unsupported events.
// The SourceEvent sequence counts only published DTOs. Advance them in the
// same transaction as the Run sequence so a competing poll cannot double-emit.
export function recordNativeEvents(db: Db, job: HermesJob, attemptId: string, nativeRunId: string,
  after: number, page: NativeEventPage): Promise<'more' | 'done'> {
  return withScope(db, job, async tx => {
    const run = await lockRun(tx, job);
    if (isTerminal(run.state) || run.active_attempt_id !== attemptId) return 'done';
    const attempt = await readAttempt(tx, job, run);
    if (!attempt.bindingCurrent || attempt.nativeRunId !== nativeRunId
      || ['truncated', 'closed', 'limited'].includes(attempt.nativeEventState)) return 'done';
    if (attempt.nativeCursor !== after) return 'more';
    let cursor = after;
    let sourceSeq = attempt.nativeSourceSeq;
    let previewBytes = attempt.nativePreviewBytes;
    let state = page.state === 'more' || page.state === 'idle' ? 'following' : page.state;
    const source = eventSource(attempt.assignment);
    for (const item of page.events) {
      if (item.seq !== cursor + 1) throw new Error('native_event_sequence_mismatch');
      // Stop at the last accounted-for event. The verified terminal output
      // remains independently readable even when the live preview hits a cap.
      const bytes = item.text === undefined ? 0 : Buffer.byteLength(item.text);
      if (item.seq >= 32768 || sourceSeq >= 4096 || previewBytes + bytes > run.preview_limit) {
        state = 'limited';
        break;
      }
      cursor = item.seq;
      const event = nativeProgress(item, attemptId);
      if (!event) continue;
      previewBytes += bytes;
      sourceSeq++;
      await appendEvent(tx, job, Number(run.last_seq) + sourceSeq - attempt.nativeSourceSeq, 'source',
        { ...source, source_seq: sourceSeq, ...event }, item.record);
    }
    if (sourceSeq > attempt.nativeSourceSeq) {
      await sql`UPDATE harniqo.runs SET last_seq = ${Number(run.last_seq) + sourceSeq - attempt.nativeSourceSeq}
        WHERE id = ${job.runId}`.execute(tx);
    }
    if (cursor !== after || state !== attempt.nativeEventState) {
      await sql`UPDATE harniqo.hermes_attempts SET native_event_cursor = ${cursor}, native_source_seq = ${sourceSeq},
        native_preview_bytes = ${previewBytes}, native_event_state = ${state}
        WHERE run_id = ${job.runId} AND attempt_id = ${attemptId}`.execute(tx);
    }
    return page.state === 'more' && state === 'following' ? 'more' : 'done';
  });
}

export type ConfirmedResult = {
  nativeRunId: string;
  writerExited: true;
  state: 'succeeded' | 'failed' | 'cancelled';
  diagnostic?: RunDiagnostic;
  reply?: string;
  servedModel?: string;
  usageModel?: string;
  tokens?: ModelTokens;
};

export function recordTerminal(db: Db, job: HermesJob, attemptId: string, result: ConfirmedResult): Promise<boolean> {
  return withScope(db, job, async tx => {
    const run = await lockRun(tx, job);
    if (isTerminal(run.state)) return true;
    if (run.active_attempt_id !== attemptId || !['running', 'stopping', 'reconciling'].includes(run.state)) return false;
    const attempt = await readAttempt(tx, job, run);
    // Health governs new execution, not publication of the same stopped
    // writer's durable result. Current identity/fencing and reservation remain
    // mandatory even when the target is disabled or its grant has expired.
    if (!attempt.bindingCurrent || result.writerExited !== true
      || attempt.nativeRunId !== result.nativeRunId || (result.state === 'cancelled' && !run.stop_requested)) return false;
    const identity = attempt.assignment;
    const source = eventSource(identity);
    let count = 0;
    if (result.reply) {
      const blockId = randomUUID();
      const parts = result.reply.match(/[\s\S]{1,16000}/gu) ?? [];
      for (const text of parts) {
        await appendEvent(tx, job, Number(run.last_seq) + ++count, 'source', {
          ...source, source_seq: attempt.nativeSourceSeq + count, type: 'text.delta', payload: { block_id: blockId, text },
        });
      }
    }
    await appendEvent(tx, job, Number(run.last_seq) + ++count, 'source', {
      ...source, source_seq: attempt.nativeSourceSeq + count, type: 'attempt.result_observed',
      payload: { outcome: result.state === 'succeeded' ? 'completed' : result.state === 'cancelled' ? 'aborted' : 'failed' },
    });
    const usageModel = result.usageModel ?? result.servedModel;
    await recordAttemptModelUsage(tx, { ...job, attemptId }, { nativeRunId: result.nativeRunId,
      ...(usageModel ? { servedModel: usageModel } : {}), ...(result.tokens ? { tokens: result.tokens } : {}) });
    await transition(tx, job, run, result.state, { writtenEvents: count, output: result.reply ?? '',
      ...(result.state==='failed' && result.diagnostic?{reason:result.diagnostic}:{}) });
    await sql`UPDATE harniqo.hermes_attempts SET released_at = statement_timestamp(),
      served_model = ${result.servedModel ?? null} WHERE run_id = ${job.runId} AND attempt_id = ${attemptId}`.execute(tx);
    await finalizeReservation(tx, job);
    return true;
  });
}
