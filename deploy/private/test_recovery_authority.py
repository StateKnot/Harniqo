"""Restore a freshly migrated database with an accepted Run and no recorded provider receipt."""
import json
import os
from pathlib import Path
import sys
import tempfile
import subprocess
from unittest.mock import patch
from uuid import uuid4

from recovery_plan import catalog

from bundle import IMAGES, require, run
import control
from database_backup import capture, restore
from recovery_authority import archive_plans, activate, bind, execute, isolate, offline, record, report
from test_recovery_plan import exercise
from vault import index, inspect, read


def rejected(action, fragment):
    try:
        action()
    except ValueError as e:
        require(fragment in str(e), 'unexpected rejection: '+str(e))
        return
    raise AssertionError('unexpected success: '+fragment)


ENROLL = """
 INSERT INTO harniqo.runner_registrations(organization_id,project_id,execution_target_id,pool_id,platform_epoch,max_capacity,token_hash)
 SELECT organization_id,project_id,execution_target_id,gen_random_uuid(),%s,1,encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex')
 FROM harniqo.hermes_execution_bindings LIMIT 1;
"""

SCOPE = """
 SELECT set_config('app.organization_id',organization_id::text,true),
        set_config('app.project_id',project_id::text,true),
        set_config('app.principal_id',principal_id::text,true) FROM harniqo.run_targets;
"""

CATALOG = """
 WITH entries AS (SELECT gen_random_uuid() AS rid,harness_release_id FROM harniqo.hermes_execution_bindings)
 INSERT INTO harniqo.runtime_releases(id,manifest)
 SELECT rid,jsonb_build_object('id',rid,'harness','hermes','profile','dedicated','integration_mode','managed_native',
        'stage','preview','harness_release_id',harness_release_id,'features',
        '{"new_session":{"status":"supported"},"tool_approval":{"status":"supported"}}'::jsonb) FROM entries;
 INSERT INTO harniqo.legacy_runtime_links
 SELECT t.session_id,t.deployment_revision_id,r.id FROM harniqo.run_targets t CROSS JOIN harniqo.runtime_releases r;
 INSERT INTO harniqo.input_snapshots(organization_id,project_id,principal_id,id)
 SELECT organization_id,project_id,principal_id,input_snapshot_id FROM harniqo.run_targets ON CONFLICT DO NOTHING;
"""

ADMISSION = """
 INSERT INTO harniqo.runs(organization_id,project_id,principal_id,id,session_id,workspace_id,deployment_revision_id,
    configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,required_capabilities,prompt,state,
    revision,last_seq,accepted_at)
 SELECT organization_id,project_id,principal_id,gen_random_uuid(),session_id,workspace_id,deployment_revision_id,
    configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,ARRAY[]::text[],'synthetic','accepted',
    1,1,clock_timestamp() FROM harniqo.run_targets;
 INSERT INTO harniqo.commands SELECT organization_id,project_id,principal_id,gen_random_uuid(),'submit_run',
    gen_random_uuid()::text,repeat('a',64),'accepted',id,now() FROM harniqo.runs;
 INSERT INTO harniqo.run_events(organization_id,project_id,principal_id,event_id,run_id,seq,persisted_at,platform)
    SELECT organization_id,project_id,principal_id,gen_random_uuid(),id,1,now(),
      '{"type":"run.status_changed","payload":{"state":"accepted","run_revision":1}}' FROM harniqo.runs;
 INSERT INTO harniqo.project_spend_revisions(organization_id,project_id,budget_policy_id,revision_id,currency,amount_limit,per_run_hold)
    SELECT organization_id,project_id,budget_policy_id,gen_random_uuid(),'USD',100,5 FROM harniqo.workbench_project_budgets;
 INSERT INTO harniqo.project_spend_accounts(organization_id,project_id,currency,revision_id)
    SELECT organization_id,project_id,currency,revision_id FROM harniqo.project_spend_revisions;
 INSERT INTO harniqo.workbench_budget_reservations(organization_id,project_id,principal_id,run_id,budget_policy_id,command_id)
    SELECT r.organization_id,r.project_id,r.principal_id,r.id,r.budget_policy_id,c.id
      FROM harniqo.runs r JOIN harniqo.commands c ON r.id=c.resource_id;
 INSERT INTO harniqo_queue.job(name,data) VALUES('harniqo-workbench-run','{}');
"""


