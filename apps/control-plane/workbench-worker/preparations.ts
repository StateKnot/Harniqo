import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import type { ConfigurationOption } from '../workbench-store/deployment-configuration.ts';
import { bindingKeys, parseWorkerTarget, publishWorkerTarget, retireWorkerTarget } from './managed-targets.ts';
import type { WorkerTarget } from './managed-targets.ts';

type Scope = { organizationId: string; projectId: string; executionTargetId: string; platformEpoch: string };
type Claim = {
  preparation_id: string; lease_token: string; state: 'preparing' | 'awaiting_binding' | 'cleaning';
  option: ConfigurationOption; configuration_sha256: string; configuration_revision_id: string;
  binding: { organizationId: string; projectId: string; deploymentId: string; principalId: string;
    deploymentRevisionId: string; workspaceId: string; runtimeInstanceId: string; sessionId: string;
    inputSnapshotId: string; platformEpoch: string };
};
type Action = 'renew' | 'bind' | 'ready' | 'failed' | 'cleaned';
export type PreparationHost = {
  prepareManagedHost(profile: string, claim: Claim, signal: AbortSignal): Promise<WorkerTarget>;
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
  try {
    if (!await advance('renew')) return true;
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
      target = parseWorkerTarget(await host.prepareManagedHost(profile, claim, operation));
      if (!bindingKeys.every(k => expected[k] === target.binding[k])) throw new Error('unexpected_host_identity');
    } catch (error) {
      if (!operation.aborted) await advance('failed', diagnostic(error, false));
      return true;
    }
    if (operation.aborted || !await advance('bind')) return true;
    try { await publishWorkerTarget(targetsDirectory, target); }
    catch {
      if (!operation.aborted) await advance('failed', 'preparation_failed');
      return true;
    }
    while (!operation.aborted) {
      if (await advance('ready')) break;
      if (!await advance('renew')) break;
      await delay(pollMs, undefined, { signal: operation });
    }
    return true;
  } finally {
    lease.abort();
    await heartbeat;
  }
}
