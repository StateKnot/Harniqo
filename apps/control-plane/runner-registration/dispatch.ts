import type { Pool } from 'pg';
import type { AssignmentIdentity } from '../workbench-execution/store.ts';

export type LeaseBinding = { platform_epoch: string; lease_generation: number };
type Proof = { runtime_instance_id: string; configuration_sha256: string };
type Assignment = { id: string; binding: LeaseBinding; lease_expires_at: string };
type Terminal = {
  state: 'succeeded' | 'cancelled' | 'failed'; output_text: string; native_session_id: string; native_run_id: string;
  stop_proof: { resource_identity: string; runtime_instance_id: string; attempt_id: string; writer_exited: true };
};
type AssignmentInput = { prompt: string; session_id: string; input_snapshot_id: string; native_resume: boolean; assignment: AssignmentIdentity };

export async function claimAssignment(db: Pool, fingerprint: string, epoch: string, build: string, policy: string,
  requestId: string, proofs: Proof[] = []): Promise<Assignment | null> {
  const { rows } = await db.query<{ assignment: Assignment | null }>(
    'SELECT harniqo.claim_runner_assignment($1,$2,$3,$4,$5,$6) AS assignment',
    [fingerprint, epoch, build, policy, requestId, JSON.stringify(proofs)]);
  return rows[0]!.assignment;
}

async function access<T>(db: Pool, fingerprint: string, epoch: string, build: string, policy: string,
  id: string, binding: LeaseBinding, action: 'input' | 'renew' | 'complete' | 'started', result?: Terminal | NativeStart): Promise<T> {
  const { rows } = await db.query<{ result: T }>('SELECT harniqo.access_runner_assignment($1,$2,$3,$4,$5,$6,$7,$8) AS result',
    [fingerprint, epoch, build, policy, id, JSON.stringify(binding), action, result ? JSON.stringify(result) : null]);
  return rows[0]!.result;
}

export function readAssignmentInput(db: Pool, fingerprint: string, epoch: string, build: string, policy: string, id: string, binding: LeaseBinding) {
  return access<AssignmentInput>(db, fingerprint, epoch, build, policy, id, binding, 'input');
}
export function renewAssignment(db: Pool, fingerprint: string, epoch: string, build: string, policy: string, id: string, binding: LeaseBinding) {
  return access<Assignment>(db, fingerprint, epoch, build, policy, id, binding, 'renew');
}
type NativeStart = { native_run_id: string; native_session_id: string };
export function acknowledgeRunnerStart(db: Pool, fingerprint: string, epoch: string, build: string, policy: string, id: string, binding: LeaseBinding, native: NativeStart) {
  return access<{ run_id: string; native_run_id: string }>(db, fingerprint, epoch, build, policy, id, binding, 'started', native);
}
export function completeAssignment(db: Pool, fingerprint: string, epoch: string, build: string, policy: string, id: string, binding: LeaseBinding, result: Terminal) {
  return access<{ state: Terminal['state']; run_id: string }>(db, fingerprint, epoch, build, policy, id, binding, 'complete', result);
}
export async function reconcileRunnerAssignments(db: Pool, epoch: string): Promise<number> {
  const { rows } = await db.query<{ count: number }>('SELECT harniqo.reconcile_runner_assignments($1) AS count', [epoch]);
  return rows[0]!.count;
}