SEED = SCOPE + CATALOG + ADMISSION

STARTED = """
 INSERT INTO harniqo.hermes_attempts
    (organization_id,project_id,principal_id,run_id,attempt_id,workspace_id,execution_target_id,
     deployment_revision_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,
     native_session_id,native_run_id,start_authorized_at)
 SELECT r.organization_id,r.project_id,r.principal_id,r.id,gen_random_uuid(),r.workspace_id,r.execution_target_id,
    r.deployment_revision_id,b.runtime_instance_id,b.harness_release_id,b.platform_epoch,b.instance_generation,
    'session','run_'||repeat('a',32),now() FROM harniqo.runs r JOIN harniqo.hermes_execution_bindings b USING(workspace_id);
 UPDATE harniqo.runs r SET active_attempt_id=h.attempt_id,started_at=clock_timestamp(),
    native_session=jsonb_build_object('native_id',h.native_session_id,'runtime_instance_id',h.runtime_instance_id,
      'instance_generation',h.instance_generation,'harness_release_id',h.harness_release_id,'workspace_id',h.workspace_id)
    FROM harniqo.hermes_attempts h WHERE h.run_id=r.id;
 SELECT harniqo.runner_status(id,'running') FROM harniqo.runs;
"""


def start_restored_database(target,site,restored):
    # Override only the test subnet. Default Docker address pools may be full.
    project = 'harniqo-recovery-'+uuid4().hex
    original = subprocess.run

    def launch(cmd, **kwargs):
        plan = json.loads(kwargs['input'])
        require(plan['volumes']['workbench-data']==dict(name=restored['database'],external=True),'wrong mount')
        plan['networks'] = dict(default=dict(ipam=dict(config=[dict(subnet='192.0.2.224/29')])))
        return original(cmd,**dict(kwargs,input=json.dumps(plan).encode()))

    def compose(*args):
        with patch.object(control,'ADMIN',target), patch.object(subprocess,'run',launch):
            control.compose(site,IMAGES,args,restored,project=project)

    try:
        compose('up','-d','--pull','never','--no-build','--wait','--wait-timeout','60')
        run('node',control.ROOT/'deploy/private/check.mjs',target,'recovered')
        print('Compose mounted the recovered database, all 8 TCP logins and latest activation matched',flush=True)
    finally:
        compose('down')


