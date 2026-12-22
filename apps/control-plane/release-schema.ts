import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClientBase } from 'pg';
import { getConstructionPlans } from 'pg-boss';

const hash = (text:string) => createHash('sha256').update(text).digest('hex');
const fence = "hashtextextended('harniqo-schema-release',0)";
const roles = ['control','worker','provisioner','runner_api','runner_operator','model_gateway'].map(name=>'harniqo_'+name);

export async function releaseMigrations() {
  const construction = getConstructionPlans('harniqo_queue');
  if (!/^\s*BEGIN;/u.test(construction) || !/COMMIT;\s*$/u.test(construction)) throw Error('PG_BOSS_PLAN_WRAPPER_CHANGED');
  const migrations = [{name:'000-pg-boss-12.38.2-schema46.sql',
    sql:construction.replace(/^\s*BEGIN;\s*/u,'').replace(/\s*COMMIT;\s*$/u,'')}];
  for (const folder of ['workbench-store','workbench-access','workbench-queue','workbench-execution']) {
    const path = join(import.meta.dirname,folder);
    for (const name of await readdir(path)) {
      if (/^\d{3}-[a-z0-9-]+\.sql$/u.test(name)) migrations.push({name,sql:await readFile(join(path,name),'utf8')});
    }
  }
  migrations.sort((a,b)=>a.name.localeCompare(b.name,'en'));
  if (migrations.length < 117 || migrations.some(({name},i)=>Number(name.slice(0,3))!==i)) {
    throw Error('INVALID_RELEASE_MIGRATION_SEQUENCE');
  }
  const steps = migrations.map(m=>({...m,sha256:hash(m.sql)}));
  const fingerprint = hash(steps.map(m=>m.name+':'+m.sha256).join('\n'));
  return {steps,fingerprint};
}

let cached: ReturnType<typeof releaseMigrations> | undefined;
const installed = () => cached ??= releaseMigrations();

// Two statements, so a migration that finished before acquiring the shared
// lock cannot be hidden by an earlier query snapshot. Session lock is held
// until disconnect, including while the socket is idle in a pool.
export async function schemaChecks() {
  const {fingerprint} = await installed();
  return [
    `DO $$ BEGIN IF NOT pg_try_advisory_lock_shared(${fence}) THEN
      RAISE EXCEPTION 'SCHEMA_UPGRADE_ACTIVE'; END IF; END $$`,
    `DO $$ BEGIN IF (SELECT encode(sha256(convert_to(string_agg(name||':'||sha256,E'\\n' ORDER BY name COLLATE "C"),'UTF8')),'hex')
      FROM harniqo_deploy.schema_migrations) IS DISTINCT FROM '${fingerprint}' THEN
      RAISE EXCEPTION 'SCHEMA_RELEASE_MISMATCH'; END IF; END $$`,
  ];
}

export async function guardConnection(client:ClientBase) {
  for (const statement of await schemaChecks()) await client.query(statement);
}

export async function schemaPlan(client:ClientBase) {
  const {steps,fingerprint} = await installed();
  const {rows} = await client.query<{name:string;sha256:string}>(
    'SELECT name,sha256 FROM harniqo_deploy.schema_migrations ORDER BY name COLLATE "C"');
  for (const [index,row] of rows.entries()) {
    const step = steps[index];
    if (!step || step.name!==row.name) throw Error('UNKNOWN_OR_MISSING_MIGRATION');
    if (step.sha256!==row.sha256) throw Error('APPLIED_MIGRATION_CHANGED');
  }
  const active = await client.query(`SELECT usename,count(*)::int AS connections FROM pg_stat_activity
    WHERE datname=current_database() AND usename=ANY($1::text[]) GROUP BY usename ORDER BY usename`,[roles]);
  const currentFingerprint = hash(rows.map(m=>m.name+':'+m.sha256).join('\n'));
  return {fingerprint,currentFingerprint,applied:rows.length,pending:steps.slice(rows.length).map(m=>m.name),active:active.rows};
}

// Re-running private up on a current database only needs a shared lock.
// The first upgrade from a release lacking ledger grants still requires a drain.
export async function ensureSchema(client:ClientBase, progress:(name:string)=>void) {
  const ledger = await client.query("SELECT to_regclass('harniqo_deploy.schema_migrations') IS NOT NULL AS present");
  if (ledger.rows[0].present) {
    const plan = await schemaPlan(client);
    if (!plan.pending.length) {
      const grants = await client.query(`SELECT bool_and(
        has_schema_privilege(role_name,'harniqo_deploy','USAGE')
        AND has_column_privilege(role_name,'harniqo_deploy.schema_migrations','name','SELECT')
        AND has_column_privilege(role_name,'harniqo_deploy.schema_migrations','sha256','SELECT')
      ) AS ready FROM unnest($1::text[]) AS roles(role_name)`,[roles]);
      if (grants.rows[0].ready) {
        await guardConnection(client);
        return (await installed()).steps.map(m=>m.name);
      }
    }
  }
  return applySchema(client,progress);
}

