import type { Pool } from 'pg';
import { signBrokerLease, type InternalBrokerLease, type VmKeys } from './vm-authority.ts';
import type { ExecutionFile } from '../workbench-connector/file-protocol.ts';
import type { AssignmentIdentity } from '../workbench-execution/store.ts';

export type LeaseBinding = { platform_epoch: string; lease_generation: number };
export type Proof = { file_protocol_version?: 2; runtime_instance_id: string; configuration_sha256: string; vm_slot?: { resource_id: string; template_id: string; configuration_sha256: string } };
type Assignment = { id: string; binding: LeaseBinding; lease_expires_at: string; broker_lease?: ReturnType<typeof signBrokerLease> };
type StoredAssignment = Assignment & { _broker?: InternalBrokerLease };

function signedAssignment(value: StoredAssignment, keys: VmKeys): Assignment {
  const { _broker, ...assignment } = value;
  return _broker ? { ...assignment, broker_lease: signBrokerLease(_broker,keys) } : assignment;
}
type Terminal = {
  model_usage?: { model?: string; tokens?: {input?:number;output?:number;total?:number} };
  event_follow?: {cursor:number;source_seq:number;state:'closed'|'truncated'|'unavailable'|'limited'};
  state: 'succeeded' | 'cancelled' | 'failed'; output_text: string; native_session_id: string; native_run_id: string;
  stop_proof: { resource_identity: string; runtime_instance_id: string; attempt_id: string; writer_exited: true };
};
type Refusal = { state: 'failed'; continuation_refusal:'native_session_unavailable'; native_session_id:string; stop_proof:Terminal['stop_proof'] };
type AssignmentInput = { files?: ExecutionFile[]; prompt: string; session_id: string; input_snapshot_id: string; native_resume: boolean; assignment: AssignmentIdentity };

export async function claimAssignment(db: Pool, fingerprint: string, epoch: string, build: string, policy: string,
  requestId: string, proofs: Proof[] = [], keys: VmKeys = new Map()): Promise<Assignment | null> {
  const { rows } = await db.query<{ assignment: StoredAssignment | null }>(
    'SELECT harniqo.claim_runner_assignment($1,$2,$3,$4,$5,$6,$7) AS assignment',
    [fingerprint, epoch, build, policy, requestId, JSON.stringify(proofs), Array.from(keys.keys())]);
  const assignment = rows[0]!.assignment;
  return assignment && signedAssignment(assignment,keys);
}

async function access<T>(db: Pool, fingerprint: string, epoch: string, build: string, policy: string,
  id: string, binding: LeaseBinding, action: 'input' | 'renew' | 'complete' | 'started', result?: Terminal | NativeStart): Promise<T> {
  const { rows } = await db.query<{ result: T }>('SELECT harniqo.access_runner_assignment($1,$2,$3,$4,$5,$6,$7,$8) AS result',
    [fingerprint, epoch, build, policy, id, JSON.stringify(binding), action, result ? JSON.stringify(result) : null]);
  return rows[0]!.result;
}

export async function readAssignmentInput<T extends string | null = null>(db: Pool, fingerprint: string, epoch: string, build: string,
  policy: string, id: string, binding: LeaseBinding, fileId?: T) {
  type Reply = T extends string ? ExecutionFile & {key:string} : AssignmentInput;
  const {rows}=await db.query<{result: Reply}>('SELECT harniqo.runner_input_snapshot($1,$2,$3,$4,$5,$6,$7) AS result',
    [fingerprint,epoch,build,policy,id,JSON.stringify(binding),fileId??null]);
  return rows[0]!.result;
}
export async function renewAssignment(db: Pool, fingerprint: string, epoch: string, build: string, policy: string, id: string, binding: LeaseBinding, keys: VmKeys = new Map()) {
  return signedAssignment(await access<StoredAssignment>(db, fingerprint, epoch, build, policy, id, binding, 'renew'),keys);
}
type NativeStart = { native_run_id: string; native_session_id: string };
export function acknowledgeRunnerStart(db: Pool, fingerprint: string, epoch: string, build: string, policy: string, id: string, binding: LeaseBinding, native: NativeStart) {
  return access<{ run_id: string; native_run_id: string }>(db, fingerprint, epoch, build, policy, id, binding, 'started', native);
}
export function completeAssignment(db: Pool, fingerprint: string, epoch: string, build: string, policy: string, id: string, binding: LeaseBinding, result: Terminal | Refusal) {
  if ('continuation_refusal' in result) {
    return db.query<{receipt:{state:'failed';run_id:string}}>(
      'SELECT harniqo.refuse_runner_continuation($1,$2,$3,$4,$5,$6,$7) AS receipt',
      [fingerprint,epoch,build,policy,id,JSON.stringify(binding),JSON.stringify(result)]
    ).then(({rows})=>rows[0]!.receipt);
  }
  return access<{ state: Terminal['state']; run_id: string }>(db, fingerprint, epoch, build, policy, id, binding, 'complete', result);
}
export async function reconcileRunnerAssignments(db: Pool, epoch: string): Promise<number> {
  const { rows } = await db.query<{ count: number }>('SELECT harniqo.reconcile_runner_assignments($1) AS count', [epoch]);
  return rows[0]!.count;
}

// Pool.query resolves only after PostgreSQL has committed this single statement.
// Do not send a receipt from inside an uncommitted transaction.
export async function commitRunnerEvents(db: Pool, fingerprint: string, epoch: string, policy: string, batch: unknown) {
  const { rows } = await db.query<{receipt:unknown}>('SELECT harniqo.commit_runner_events($1,$2,$3,$4) AS receipt',
    [fingerprint,epoch,policy,JSON.stringify(batch)]);
  return rows[0]!.receipt;
}
