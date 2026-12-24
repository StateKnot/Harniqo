import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { inScope, RunStoreError } from './index.ts';
import type { ProjectPrincipal } from './index.ts';

export type ConfigurationOption = {
  mcp?: { installation_id:string; manifest_sha256:string; name:string; version:string; tools:string[] }[];
  memory_policy?: 'disabled' | 'workspace';
  skills?: { name: string; version: string; sha256: string }[];
  tool_policy?: { read_inputs: boolean; write_output: 'disabled' | 'approval'; clarify: boolean };
  option_id: string;
  execution_target_id: string;
  harness_release_id: string;
  adapter_release_id: string;
  image_digest: string;
  model: string;
  endpoint_ref: string;
  secret_ref: string;
  budget_policy_id: string;
  limits: { vcpus: number; memory_mib: number; disk_mib: number; wall_time_seconds: number; max_output_bytes: number };
};
export type DeploymentConfiguration = {
  deployment_id: string;
  revision: number;
  draft: ConfigurationOption | null;
  published: { deployment_revision_id: string; configuration_revision_id: string; configuration_sha256: string; option: ConfigurationOption } | null;
  binding_status: 'unpublished' | 'awaiting_binding' | 'ready';
};
type ConfigurationScope = ProjectPrincipal & { platformEpoch?: string };
type OptionPage = { options: ConfigurationOption[]; next_cursor: string | null };
type StoreResult<T> = T | { error: RunStoreError['code'] };

function unwrap<T extends object>(result: StoreResult<T>): T {
  if ('error' in result) throw new RunStoreError(result.error);
  return result;
}

export function listConfigurationOptions(db: Kysely<unknown>, scope: ConfigurationScope, deploymentId: string, after: string | null, limit = 20) {
  return inScope(db, scope, async tx => {
    const { rows } = await sql<{ result: StoreResult<OptionPage> }>`
      SELECT harniqo.list_configuration_options(${scope.projectId}::uuid,${deploymentId}::uuid,${after}::uuid,${limit}::integer)
        AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}

export function readDeploymentConfiguration(db: Kysely<unknown>, scope: ConfigurationScope, deploymentId: string) {
  return inScope(db, scope, async tx => {
    await sql`SELECT set_config('app.platform_epoch',${scope.platformEpoch ?? ''},true)`.execute(tx);
    const { rows } = await sql<{ result: StoreResult<DeploymentConfiguration> }>`
      SELECT harniqo.read_deployment_configuration(${scope.projectId}::uuid,${deploymentId}::uuid) AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}

function changeConfiguration(db: Kysely<unknown>, scope: ConfigurationScope, deploymentId: string, key: string,
  operation: 'draft' | 'publish' | 'retire', expected: number, optionId: string | null) {
  return inScope(db, scope, async tx => {
    await sql`SELECT set_config('app.platform_epoch',${scope.platformEpoch ?? ''},true)`.execute(tx);
    const { rows } = await sql<{ result: StoreResult<DeploymentConfiguration> }>`
      SELECT harniqo.change_deployment_configuration(${scope.projectId}::uuid,${deploymentId}::uuid,${key},${operation},
        ${expected}::bigint,${optionId}::uuid) AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}

export function requestModelCheck(db: Kysely<unknown>, scope: ConfigurationScope, deploymentId: string, key: string,
  input: { option_id: string; expected_revision: number }) {
  return inScope(db, scope, async tx => {
    await sql`SELECT set_config('app.platform_epoch',${scope.platformEpoch ?? ''},true)`.execute(tx);
    const { rows } = await sql<{ result: StoreResult<{ id: string; status: string }> }>`
      SELECT harniqo.request_model_check(${scope.projectId}::uuid,${deploymentId}::uuid,${input.expected_revision}::bigint,
        ${input.option_id}::uuid,${key}) AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}

export function configurationHistory(db: Kysely<unknown>, scope: ConfigurationScope, deploymentId: string, after: string | null, limit: number) {
  return inScope(db, scope, async tx => {
    const { rows } = await sql<{ result: StoreResult<{ deployment_id: string; revisions: object[]; next_cursor: string | null }> }>`
      SELECT harniqo.configuration_history(${scope.projectId}::uuid,${deploymentId}::uuid,${after}::uuid,${limit}::integer)
        AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}

export function retireConfigurationOption(db: Kysely<unknown>, scope: ConfigurationScope, deploymentId: string, key: string,
  input: { option_id: string; expected_revision: number }) {
  return changeConfiguration(db, scope, deploymentId, key, 'retire', input.expected_revision, input.option_id);
}

export function saveDeploymentDraft(db: Kysely<unknown>, scope: ConfigurationScope, deploymentId: string, key: string,
  input: { option_id: string; expected_revision: number }) {
  return changeConfiguration(db, scope, deploymentId, key, 'draft', input.expected_revision, input.option_id);
}

export function publishDeploymentRevision(db: Kysely<unknown>, scope: ConfigurationScope, deploymentId: string, key: string,
  input: { expected_revision: number }) {
  return changeConfiguration(db, scope, deploymentId, key, 'publish', input.expected_revision, null);
}

type ModelSecretInfo = {
  secret_ref:string; revoked:boolean; deployments:number; options:number; templates:number; revision:string;
};

export function manageModelSecret(db: Kysely<unknown>, scope: ProjectPrincipal, ref: string,
  change?: { key:string; revision:string }) {
  return inScope(db, scope, async tx => {
    const { rows } = await sql<{ result: StoreResult<ModelSecretInfo> }>`
      SELECT harniqo.manage_model_secret(${scope.projectId}::uuid,${ref}::uuid,
        ${change?.key ?? null},${change?.revision ?? null}) AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}