def rebuild_twice(db, target, base, receipt):
    here = Path(__file__).parent
    script = (here/'test_rebuild.sql').read_text()
    execute(db,script)
    print('desktop recovery grant, idempotency, authorization and new generation VM claim OK',flush=True)
    previous = report(db)
    workspace, binding = next(iter(catalog(db,target).items()))
    source = base/'synthetic'
    meta = source/'workspaces'/workspace
    meta.mkdir(parents=True)
    (source/'config').mkdir()
    (source/'config/workspace-bindings.json').write_text(json.dumps({workspace:binding}))
    (meta/'manifest.json').write_text(json.dumps(dict(binding=binding,sha256='a'*64)))
    receipts = base/'archives'
    receipts.mkdir()
    ticket = receipts/(workspace+'.json')
    receipt = dict(receipt,point=str(uuid4()),epoch=previous['epoch'])
    item = dict(workspace=workspace,point=receipt['point'],bytes=128,sha256='c'*64,diskSha256='a'*64)
    ticket.write_text(json.dumps(dict(item,diskSha256='b'*64)))
    rejected(lambda:archive_plans(source,receipt,receipts),'wrong source disk')
    ticket.write_text(json.dumps(item))
    payload = dict(platform=receipt['platform'],prior=previous['epoch'],epoch=str(uuid4()),generation=8,
                   config='b'*64,priorIssuer=previous['issuer'],issuer='c'*64,snapshot='d'*64,started=receipt['started'])
    sql = (here/'isolate.sql').read_text()
    rejected(lambda:execute(db,sql,dict(payload,archives={})), 'missing or mismatched')
    plans = archive_plans(source,receipt,receipts)
    rejected(lambda:execute(db,sql,dict(payload,archives={workspace:dict(plans[workspace],principal_id=str(uuid4()))})),
             'missing or mismatched')
    execute(db,sql,dict(payload,archives=plans))
    proofs = {k:'e'*64 for k,v in report(db)['checks'].items() if v['writer']}
    execute(db,(here/'activate.sql').read_text(),dict(payload,proofs=proofs))
    execute(db,ENROLL%("'"+payload['epoch']+"'::uuid"))
    execute(db,script)
    print('subsequent VM rebuild refused blank / wrong-owner data, claimed pinned workspace archive',flush=True)
    # Model the queue state before a preparer has reserved the new disk.
    execute(db,"""
      UPDATE harniqo.deployment_preparations SET vm_slot=NULL,state='queued',lease_token=NULL,
        lease_epoch=NULL,lease_until=NULL,lease_grant_id=NULL WHERE state='preparing';
    """)
    execute(db,sql,dict(payload,prior=payload['epoch'],epoch=str(uuid4()),generation=9,
                         priorIssuer=payload['issuer'],issuer='f'*64,archives={}))
    saved = json.loads(execute(db,"SELECT installation FROM harniqo.recovery_roots WHERE replacement_session_id IS NULL;"))
    require(saved==plans[workspace],'queued member lost prior restore archive')
    print('further recovery before VM claim retains the same installation pin',flush=True)


