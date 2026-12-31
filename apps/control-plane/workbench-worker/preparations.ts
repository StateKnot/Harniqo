import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import type { ConfigurationOption } from '../workbench-store/deployment-configuration.ts';
import { bindingKeys, parseWorkerTarget, publishWorkerTarget, retireWorkerTarget } from './managed-targets.ts';
import type { WorkerTarget } from './managed-targets.ts';

type Scope = { organizationId: string; projectId: string; executionTargetId: string; platformEpoch: string };
type VmReservation = {
  runner_id: string; slot: number | null; slots: number; resource_id: string; template_id: string;
  base_sha256: string; base_manifest_sha256: string; adapter_sha256: string; image_digest: string;
  issuer_id: string; recovery_generation: number;
};
type VmReceipt = {
  installation?: Record<string,unknown>;
  workspace_id: string; resource_id: string; template_id: string; configuration_sha256: string;
  base_sha256: string; base_manifest_sha256: string; adapter_sha256: string; image_id: string;
};
type Claim = {
  vm?: VmReservation;
  installation?: Record<string,unknown>;
  skill_documents?: Array<NonNullable<ConfigurationOption['skills']>[number] & { content: string }>;
  preparation_id: string; lease_token: string; state: 'preparing' | 'awaiting_binding' | 'cleaning';
  option: ConfigurationOption; configuration_sha256: string; configuration_revision_id: string;
  binding: { organizationId: string; projectId: string; deploymentId: string; principalId: string;
    deploymentRevisionId: string; workspaceId: string; runtimeInstanceId: string; sessionId: string;
    inputSnapshotId: string; platformEpoch: string };
};
type Action = 'renew' | 'bind' | 'ready' | 'failed' | 'cleaned';
type VmClaim = Omit<Claim,'lease_token' | 'vm'> & { vm: VmReservation };
export type PreparationHost = {
  prepareManagedVm?(profile: string, claim: VmClaim, signal: AbortSignal): Promise<VmReceipt>;
  cleanupManagedVm?(profile: string, claim: VmClaim, signal: AbortSignal): Promise<void>;
  prepareManagedHost(profile: string, claim: Claim, signal: AbortSignal): Promise<WorkerTarget | {target: WorkerTarget; installation: Record<string,unknown>}>;
  cleanupManagedHost(profile: string, claim: Claim, signal: AbortSignal): Promise<void>;
};
function bindingFor(claim: Claim): WorkerTarget['binding'] {
  const { organizationId, projectId, principalId, workspaceId, deploymentRevisionId, runtimeInstanceId, platformEpoch } = claim.binding;
  return { organizationId, projectId, principalId, workspaceId, deploymentRevisionId, runtimeInstanceId, platformEpoch,
    executionTargetId: claim.option.execution_target_id, configurationRevisionId: claim.configuration_revision_id,
    budgetPolicyId: claim.option.budget_policy_id, harnessReleaseId: claim.option.harness_release_id, instanceGeneration: 1 };
}
function diagnostic(error: unknown, cleaning: boolean) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 'capacity_unavailable') return 'capacity_unavailable';
  if (code === 'configuration_unavailable') return 'configuration_changed';
  if (code === 'host_unavailable') return 'target_offline';
  if (code === 'instance_busy' && cleaning) return 'active_runs';
  return cleaning ? 'cleanup_failed' : 'preparation_failed';
}

