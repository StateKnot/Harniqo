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

from backup_job import save
from bundle import IMAGES, digest, require, run
from retention_checkpoint import checkpoint
import control
from database_backup import capture, restore
from recovery_authority import activation_sql, archive_plans, activate, bind, execute, isolate, offline, record, report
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
    execute(db,activation_sql(),dict(payload,proofs=proofs,approval=dict(sha256='8'*64,coverage='7'*64),
                                    inventory=checkpoint(db,payload['platform'],payload['prior'])))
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


EXPECTED={'history':1,'traces':1,'audit':1,'comparison':1,'inputs':1,'objects':2}
BEFORE_BACKUP="""
 INSERT INTO harniqo.output_approvals(id,organization_id,project_id,principal_id,run_id,attempt_id,
    runtime_instance_id,instance_generation,platform_epoch,lease_generation,native_run_id,prompt_id,
    generation,parameters_sha256,summary,expires_at,state,actor,command_id)
 SELECT gen_random_uuid(),organization_id,project_id,principal_id,id,gen_random_uuid(),gen_random_uuid(),1,
    gen_random_uuid(),1,'private-native-id',repeat('a',32),1,repeat('e',64),'synthetic summary',now(),
    'denied',principal_id,gen_random_uuid() FROM harniqo.runs;
 INSERT INTO harniqo.comparisons(id,organization_id,project_id,principal_id,request_key,plan)
 SELECT gen_random_uuid(),organization_id,project_id,principal_id,'comparison-fixture',jsonb_build_object(
   'organization_id',organization_id,'project_id',project_id,'candidates','[{},{}]'::jsonb,'draft','{}'::jsonb,
   'blockers','[]'::jsonb,'snapshot_sha256',repeat('a',64)) FROM harniqo.runs;
 INSERT INTO harniqo.comparison_jobs(comparison_id,root_id,ordinal,organization_id,project_id,
   principal_id,snapshot_id,session_id,run_id)
 SELECT c.id,r.session_id,1,r.organization_id,r.project_id,r.principal_id,r.input_snapshot_id,r.session_id,r.id
   FROM harniqo.comparisons c CROSS JOIN harniqo.runs r;
 INSERT INTO harniqo.comparison_reviews(organization_id,project_id,author_id,comparison_id,request_key,review)
 SELECT organization_id,project_id,principal_id,id,gen_random_uuid()::text,
   jsonb_build_object('kind','note','root_id',(SELECT session_id FROM harniqo.runs),'reason','synthetic review','task_scope','fixture')
   FROM harniqo.comparisons;
 INSERT INTO harniqo.workbench_uploads(organization_id,project_id,principal_id,id,
   request_key,request_hash,filename,media_type,size_bytes,sha256,state,expires_at)
 SELECT organization_id,project_id,principal_id,gen_random_uuid(),gen_random_uuid()::text,repeat('a',64),
   'synthetic.txt','text/plain',11,repeat('b',64),'prepared',now()+interval '1 hour' FROM harniqo.runs;
 INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,purpose,
   upload_id,run_id,attempt_id,filename,size_bytes,sha256,published_at,writer_until)
 SELECT u.organization_id,u.project_id,u.principal_id,concat_ws('/','harniqo',u.organization_id,u.project_id,
   u.principal_id,gen_random_uuid()),kind,CASE WHEN kind='input' THEN u.id END,
   CASE WHEN kind='artifact' THEN r.id END,CASE WHEN kind='artifact' THEN gen_random_uuid() END,
   u.filename,u.size_bytes,u.sha256,now(),now()-interval '1 minute'
 FROM harniqo.workbench_uploads u CROSS JOIN harniqo.runs r CROSS JOIN (VALUES('input'),('artifact')) kinds(kind);
 UPDATE harniqo.workbench_uploads u SET state='ready',verified_at=now(),object_key=o.object_key
   FROM harniqo.workbench_objects o WHERE o.upload_id=u.id;
 INSERT INTO harniqo.input_snapshot_files SELECT r.organization_id,r.project_id,r.principal_id,
   r.input_snapshot_id,u.id,0 FROM harniqo.runs r CROSS JOIN harniqo.workbench_uploads u;
 INSERT INTO harniqo.workbench_artifacts(organization_id,project_id,principal_id,id,run_id,attempt_id,
   filename,media_type,size_bytes,sha256,object_key)
 SELECT organization_id,project_id,principal_id,gen_random_uuid(),run_id,attempt_id,filename,'text/plain',
   size_bytes,sha256,object_key FROM harniqo.workbench_objects WHERE purpose='artifact';
"""
AFTER_BACKUP="""
 SELECT harniqo.runner_status(id,'failed','') FROM harniqo.runs;
 SELECT harniqo.remove_reports(jsonb_build_array(jsonb_build_object(
   'id',id,'kind','comparison','runs',1,'reviews',1))) FROM harniqo.comparisons;
 SELECT harniqo.remove_content('audit',jsonb_build_object('items',jsonb_build_array(jsonb_build_array(id,1)),
   'changed',1)) FROM harniqo.runs;
 SET LOCAL ROLE harniqo_migrator;
 SELECT harniqo.remove_files('inputs',jsonb_build_array(jsonb_build_array(o.id,o.upload_id,jsonb_build_array(r.id))))
   FROM harniqo.workbench_objects o CROSS JOIN harniqo.runs r WHERE o.purpose='input';
 SELECT harniqo.remove_files('artifacts',jsonb_build_array(jsonb_build_array(o.id,a.id,jsonb_build_array(a.run_id))))
   FROM harniqo.workbench_objects o JOIN harniqo.workbench_artifacts a USING(object_key);
 RESET ROLE;
 SELECT harniqo.remove_content('history',jsonb_build_object('items',jsonb_build_array(jsonb_build_array(id,1)),
   'changed',1,'ranges',jsonb_build_array(jsonb_build_array(id,0,last_seq)))) FROM harniqo.runs;
"""
REDACTED="""
 SELECT history_removed_at IS NOT NULL AND prompt<>'synthetic' AND output_text=''
   AND NOT EXISTS(SELECT FROM harniqo.output_approvals)
   AND NOT EXISTS(SELECT FROM harniqo.comparison_reviews)
   AND NOT EXISTS(SELECT FROM harniqo.retained_reports)
   AND NOT EXISTS(SELECT FROM harniqo.workbench_artifacts)
   AND NOT EXISTS(SELECT FROM harniqo.input_snapshot_files)
   AND EXISTS(SELECT FROM harniqo.input_snapshots WHERE removed_at IS NOT NULL)
   AND (SELECT count(*) FROM harniqo.file_removals)=2
   AND (SELECT count(*) FROM harniqo.workbench_objects WHERE state='deleting')=2
   AND NOT EXISTS(SELECT FROM harniqo.run_events) FROM harniqo.runs;
"""


