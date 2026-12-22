import { guardConnection } from './release-schema.ts';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { databaseConnectionString } from './workbench-runtime.ts';
import type { ProjectPrincipal } from './workbench-store/index.ts';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
type Options = { retentionDays?: number; maxRuns?: number; maxEvents?: number; apply?: boolean; after?: string };

// This is an operator entry point using the existing schema-owner credential.
// It is intentionally not exposed through a user API or the execution Worker.
export async function pruneRunEvents(db: Kysely<unknown>, scope: ProjectPrincipal, options: Options = {}) {
  const { retentionDays = 30, maxRuns = 25, maxEvents = 1000, apply = false, after } = options;
  if (![scope.organizationId, scope.projectId, scope.principalId].every(value => typeof value === 'string'
    && value.length === 36 && uuid.test(value)) || !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650
    || !Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100
    || !Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 10000 || typeof apply !== 'boolean'
    || (after !== undefined && (typeof after !== 'string' || after.length !== 36 || !uuid.test(after)))) {
    throw new Error('invalid_retention_options');
  }
  return db.transaction().execute(async tx => {
    const role = await sql<{ allowed: boolean }>`SELECT current_user = pg_get_userbyid(c.relowner)
      AND NOT p.rolsuper AND NOT p.rolbypassrls AS allowed
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_roles p ON p.rolname = current_user
      WHERE n.nspname = 'harniqo' AND c.relname = 'runs'`.execute(tx);
    if (role.rows[0]?.allowed !== true) throw new Error('retention_owner_required');
    const { rows } = await sql<{ id: string; last_seq: string; events_pruned_through: string; output_text: string | null }>`
      SELECT id, last_seq, events_pruned_through, output_text FROM harniqo.runs
      WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId}
        AND principal_id = ${scope.principalId} AND ended_at <= statement_timestamp() - ${retentionDays} * interval '1 day'
        AND state IN ('succeeded', 'failed', 'cancelled') AND events_pruned_through < last_seq
        ${after ? sql`AND id > ${after}::uuid` : sql``}
      ORDER BY id LIMIT ${maxRuns} FOR UPDATE SKIP LOCKED`.execute(tx);
    const result = { apply, examined: 0, backfilled: 0, prunedRuns: 0, prunedEvents: 0, skipped: 0,
      nextAfter: after ?? null as string | null, hasMore: rows.length === maxRuns };
    const skip = (id: string) => { result.skipped++; result.nextAfter = id; };
    for (const run of rows) {
      if (result.prunedEvents >= maxEvents) { result.hasMore = true; break; }
      result.examined++;
      const last = Number(run.last_seq);
      const floor = Number(run.events_pruned_through);
      let output = run.output_text;
      if (output === null) {
        // Backfill remains bounded, also for old Workers completing after the
        // migration. Gaps or invalid text prevent pruning instead of inventing it.
        if (floor !== 0 || last > maxEvents) { skip(run.id); continue; }
        const history = await sql<{ count: string; first: string; last: string; valid: boolean; characters: string }>`
          SELECT count(*)::text AS count, min(seq)::text AS first, max(seq)::text AS last,
            bool_and(source->>'type' IS DISTINCT FROM 'text.delta' OR
              COALESCE(jsonb_typeof(source->'payload'->'text') = 'string', false)) AS valid,
            COALESCE(sum(char_length(source->'payload'->>'text'))
              FILTER (WHERE source->>'type' = 'text.delta'), 0)::text AS characters
          FROM harniqo.run_events WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId}
            AND principal_id = ${scope.principalId} AND run_id = ${run.id}`.execute(tx);
        const value = history.rows[0];
        if (!value || Number(value.count) !== last || value.first !== '1' || Number(value.last) !== last
          || value.valid !== true || Number(value.characters) > 262144) { skip(run.id); continue; }
        const projection = await sql<{ text: string }>`SELECT COALESCE(string_agg(source->'payload'->>'text', '' ORDER BY seq)
          FILTER (WHERE source->>'type' = 'text.delta'), '') AS text FROM harniqo.run_events
          WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId}
            AND principal_id = ${scope.principalId} AND run_id = ${run.id}`.execute(tx);
        output = projection.rows[0]!.text;
        if (output.length > 262144) { skip(run.id); continue; }
        result.backfilled++;
        if (apply) await sql`UPDATE harniqo.runs SET output_text = ${output} WHERE id = ${run.id}`.execute(tx);
      }
      const through = Math.min(last, floor + maxEvents - result.prunedEvents);
      if (apply) {
        const removed = await sql`DELETE FROM harniqo.run_events
          WHERE organization_id = ${scope.organizationId} AND project_id = ${scope.projectId}
            AND principal_id = ${scope.principalId} AND run_id = ${run.id}
            AND seq > ${floor} AND seq <= ${through}`.execute(tx);
        if (Number(removed.numAffectedRows) !== through - floor) throw new Error('retention_event_gap');
        await sql`UPDATE harniqo.runs SET events_pruned_through = ${through} WHERE id = ${run.id}`.execute(tx);
      }
      result.prunedRuns++;
      result.prunedEvents += through - floor;
      if (through === last) result.nextAfter = run.id;
      else { result.hasMore = true; break; }
    }
    return result;
  });
}

if (import.meta.main) {
  let db: Kysely<unknown> | undefined;
  try {
    const [databaseFile, organizationId, projectId, principalId, action = '--dry-run', after] = process.argv.slice(2);
    if (!databaseFile || !organizationId || !projectId || !principalId
      || process.argv.length > 8 || !['--dry-run', '--apply'].includes(action)) throw new Error('invalid_retention_options');
    const connectionString = await databaseConnectionString(databaseFile);
    const pool = new Pool({onConnect:guardConnection, connectionString, max: 1, connectionTimeoutMillis: 3000, statement_timeout: 15000,
      lock_timeout: 3000, idle_in_transaction_session_timeout: 20000 });
    pool.on('error', () => { process.exitCode = 1; });
    db = new Kysely({ dialect: new PostgresDialect({ pool }) });
    console.log(JSON.stringify(await pruneRunEvents(db, { organizationId, projectId, principalId }, {
      apply: action === '--apply', ...(after ? { after } : {}),
    })));
  } catch {
    console.error('Event retention failed. Check the schema-owner credential, scope and 008 migration. No credentials or reply text are logged.');
    process.exitCode = 1;
  } finally { await db?.destroy(); }
}