def check(base, image, started):
    point = base/'point'
    point.mkdir()
    pg = point/'postgres'
    config = point/'config'

    def backup(server):
        execute(server,SEED+ENROLL%'platform_epoch'+(STARTED if started else ''))
        return capture(pg,{'database':server},image)

    checksum = exercise(point,image,backup)
    platform = read(config/'workbench.json')['platform']
    for name in ('api.key','runner.key','runner-issuer.key','api.pem','runner.pem','runner-issuer.pem','trust.pem',
                 'broker.key','assets.json'):
        (config/name).write_bytes(os.urandom(32))
    site = read(config/'deployment.json')['site']
    del site['objects'], site['openbao']
    site.update(identity=read(Path(__file__).with_name('external.example.json')),databasePort=10096)
    (config/'site.json').write_text(json.dumps(site))
    (config/'deployment.json').write_text(json.dumps(dict(read(config/'deployment.json'),site=site)))
    (point/'release.json').write_text(json.dumps(dict(revision=platform['build_id'],identity='external')))
    for name in ('objects','images','workspaces'):
        (point/name).mkdir()
        if name!='workspaces':
            (point/name/'example').write_bytes(os.urandom(32))
    index(point)
    receipt = dict(inspect(point,platform['platform_id']),snapshot='a'*64)
    target = base/'activation'
    volume = restore(pg,checksum,'external',image)['database']
    try:
        with offline(volume,checksum,image) as db:
            isolate(db,point,receipt,target,7)
            status = report(db)
            require(not status['activated'] and status['epoch']!=platform['platform_epoch'], 'epoch not advanced')
            require(execute(db,"SELECT count(*) FROM pg_roles WHERE rolcanlogin;")=='1','retained service role')
            require(execute(db,"SELECT count(*) FROM harniqo.runner_registrations WHERE revoked_at IS NULL;")=='0',
                    'retained runner')
            require(execute(db,"SELECT count(*) FROM harniqo.hermes_execution_bindings WHERE enabled;")=='0',
                    'binding not retired')
            evidence = dict(epoch=status['epoch'],proofs={})
            rejected(lambda:activate(db,target,evidence),'incomplete stop')
            rejected(lambda:bind(db,target,receipt,dict(database=volume)),'inactive')
            if started:
                evidence['proofs'] = {k:'e'*64 for k,v in status['checks'].items() if v['writer'] and not k.startswith('attempt/')}
                rejected(lambda:activate(db,target,evidence),'incomplete stop')
                require(execute(db,"SELECT released_at IS NULL FROM harniqo.hermes_attempts;")=='t','premature release')
            require(execute(db,"SELECT state FROM harniqo.runs;")==('running' if started else 'accepted'), 'premature execution or release')
            print('offline rotation barrier survives missing writer evidence',flush=True)
        with offline(volume,checksum,image) as db:
            require(report(db)==status,'isolation did not survive restart')
            evidence['proofs'] = {k:'e'*64 for k,v in status['checks'].items() if v['writer']}
            require(len(evidence['proofs'])==2+started,'missing runner inventory')
            key = target/'worker.database-url'
            original = key.read_bytes()
            key.write_bytes((config/key.name).read_bytes())
            rejected(lambda:activate(db,target,evidence),'authority configuration changed')
            key.write_bytes(original)
            activate(db,target,evidence)
            if started:
                require(execute(db,"SELECT released_at IS NOT NULL FROM harniqo.hermes_attempts;")=='t','orphan writer')
            rejected(lambda:activate(db,target,evidence),'already activated')
            require(execute(db,"SELECT state FROM harniqo.runs;")=='failed','run not terminal')
            require(execute(db,"SELECT state FROM harniqo_queue.job;")=='cancelled','job replay')
            require(execute(db,"SELECT state FROM harniqo.run_spend_holds;")=='awaiting_bill','hold released')
            require(execute(db,"SELECT held,awaiting_bills FROM harniqo.project_spend_accounts;")=='5|1','charge drift')
            require(execute(db,"SELECT count(*) FROM pg_roles WHERE rolcanlogin;")=='8','missing login')
            require(execute(db,"SELECT count(*) FROM pg_authid WHERE rolcanlogin AND rolpassword LIKE 'SCRAM-SHA-256$%';")=='8',
                    'missing SCRAM credentials')
            rejected(lambda:execute(db,'UPDATE harniqo.hermes_execution_bindings SET enabled=true;'),'obsolete execution authority')
            rejected(lambda:execute(db,ENROLL%'platform_epoch'),'obsolete execution authority')
            execute(db,ENROLL%("'"+status['epoch']+"'::uuid"))
            decision = dict(epoch=status['epoch'],reference='gap/'+status['platform'],outcome='disputed',evidence='b'*64)
            record(db,decision)
            record(db,decision)
            rejected(lambda:record(db,dict(decision,outcome='unused')),'conflicting decision')
            require(len(report(db)['checks'][decision['reference']]['decisions'])==1,'duplicate evidence')
            rejected(lambda:bind(db,target,receipt,{}),'incomplete recovery volume set')
            rejected(lambda:bind(db,target,dict(receipt,database='0'*64),dict(database=volume)),'wrong recovery volume')
            bind(db,target,receipt,dict(database=volume))
            binding = read(target/'deployment.json')['recovery']
            restored = control.recovery_volumes(site,binding,read(target/'workbench.json')['platform'])
            require(not catalog(db,target),'unexpected recovered workspace')
            print('recovery volume binding and next inventory verified')
            print('old Runner denied, new epoch accepted, previous job cancelled, budget retained and review idempotent')
            if not started:
                rebuild_twice(db,target,base,receipt)
        if started:
            start_restored_database(target,site,restored)
    finally:
        run('docker','volume','rm',volume)


if __name__ == '__main__':
    os.umask(0o077)
    for started in (False, True):
        print('native start authorized:',started,flush=True)
        with tempfile.TemporaryDirectory() as tmp:
            check(Path(tmp).resolve(),sys.argv[1],started)
