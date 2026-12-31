import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Transaction } from 'kysely';
import type { ProjectPrincipal } from '../workbench-store/index.ts';

export type ModelTokens = { input?: number; output?: number; total?: number };
export type AttemptModelObservation = { nativeRunId: string; servedModel?: string; tokens?: ModelTokens };

// The coordinator supplies run-scoped native counters. A session cumulative
// total has no attributable Run measurement and must leave tokens absent.
export async function recordAttemptModelUsage(tx: Transaction<unknown>,
  scope: ProjectPrincipal & { runId: string; attemptId: string }, observation: AttemptModelObservation): Promise<void> {
  const { nativeRunId, servedModel, tokens } = observation;
  if (!/^run_[0-9a-f]{32}$/u.test(nativeRunId)
    || (servedModel !== undefined && (!servedModel.trim() || servedModel.length > 200 || /[\p{Cc}]/u.test(servedModel)))
    || (tokens !== undefined && (!Object.keys(tokens).length || Object.entries(tokens).some(([key, value]) =>
      !['input', 'output', 'total'].includes(key) || !Number.isSafeInteger(value) || value < 0)
      || (tokens.total !== undefined && (tokens.total < (tokens.input ?? 0) || tokens.total < (tokens.output ?? 0)))))) {
    throw new Error('invalid_native_run_usage');
  }
  const precision = tokens === undefined ? 'unknown' : 'actual';
  const inserted = await sql`INSERT INTO harniqo.attempt_model_usage (
    usage_id, organization_id, project_id, principal_id, run_id, attempt_id, native_run_id,
    precision, source, served_model, input_tokens, output_tokens, total_tokens
  ) VALUES (${randomUUID()}, ${scope.organizationId}, ${scope.projectId}, ${scope.principalId},
    ${scope.runId}, ${scope.attemptId}, ${nativeRunId}, ${precision},
    ${tokens === undefined ? 'unavailable' : 'hermes_admission_usage'}, ${servedModel ?? null},
    ${tokens?.input ?? null}, ${tokens?.output ?? null}, ${tokens?.total ?? null})
    ON CONFLICT (organization_id, project_id, principal_id, run_id, attempt_id, precision) DO NOTHING
    RETURNING usage_id`.execute(tx);
  if (inserted.rows.length) return;
  const replay = await sql`SELECT 1 FROM harniqo.attempt_model_usage
    WHERE (organization_id, project_id, principal_id, run_id, attempt_id, native_run_id, precision) =
      (${scope.organizationId}, ${scope.projectId}, ${scope.principalId}, ${scope.runId}, ${scope.attemptId},
       ${nativeRunId}, ${precision})
    AND (served_model, input_tokens, output_tokens, total_tokens) IS NOT DISTINCT FROM
      (${servedModel ?? null}::text, ${tokens?.input ?? null}::bigint, ${tokens?.output ?? null}::bigint,
        ${tokens?.total ?? null}::bigint)`.execute(tx);
  if (!replay.rows.length) throw new Error('native_run_usage_replay_conflict');
}
