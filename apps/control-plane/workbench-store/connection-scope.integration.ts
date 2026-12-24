import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { inScope, type Principal } from './index.ts';

type Db = Kysely<unknown>;
type Member = Principal & { projectId: string };

// AC-27. A pool of one still permits reconnection. Check the PostgreSQL backend
// on every observation so a fresh session cannot mask a leaked setting.
export async function verifyConnectionScope(db: Db, runId: string, a: Member, b: Member, sibling: Member) {
  const { rows: [role] } = await sql<{ pid: number; restricted: boolean }>`
    SELECT pg_backend_pid() AS pid, current_user = 'harniqo_control' AND session_user = current_user
      AND NOT r.rolsuper AND NOT r.rolbypassrls AND count(*) = 4
      AND bool_and(NOT pg_has_role(c.relowner, 'MEMBER') AND row_security_active(c.oid)) AS restricted
    FROM pg_roles r CROSS JOIN pg_class c WHERE r.rolname = current_user
      AND c.oid IN ('harniqo.project_memberships'::regclass, 'harniqo.run_targets'::regclass,
                   'harniqo.runs'::regclass, 'harniqo.run_events'::regclass)
    GROUP BY r.rolsuper, r.rolbypassrls`.execute(db);
  assert.ok(role?.restricted);

  async function observe(tx: Db, scope?: Partial<Member>, visible?: Member) {
    const { rows } = await sql`SELECT pg_backend_pid() AS pid,
      nullif(current_setting('app.organization_id', true), '') AS org,
      nullif(current_setting('app.principal_id', true), '') AS actor,
      (SELECT jsonb_agg(jsonb_build_object('organizationId', organization_id,
        'projectId', project_id, 'principalId', principal_id)) FROM harniqo.project_memberships) AS memberships,
      EXISTS (SELECT FROM harniqo.run_targets) AS target,
      EXISTS (SELECT FROM harniqo.runs WHERE id = ${runId}) AS run,
      EXISTS (SELECT FROM harniqo.run_events WHERE run_id = ${runId}) AS event`.execute(tx);
    const own = visible === a;
    assert.deepEqual(rows, [{ pid: role!.pid, org: scope?.organizationId ?? null, actor: scope?.principalId ?? null,
      memberships: visible ? [visible] : null, target: own, run: own, event: own }]);
  }

  await observe(db);
  await inScope(db, a, tx => observe(tx, a, a));
  await observe(db);
  for (const member of [b, sibling]) {
    // This member can submit in its own project. Only the composite FK should
    // reject attaching its otherwise valid event to the other member's Run.
    await assert.rejects(inScope(db, member, async tx => {
      await observe(tx, member, member);
      await sql`INSERT INTO harniqo.run_events
        (organization_id, project_id, principal_id, event_id, run_id, seq, persisted_at, platform)
        VALUES (${member.organizationId}, ${member.projectId}, ${member.principalId},
          ${randomUUID()}, ${runId}, 2, now(), '{}'::jsonb)`.execute(tx);
    }), { code: '23503', table: 'run_events' });
    await observe(db);
  }
  for (const scope of [{ organizationId: a.organizationId }, { principalId: a.principalId },
    { organizationId: b.organizationId, principalId: a.principalId }]) {
    await db.transaction().execute(async tx => {
      if (scope.organizationId) await sql`SELECT set_config('app.organization_id', ${scope.organizationId}, true)`.execute(tx);
      if (scope.principalId) await sql`SELECT set_config('app.principal_id', ${scope.principalId}, true)`.execute(tx);
      await observe(tx, scope);
    });
    await observe(db);
  }
  await inScope(db, a, tx => observe(tx, a, a));
  await observe(db);
  console.log(JSON.stringify({ scope: 'AC-27', role: 'harniqo_control', sameBackend: true,
    missingAndMixedDenied: true, foreignOrgAndProject: '23503', cleanAfterCommitAndRollback: true }));
}
