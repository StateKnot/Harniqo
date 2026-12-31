"""Exercise the real operator commands and admission triggers on a disposable PostgreSQL 17."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
from uuid import uuid4

from bundle import IMAGES, require
from control import ROOT
from test_recovery_authority import SCOPE, CATALOG, ADMISSION, STARTED
from test_recovery_plan import exercise

# Let an HTTP admission race an operator holding the intake row. Verify the
# actual control role wakes up to the committed mode before it can enqueue.
CONCURRENT = r"""
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { Kysely, PostgresDialect } from 'kysely';
import { guardConnection, platformIntake } from './release-schema.ts';
import { registerWorkbench } from './workbench-routes.ts';
const read=name=>readFileSync(join(process.argv[1],name),'utf8').trim();
const p=JSON.parse(read('profile.json'));
const platform=JSON.parse(read('workbench.json')).platform;
const server=Fastify({trustProxy:true});
const pool=name=>new Pool({max:1,onConnect:guardConnection,connectionString:read(name+'.database-url')});
const control=pool('control'), owner=pool('migrator');
const db=new Kysely({dialect:new PostgresDialect({pool:control})});
const admin=await owner.connect();
try {
  let enqueued=false;
  await registerWorkbench(server,{site:{},db,platform,authenticate:async()=>p,
    reserveAndEnqueue:async()=>{enqueued=true;throw Error('unexpected admission')}});
  const pid=(await control.query('SELECT pg_backend_pid() AS id')).rows[0].id;
  await admin.query('BEGIN');
  const drain=await platformIntake(admin,'drain',process.argv[2]);
  const result=server.inject({method:'POST',url:'/v1/organizations/'+p.organizationId+'/projects/'+p.projectId
    +'/sessions/'+p.sessionId+'/runs',headers:{'x-forwarded-proto':'https','idempotency-key':randomUUID()},
    payload:{prompt:'synthetic',required_capabilities:['new_session'],input_snapshot_id:p.inputSnapshotId,
      budget_policy_id:p.budgetPolicyId,configuration_revision_id:p.configurationRevisionId,
      deployment_revision_id:p.deploymentRevisionId}}).then(r=>r);
  let blocked=false;
  for(let i=0;i<100&&!blocked;i++) {
    blocked=(await admin.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS waiting',[pid])).rows[0].waiting;
    if(!blocked) await delay(20);
  }
  await admin.query('COMMIT');
  const response=await result;
  assert.equal(response.statusCode,409,response.body);
  assert.equal(response.json().code,'PLATFORM_DRAINING');
  assert.ok(blocked && !enqueued);
  console.log(JSON.stringify(drain));
} finally {
  await admin.query('ROLLBACK');
  admin.release();
  await server.close();
  await db.destroy();
  await owner.end();
}
"""

MATRIX = """
INSERT INTO harniqo.comparisons(organization_id,project_id,principal_id,request_key,plan)
  SELECT organization_id,project_id,principal_id,gen_random_uuid()::text,
    jsonb_build_object('organization_id',organization_id,'project_id',project_id,
    'draft',jsonb_build_object('prompt','synthetic'),'blockers','[]'::jsonb,'snapshot_sha256',repeat('b',64))
  FROM harniqo.run_targets;
INSERT INTO harniqo.comparison_jobs(comparison_id,root_id,ordinal,organization_id,project_id,principal_id,snapshot_id)
  SELECT c.id,t.session_id,1,t.organization_id,t.project_id,t.principal_id,t.input_snapshot_id
  FROM harniqo.comparisons c CROSS JOIN harniqo.run_targets t;
"""
EXPERIMENT = """
INSERT INTO harniqo.dataset_versions(organization_id,project_id,author_id,name,license,confidential,version,sha256,task_count)
  SELECT organization_id,project_id,principal_id,'drain','MIT',true,1,repeat('c',64),1 FROM harniqo.run_targets;
INSERT INTO harniqo.experiment_manifests(id,organization_id,project_id,author_id,dataset_id,request_key,manifest)
  SELECT id,organization_id,project_id,author_id,id,gen_random_uuid()::text,
    jsonb_build_object('draft',jsonb_build_object('experiment_id',id),'dataset',jsonb_build_object('id',id),
    'trials','[{"ordinal":1,"task":1,"candidate":1,"repetition":1,"issues":[]}]'::jsonb)
  FROM harniqo.dataset_versions;
INSERT INTO harniqo.trial_jobs(organization_id,project_id,principal_id,experiment_id,ordinal)
  SELECT organization_id,project_id,author_id,id,1 FROM harniqo.experiment_manifests;
"""


def check(root):
    def intake(*args, error=None):
        result = subprocess.run(['node', ROOT/'deploy/workbench/bootstrap.mjs', root/'config', 'intake', *args],
                                capture_output=True, text=True, timeout=20)
        if error:
            require(result.returncode != 0 and json.loads(result.stderr)['code'] == error, 'unexpected transition')
            return
        require(result.returncode == 0, result.stderr)
        return json.loads(result.stdout)

    def suite(server):
        cmd = ['docker', 'exec', '-i', '-u', 'postgres', server, 'psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1',
               '-U', 'harniqo_admin', '-d', 'harniqo']

        def sql(body, error=None):
            ret = subprocess.run(cmd, input='BEGIN;\n'+body+'\nCOMMIT;\n', capture_output=True, text=True, timeout=15)
            if error:
                require(ret.returncode != 0 and error in ret.stderr, 'unexpected admission: '+ret.stderr[:180])
            else:
                require(ret.returncode == 0, ret.stderr[:200])
            return ret.stdout.strip()

        state = intake('status')
        require(state['mode']=='accepting' and state['idle'], 'initial workload')
        sql('SET LOCAL ROLE harniqo_control; UPDATE harniqo_deploy.intake SET mode=\'sealed\';', 'permission denied')
        sql(SCOPE + CATALOG)
        run_fixture = SCOPE + ADMISSION
        draining = json.loads(subprocess.check_output(
            ['node','--input-type=module','-e',CONCURRENT,root/'config',state['revision']],
            cwd=ROOT/'apps/control-plane',timeout=25))
        print('Concurrent HTTP admission waited for operator commit, returned 409 and never enqueued',flush=True)
        intake('resume', state['revision'], error='INTAKE_REVISION_CONFLICT')
        sql(run_fixture, 'PLATFORM_DRAINING')
        sql(EXPERIMENT, 'PLATFORM_DRAINING')
        require(sql('SELECT count(*) FROM harniqo.runs;')=='0', 'admission leaked')
        sealed = intake('seal', draining['revision'])
        require(sealed['mode']=='sealed' and sealed['idle'], 'empty seal')
        sql(run_fixture, 'PLATFORM_DRAINING')
        opened = intake('resume', sealed['revision'])
        sql(run_fixture + STARTED)
        identity = 'SELECT id,session_id,active_attempt_id,state FROM harniqo.runs;'
        before = sql(identity)
        require(before.endswith('|running'), 'missing running fixture')
        draining = intake('drain', opened['revision'])
        require(all(draining['workload'][k]==1 for k in ['runs','attempts','reservations','queue']), 'missing blocker')
        sql(MATRIX, 'PLATFORM_DRAINING')
        intake('seal', draining['revision'], error='PLATFORM_NOT_DRAINED')
        require(sql(identity)==before, 'drain replaced or stopped live Run')
        opened = intake('resume', draining['revision'])
        worker = json.loads((root/'config/profile.json').read_text())
        for key in ['sessionId','workspaceId','runtimeInstanceId','inputSnapshotId']:
            worker[key] = str(uuid4())
        sql(MATRIX + EXPERIMENT + """
        INSERT INTO harniqo.comparison_profiles
          SELECT t.session_id,t.configuration_revision_id,l.release_id,'{}'
          FROM harniqo.run_targets t JOIN harniqo.legacy_runtime_links l USING(session_id);
        SELECT harniqo.add_comparison_worker(session_id,release_id,profile,'%s'::jsonb)
          FROM harniqo.comparison_profiles;
        """ % json.dumps(worker))
        state = intake('drain', opened['revision'])
        require(state['workload']['comparisons']==state['workload']['trials']==1, 'missing planned work')
        require(sql(identity)==before, 'lost live identity')
        require(sql('SELECT count(*) FROM harniqo_deploy.intake_history;')=='6', 'incorrect transition audit')
        sql(SCOPE + """
        UPDATE harniqo.comparison_workspaces w SET comparison_id=j.comparison_id
          FROM harniqo.comparison_jobs j WHERE j.root_id=w.root_id;
        SELECT set_config('app.comparison_id',comparison_id::text,true) FROM harniqo.comparison_jobs;
        INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,deployment_revision_id,
          configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,required_capabilities,prompt,state,
          revision,last_seq,accepted_at)
        SELECT t.organization_id,t.project_id,t.principal_id,gen_random_uuid(),t.session_id,t.workspace_id,
          t.deployment_revision_id,t.configuration_revision_id,j.snapshot_id,t.budget_policy_id,t.execution_target_id,
          ARRAY[]::text[],'synthetic','accepted',1,1,clock_timestamp()
          FROM harniqo.run_targets t JOIN harniqo.comparison_workspaces w USING(session_id)
          JOIN harniqo.comparison_jobs j USING(comparison_id,root_id);
        UPDATE harniqo.comparison_jobs j SET run_id=r.id,session_id=r.session_id FROM harniqo.runs r
          JOIN harniqo.comparison_workspaces w USING(session_id) WHERE j.comparison_id=w.comparison_id;
        """)
        remaining = intake('status')['workload']
        require(remaining['runs']==2 and remaining['comparisons']==0, 'pre-drain candidate did not advance')
        print('Previously admitted comparison advanced in its own workspace during drain')
        print('Private operator permissions, stale revision, drain/seal/resume, Run, comparison and Trial checks OK')
        print('Live Run, Session and attempt unchanged. Queue, reservation and matrix backlog block seal.')

    # Seed a pre-bound target using the same profile as the existing recovery fixture.
    exercise(root, IMAGES['postgres'], capture=True, coordinated=suite)


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        check(Path(tmp).resolve())