// Caller owns the transaction and migration role. Never seed a project here.
export async function applySchema(client:ClientBase, progress:(name:string)=>void,
  expected?:{revision:string; source:string; target:string}) {
  if (!(await client.query(`SELECT pg_try_advisory_xact_lock(${fence}) AS locked`)).rows[0].locked)
    throw Error('RUNTIME_CONNECTIONS_ACTIVE');
  const existing = (await client.query("SELECT to_regnamespace('harniqo') IS NOT NULL AS present, to_regclass('harniqo_deploy.schema_migrations') IS NOT NULL AS ledger")).rows[0];
  if (expected && (!existing.present || !existing.ledger)) throw Error('UPGRADE_REQUIRES_EXISTING_DATABASE');
  if (existing.present && !existing.ledger) throw Error('EXISTING_SCHEMA_HAS_NO_DEPLOY_LEDGER');
  await client.query(`CREATE SCHEMA IF NOT EXISTS harniqo_deploy;
    CREATE TABLE IF NOT EXISTS harniqo_deploy.schema_migrations (
      name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  const plan = await schemaPlan(client);
  if (existing.present && !plan.applied) throw Error('EXISTING_SCHEMA_HAS_NO_DEPLOY_LEDGER');
  if (plan.active.length) throw Error('RUNTIME_CONNECTIONS_ACTIVE');
  if (expected && (plan.applied<107 || plan.currentFingerprint!==expected.source || plan.fingerprint!==expected.target))
    throw Error('UPGRADE_PLAN_CHANGED');
  // An older installation has no intake gate until migration 106.
  if (expected || (plan.applied >= 107 && plan.pending.length)) {
    const status = await platformIntake(client,'status');
    if (status.mode !== 'sealed' || !status.idle) throw Error('PLATFORM_NOT_DRAINED');
    if (expected && status.revision!==expected.revision) throw Error('INTAKE_REVISION_CONFLICT');
  }
  const {steps} = await installed();
  for (const step of steps.slice(plan.applied)) {
    progress(step.name);
    await client.query(step.sql);
    // The first transition from a release without this gate requires operators
    // to drain on the old version. Roll back the entire migration if work remains.
    if (step.name==='106-platform-drain.sql' && plan.applied>0) {
      const status = await platformIntake(client,'status');
      if (!status.idle) throw Error('PLATFORM_NOT_DRAINED');
    }
    await client.query('INSERT INTO harniqo_deploy.schema_migrations(name,sha256) VALUES ($1,$2)',[step.name,step.sha256]);
  }
  await client.query(`GRANT USAGE ON SCHEMA harniqo_deploy TO ${roles.join(',')};
    GRANT SELECT(name,sha256) ON harniqo_deploy.schema_migrations TO ${roles.join(',')}`);
  if (expected) {
    const actual = await schemaPlan(client);
    if (actual.currentFingerprint!==expected.target || actual.active.length) throw Error('UPGRADE_PLAN_CHANGED');
    const gate = await platformIntake(client,'status');
    if (gate.revision!==expected.revision || gate.mode!=='sealed' || !gate.idle) throw Error('PLATFORM_NOT_DRAINED');
  }
  return steps.map(m=>m.name);
}

type Gate = {mode:'accepting'|'draining'|'sealed'; revision:string; changed_at:Date};

// Caller owns a READ COMMITTED transaction. Read the workload in a second
// statement after all writers ahead of this transition have committed.
export async function platformIntake(client:ClientBase, action:string, revision?:string) {
  const read = action === 'status';
  if (!read && !['drain','seal','resume'].includes(action)) throw Error('EXPECTED_INTAKE_ACTION');
  const gate = (await client.query<Gate>('SELECT mode,revision,changed_at FROM harniqo_deploy.intake WHERE singleton'
    + (read ? ' FOR SHARE' : ' FOR UPDATE'))).rows[0];
  if (!gate) throw Error('MISSING_INTAKE_GATE');
  if (!read && gate.revision !== revision) throw Error('INTAKE_REVISION_CONFLICT');
  const workload = (await client.query<{counts:Record<string,number>}>(
    'SELECT harniqo_deploy.workload() AS counts')).rows[0]!.counts;
  const idle = Object.values(workload).every(count=>count===0);
  if (read) return {...gate,workload,idle};
  if ((action==='drain' && gate.mode!=='accepting') || (action==='seal' && gate.mode!=='draining')
    || (action==='resume' && gate.mode==='accepting')) throw Error('INVALID_INTAKE_TRANSITION');
  if (action==='seal' && !idle) throw Error('PLATFORM_NOT_DRAINED');
  const mode = action==='drain' ? 'draining' : action==='seal' ? 'sealed' : 'accepting';
  const updated = (await client.query<Gate>(`UPDATE harniqo_deploy.intake
    SET mode=$1,revision=gen_random_uuid(),changed_at=clock_timestamp() WHERE singleton
    RETURNING mode,revision,changed_at`,[mode])).rows[0]!;
  await client.query(`INSERT INTO harniqo_deploy.intake_history(revision,previous,mode,changed_at)
    SELECT revision,$1,mode,changed_at FROM harniqo_deploy.intake WHERE singleton`,[gate.revision]);
  return {...updated,workload,idle};
}
