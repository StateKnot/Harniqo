"""Exercise release checks only on the temporary cluster created by test_recovery_plan."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

from bundle import IMAGES, require, run
from control import ROOT
from test_recovery_plan import exercise

RUNTIME = r"""
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Pool} from 'pg';
import {applySchema,ensureSchema,guardConnection,schemaChecks} from './release-schema.ts';
import {startWorkbenchProducer} from './workbench-queue/index.ts';
const [root,mode]=process.argv.slice(1);
const db = role => readFileSync(join(root,role+'.database-url'),'utf8').trim();
const client = role => new Pool({connectionString:db(role),max:1,onConnect:guardConnection});
const control = client('control');
try {
  if (mode==='incompatible') {
    await assert.rejects(control.query('SELECT 1'), /SCHEMA_RELEASE_MISMATCH/);
    await assert.rejects(startWorkbenchProducer(db('control'),await schemaChecks()),{code:'UPSTREAM_UNAVAILABLE'});
  } else {
    const owner = new Pool({connectionString:db('migrator'),max:1});
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      await applySchema(c,()=>assert.fail('already applied'));
      await assert.rejects(control.query('SELECT 1'), /SCHEMA_UPGRADE_ACTIVE/);
      await c.query('ROLLBACK');
      await control.query('SELECT 1');
      await c.query('BEGIN');
      await assert.rejects(applySchema(c,()=>assert.fail()),/RUNTIME_CONNECTIONS_ACTIVE/);
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      const names=await ensureSchema(c,()=>assert.fail('unexpected DDL on repeated up'));
      assert.ok(names.includes('106-platform-drain.sql'));
      await c.query('ROLLBACK');
      await assert.rejects(control.query("DELETE FROM harniqo_deploy.schema_migrations WHERE false"),{code:'42501'});
      for(const name of ['worker','runner_api','runner_operator','model_gateway','provisioner']) {
        const pool=client(name);
        try { await pool.query('SELECT 1'); } finally { await pool.end(); }
      }
      const boss=await startWorkbenchProducer(db('control'),await schemaChecks());
      await boss.stop({close:true});
    } finally { c.release(true); await owner.end(); }
  }
} finally { await control.end(); }
"""


def check(parent):
    config = parent/'config'
    def suite(server):
        def sql(statement):
            return run('docker','exec','-u','postgres',server,'psql','-XAtqw','-v','ON_ERROR_STOP=1',
                       '-U','harniqo_admin','-d','harniqo','-c',statement)
        def bootstrap(action='schema-plan',error=None):
            result = subprocess.run(['node', ROOT/'deploy/workbench/bootstrap.mjs',config,action],
                                    capture_output=True,text=True,timeout=30)
            if error:
                require(result.returncode!=0 and json.loads(result.stderr)['code']==error,'unsafe migration accepted')
                return
            require(result.returncode==0,'schema preflight failed')
            return json.loads(result.stdout)
        def runtime(mode):
            run('node','--input-type=module','-e',RUNTIME,config,mode,cwd=ROOT/'apps/control-plane')
        plan = bootstrap()
        require(not plan['pending'] and not plan['active'] and len(plan['fingerprint'])==64,'unexpected fresh plan')
        runtime('current')
        print(plan['applied'],'migrations, six runtime roles, queue, read-only ledger repeated up and bidirectional fence OK',flush=True)
        table = 'harniqo_deploy.schema_migrations'
        sql(f"INSERT INTO {table} (name,sha256) VALUES ('999-future.sql',repeat('0',64))")
        bootstrap(error='UNKNOWN_OR_MISSING_MIGRATION')
        bootstrap(config/'seed.json','UNKNOWN_OR_MISSING_MIGRATION')
        runtime('incompatible')
        require(sql(f"SELECT count(*) FROM {table} WHERE name='999-future.sql'")=='1','future ledger mutated')
        sql(f"DELETE FROM {table} WHERE name='999-future.sql'")
        last = sql(f"SELECT name FROM {table} ORDER BY name DESC LIMIT 1")
        sql(f"UPDATE {table} SET sha256=repeat('0',64) WHERE name='{last}'")
        bootstrap(error='APPLIED_MIGRATION_CHANGED')
        sql(f"DELETE FROM {table} WHERE name='{last}'")
        require(bootstrap()['pending']==[last],'wrong planned migration')
        if last=='108-usage-limits.sql':
            # Reverse the additive quota schema in this disposable empty cluster.
            sql(f"""DELETE FROM {table} WHERE name='107-saas-replicas.sql';
                DROP FUNCTION harniqo.account_object_storage(),harniqo.account_organization_spend(),
                  harniqo.require_priced_reservation(),harniqo.change_budget_grant(uuid,uuid,boolean,uuid),
                  harniqo.project_statement_summary(uuid,uuid,text),harniqo.change_usage_limits(uuid,text,jsonb),
                  harniqo.read_usage_limits(uuid) CASCADE;
                DROP TABLE harniqo.budget_grant_history,harniqo.budget_administrators,harniqo.quota_history,
                  harniqo.organization_spend,harniqo.storage_statements;
                ALTER TABLE harniqo.workbench_organization_budgets DROP COLUMN quota_revision,
                  DROP COLUMN storage_limit,DROP COLUMN storage_used;
                ALTER TABLE harniqo.workbench_project_budgets DROP COLUMN quota_revision,
                  DROP COLUMN storage_limit,DROP COLUMN storage_used;""" )
            sql(f"DELETE FROM {table} WHERE name='106-platform-drain.sql';"
                " DROP FUNCTION harniqo_deploy.report_replica(uuid,uuid,uuid,uuid,text,text,text,boolean);"
                " DROP TABLE harniqo_deploy.saas_replicas;")
            # Reconstruct 105 in this disposable empty database only. A queued
            # job without a connected worker is still an upgrade blocker.
            sql("""DROP FUNCTION harniqo_deploy.check_intake() CASCADE;
                  DROP FUNCTION harniqo_deploy.workload();
                  DROP TABLE harniqo_deploy.intake,harniqo_deploy.intake_history;
                  INSERT INTO harniqo_queue.job(name,data) VALUES('harniqo-workbench-run','{}');""")
            bootstrap(config/'seed.json','PLATFORM_NOT_DRAINED')
            require(sql("SELECT to_regclass('harniqo_deploy.intake') IS NULL")=='t','partial migration escaped')
            require(bootstrap()['pending']==['106-platform-drain.sql','107-saas-replicas.sql',last],'failed migration changed history')
            sql("DELETE FROM harniqo_queue.job WHERE name='harniqo-workbench-run'")
            bootstrap(config/'seed.json')
            require(not bootstrap()['pending'],'clean legacy upgrade failed')
            print('105 to 108 refused offline backlog, rolled back and retried successfully')
        sql(f"DELETE FROM {table} WHERE name='001-first-run.sql'")
        bootstrap(error='UNKNOWN_OR_MISSING_MIGRATION')
        print('future database refused on preflight/bootstrap/runtime/queue, digest drift and gaps rejected, missing tail reported')
    exercise(parent,IMAGES['postgres'],coordinated=suite)


if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(tmp).resolve())