def check(base, image, started):
    point = base/'point'
    point.mkdir()
    pg = point/'postgres'
    config = point/'config'

    inventory=base/'removals.json'

    def backup(server):
        execute(server,SEED+ENROLL%'platform_epoch'+(STARTED+BEFORE_BACKUP if started else ''))
        checksum=capture(pg,{'database':server},image)
        platform=read(config/'workbench.json')['platform']
        if started:
            execute(server,AFTER_BACKUP)
        facts=checkpoint(server,platform['platform_id'],platform['platform_epoch'])
        save(inventory,facts)
        require('synthetic' not in inventory.read_text(),'leaked business data')
        return checksum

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
            rejected(lambda:activate(db,target,evidence),'independent removal inventory')
            evidence['retention']=dict(sha256='c'*64,coverage='b'*64)
            rejected(lambda:activate(db,target,evidence,inventory),'digest mismatch')
            evidence['retention']['sha256']=digest(inventory)
            missing=dict(evidence,retention=dict(sha256=digest(inventory)))
            rejected(lambda:activate(db,target,missing,inventory,preview=True),'coverage evidence required')
            for field,value,expected in [('epoch',status['epoch'],'wrong removal inventory'),
                                         ('cluster','1','wrong removal inventory or approval'),
                                         ('captured','2000-01-01T00:00:00+00:00','outside recovery window')]:
                bad=base/('wrong-'+field+'.json')
                save(bad,dict(read(inventory),**{field:value}))
                wrong=dict(evidence,retention=dict(sha256=digest(bad),coverage='b'*64))
                rejected(lambda:activate(db,target,wrong,bad,preview=True),expected)
            if started:
                bad=base/'wrong-org.json'
                tampered=read(inventory)
                tampered['entries'][0]['org']=str(uuid4())
                save(bad,tampered)
                wrong=dict(evidence,retention=dict(sha256=digest(bad),coverage='b'*64))
                rejected(lambda:activate(db,target,wrong,bad,preview=True),'removal identity mismatch')
                bad=base/'missing-traces.json'
                tampered=read(inventory)
                tampered['entries']=[x for x in tampered['entries'] if x['kind']!='traces']
                save(bad,tampered)
                wrong=dict(evidence,retention=dict(sha256=digest(bad),coverage='b'*64))
                rejected(lambda:activate(db,target,wrong,bad),'missing replay removal')
                require(execute(db,"SELECT count(*) FROM harniqo.comparison_reviews;")=='1',
                        'failed activation did not roll back prior removals')
            preview=activate(db,target,evidence,inventory,preview=True)
            require(report(db)==status and execute(db,'SELECT count(*) FROM pg_roles WHERE rolcanlogin;')=='1',
                    'preview opened site')
            require(execute(db,"SELECT prompt FROM harniqo.runs;")=='synthetic','preview committed removal')
            activate(db,target,evidence,inventory)
            require(report(db)['retention']==preview,'activation differs from preview')
            require(preview['replayed']==(EXPECTED if started else {}),'unexpected replay '+str(preview))
            if started:
                require(execute(db,REDACTED)=='t','restored removed content')
            print('independent removal inventory, rollback and replay OK',preview['replayed'],flush=True)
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