export async function reconcileOnePreparation(db: Pool, scope: Scope, host: PreparationHost, profile: string,
  targetsDirectory: string, shutdown: AbortSignal, pollMs = 1000): Promise<boolean> {
  shutdown.throwIfAborted();
  const { rows } = await db.query<{ claim: Claim | null }>(
    'SELECT harniqo.claim_preparation($1,$2,$3,$4) AS claim',
    [scope.organizationId, scope.projectId, scope.executionTargetId, scope.platformEpoch]);
  const claim = rows[0]?.claim;
  if (!claim) return false;
  const { preparation_id: id, lease_token: token } = claim;
  const advance = async (action: Action, code: string | null = null) => {
    const result = await db.query<{ applied: boolean }>('SELECT harniqo.advance_preparation($1,$2,$3,$4) AS applied',
      [id, token, action, code]);
    return result.rows[0]?.applied === true;
  };
  const lease = new AbortController();
  const operation = AbortSignal.any([shutdown, lease.signal]);
  const heartbeat = (async () => {
    try {
      while (!operation.aborted) {
        await delay(15000, undefined, { signal: operation });
        if (!await advance('renew')) break;
      }
    } catch { /* Connection loss requires a fresh fenced reconciliation. */ }
    lease.abort();
  })();
  const waitForReady = async (): Promise<boolean> => {
    while (!operation.aborted) {
      if (await advance('ready') || !await advance('renew')) break;
      await delay(pollMs, undefined, { signal: operation });
    }
    return true;
  };
  try {
    if (!await advance('renew')) return true;
    if (claim.vm) {
      // VM dispatch belongs to the Supervisor. Never publish to the shared
      // worker or let a VM-only target fall back to a dedicated container.
      const {lease_token: _private,vm,...fields} = claim;
      const vmClaim = {...fields,vm};
      const unavailable = {code:'host_unavailable'};
      if (claim.state === 'cleaning') {
        try {
          if (vm.slot !== null) {
            if (!host.cleanupManagedVm) throw unavailable;
            await host.cleanupManagedVm(profile,vmClaim,operation);
          }
        } catch (error) {
          if (!operation.aborted) await advance('failed',diagnostic(error,true));
          return true;
        }
        if (!operation.aborted) await advance('cleaned');
        return true;
      }
      if (claim.state === 'awaiting_binding' && await advance('ready')) return true;
      try {
        if (!vm.slot || !host.prepareManagedVm) throw unavailable;
        const receipt = await host.prepareManagedVm(profile,vmClaim,operation);
        if (!isDeepStrictEqual(receipt.installation, claim.installation)) throw {code:'resource_conflict'};
        if (operation.aborted) return true;
        const result = await db.query<{applied:boolean}>('SELECT harniqo.bind_prepared_vm($1,$2,$3) AS applied',
          [id,token,receipt]);
        if (!result.rows[0]?.applied) {
          await advance('failed','configuration_changed');
          return true;
        }
      } catch (error) {
        if (!operation.aborted) await advance('failed', diagnostic(error,false));
        return true;
      }
      return await waitForReady();
    }
    const expected = bindingFor(claim);
    if (claim.state === 'cleaning') {
      // The DB fences intake and checks accepted work before assigning cleanup.
      try {
        await retireWorkerTarget(targetsDirectory, expected);
        operation.throwIfAborted();
        await host.cleanupManagedHost(profile, claim, operation);
      } catch (error) {
        if (!operation.aborted) await advance('failed', diagnostic(error, true));
        return true;
      }
      if (!operation.aborted) await advance('cleaned');
      return true;
    }
    if (claim.state === 'awaiting_binding' && await advance('ready')) return true;
    let target: WorkerTarget;
    try {
      const prepared = await host.prepareManagedHost(profile, claim, operation);
      if (claim.installation) {
        if (!('installation' in prepared) || !isDeepStrictEqual(prepared.installation, claim.installation)) {
          throw new Error('missing_workspace_receipt');
        }
        target = parseWorkerTarget(prepared.target);
      } else target = parseWorkerTarget(prepared);
      if (!bindingKeys.every(k => expected[k] === target.binding[k])) throw new Error('unexpected_host_identity');
    } catch (error) {
      if (!operation.aborted) await advance('failed', diagnostic(error, false));
      return true;
    }
    if (operation.aborted) return true;
    if (claim.installation) {
      const result = await db.query<{applied:boolean}>('SELECT harniqo.bind_restored_workspace($1,$2,$3) AS applied',
        [id,token,claim.installation]);
      if (!result.rows[0]?.applied) return true;
    } else if (!await advance('bind')) return true;
    try { await publishWorkerTarget(targetsDirectory, target); }
    catch {
      if (!operation.aborted) await advance('failed', 'preparation_failed');
      return true;
    }
    return await waitForReady();
  } finally {
    lease.abort();
    await heartbeat;
  }
}
