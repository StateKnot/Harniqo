"""Collect one sealed recovery point during a private site's approved write freeze."""
import argparse
from contextlib import contextmanager, ExitStack
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile

import backup_job
import bundle
from bundle import require, run, digest
import control
import data_recovery
import database_backup as pg
import recovery_plan
import vault

sys.path.insert(0,str(control.ROOT))
from scripts.deploy.workspace_snapshot import fleet

# The service window is established by the operator. Fail immediately on any
# competing writer. No DDL, termination of backends, or changes to login roles.
HOLD = """
BEGIN;
SET LOCAL idle_in_transaction_session_timeout='60min';
SET LOCAL lock_timeout='5s';
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT n.nspname,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p') AND n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
    ORDER BY c.oid
  LOOP
    EXECUTE format('LOCK TABLE ONLY %I.%I IN SHARE MODE NOWAIT',t.nspname,t.relname);
  END LOOP;
END $$;
SELECT pg_current_xact_id();
"""

HOSTS = """
SELECT coalesce(json_agg(json_build_object('runner',h.runner_id,'epoch',h.platform_epoch,
  'organization',h.organization_id,'project',h.project_id,'base',h.pins->>'base_sha256',
  'manifest',h.pins->>'base_manifest_sha256')), '[]')
FROM harniqo.vm_preparation_hosts h JOIN harniqo.runner_registrations r USING(runner_id)
WHERE r.revoked_at IS NULL
"""


@contextmanager
def freeze(server, cluster):
    user,database = pg.CLUSTERS[cluster]
    command = ['docker','exec','-i','-u','postgres',server,'psql','-XqAtw','-U',user,
               '-d',database,'-v','ON_ERROR_STOP=1']
    with subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as session:
        try:
            session.stdin.write(HOLD.encode())
            session.stdin.flush()
            xid = session.stdout.readline(64).strip()
            require(xid.isdigit(),'database not quiescent')
            yield
            session.stdin.write(b'SELECT pg_current_xact_id();\nROLLBACK;\n')
            session.stdin.close()
            require(session.stdout.readline(64).strip()==xid and session.wait(timeout=30)==0,
                    'database lock lost')
        finally:
            if not session.stdin.closed:
                try:
                    session.stdin.close()
                except BrokenPipeError:
                    pass
            try:
                session.wait(timeout=10)
            except subprocess.TimeoutExpired:
                session.kill()


def check_hosts(server, aliases, root, pins):
    rows = json.loads(run('docker','exec','-u','postgres',server,'psql','-XqAtw','-U','harniqo_admin',
                          '-d','harniqo','-v','ON_ERROR_STOP=1','-c',HOSTS))
    scope = vault.read(root/'config/profile.json')
    bindings = vault.read(root/'config/workspace-bindings.json')
    require(set(aliases) == {r['runner'] for r in rows} | {b['runner_id'] for b in bindings.values()},
            'incomplete runner inventory')
    for row in rows:
        require((row['organization'],row['project'],row['epoch']) ==
                (scope['organizationId'],scope['projectId'],scope['platformEpoch']) and
                row['base']==pins['workspace'] and row['manifest']==pins['manifest'], 'wrong runner scope or base')
    return bindings


def unchanged(source, dest):
    before = vault.inventory(source.parent,source.name,'')['files']
    after = vault.inventory(dest,'config','')['files']
    for name in ('workspace-bindings.json','raft-recovery.json'):
        after.pop(name,None)
    require(before == after, 'control configuration changed')


def capture(root, spec, servers, image, pins):
    config = root/'config'
    site = vault.read(config/'site.json')
    identity = site['identity']['mode']
    require(set(servers)==(set(pg.CLUSTERS) if identity=='standalone' else {'database'}),
            'missing database cluster')
    require('objects' in site,'external object stores require a coordinated provider export')
    expected = vault.read(config/'deployment.json').get('recovery',{}).get('volumes',{}).get('seaweed')
    cold = data_recovery.stopped_volume('harniqo-private-data',expected)
    with ExitStack() as stack:
        for key, server in sorted(servers.items()):
            stack.enter_context(freeze(server,key))
        database = servers['database']
        point = recovery_plan.begin(root,database,spec['custody'])
        bindings = check_hosts(database,spec['runners'],root,pins)
        with fleet(spec['runners'],point,bindings,root/'workspaces'):
            for workspace in bindings:
                disk = vault.read(root/'workspaces'/workspace/'manifest.json')['disk']
                require((disk['base_sha256'],disk['base_manifest_sha256'])==(pins['workspace'],pins['manifest']),
                        'workspace base missing from release')
            if 'openbao' in site:
                data_recovery.save_raft(config,site,Path(spec['snapshotToken']),root)
            data_recovery.save_objects(root/'objects',image,expected=expected)
            recovery_plan.compare(root,database)
            pg.capture(root/'postgres',servers,image)
            require(servers == pg.sources(identity), 'database container changed')
            recovery_plan.compare(root,database)
            require(cold == data_recovery.stopped_volume('harniqo-private-data',expected),
                    'object storage restarted')
            unchanged(control.ADMIN,root)
    return point


def images(root, spec, release):
    source = Path(spec['images'])
    vault.entries(source)
    require({p.name for p in source.iterdir()} == {'control','runner','bases'}, 'unexpected release archive')
    destination = root/'images'
    shutil.copytree(source,destination,symlinks=True)
    vault.entries(destination)
    require(bundle.verify(destination/'control',spec['controlSha256']) == release, 'wrong control release')
    runner = bundle.verify(destination/'runner',spec['runnerSha256'])
    require(runner['identity']=='runner' and runner['revision']==release['revision'], 'wrong runner release')
    bases = destination/'bases'
    require(digest(bases/'resources.json') == spec['resourcesSha256'], 'wrong VM release')
    resources = vault.read(bases/'resources.json')
    require(resources['format']=='harniqo.private.bases.v1' and resources['files'] and
            {str(p.relative_to(bases)):digest(p) for p in bases.rglob('*') if p.is_file()
             and p!=bases/'resources.json'} == resources['files'], 'VM release files changed')
    return resources['pins']


@contextmanager
def staging(spool, stage_only):
    """Private Btrfs staging subvolume. Never modify or remove a published point."""
    with tempfile.TemporaryDirectory(dir=spool) as tmp:
        stage = Path(tmp)/'data'
        if stage_only:
            stage.mkdir(mode=0o700)
            yield stage
            return
        run('btrfs','subvolume','create',stage)
        try:
            stage.chmod(0o700)
            yield stage
        finally:
            run('btrfs','subvolume','delete',stage)


def maintenance():
    # Never stop a serving unit or block its writes as a side effect of scheduling.
    for unit in (control.API, control.RUNNER):
        state = run('systemctl','show','--value','--property=ActiveState',unit)
        require(state == 'inactive','write services must be stopped during maintenance')


def coordinate(spec, *, stage_only=False):
    release = vault.read(control.ROOT/'release.json')
    spool = Path(spec['spool'])
    pg.private(spool)
    pg.private(control.ADMIN)
    require(release['identity'] in ('external','standalone') and
            digest(control.ROOT/'release.json') == spec['controlSha256'], 'unexpected installed release')
    for path in (control.ADMIN,Path(spec['images']),control.ROOT):
        require(path!=spool and path not in spool.parents and spool not in path.parents, 'overlapping paths')
    if 'openbao' in vault.read(control.ADMIN/'site.json'):
        credential = Path(spec['snapshotToken'])
        require(all(path not in credential.parents for path in (control.ADMIN,spool,Path(spec['images']),control.ROOT)),
                'keep snapshot token separate')
        control.secure(credential)
    image = bundle.verify_image(release['images']['postgres'])
    maintenance()
    with staging(spool,stage_only) as root:
        pins = images(root,spec,release)
        shutil.copyfile(control.ROOT/'release.json',root/'release.json')
        vault.entries(control.ADMIN)
        shutil.copytree(control.ADMIN,root/'config',symlinks=True)
        vault.entries(root/'config')
        vault.require_startup_files(root)
        platform = vault.read(root/'config/workbench.json')['platform']
        require(platform['platform_id']==spec['platform'] and platform['platform_epoch']==spec['epoch']
                and platform['build_id']==release['revision'], 'wrong control identity')
        servers = pg.sources(release['identity'])
        point = capture(root,spec,servers,image,pins)
        maintenance()
        control.write(root/'config/recovery-nodes.json',dict(point=point['id'],runners=sorted(spec['runners'])))
        vault.index(root)
        receipt = vault.inspect(root,spec['platform'])
        target = spool/point['id']
        require(not os.path.lexists(target),'existing snapshot')
        if stage_only:
            # For snapshot providers other than Btrfs. A writable directory is
            # never advertised to the backup host by this operation.
            root.rename(target)
        else:
            run('btrfs','subvolume','snapshot','-r',root,target)
            require(run('btrfs','property','get','-ts',target,'ro')=='ro=true', 'snapshot is writable')
            backup_job.announce(target)
    return dict(point=point['id'],announced=not stage_only, started=point['started'],workspaces=len(point['workspaces']),
                runners=len(spec['runners']),content=receipt['content'])


if __name__=='__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('plan',type=Path)
    parser.add_argument('--maintenance-window',action='store_true',required=True)
    parser.add_argument('--stage-only',action='store_true',help='stage for a separate storage snapshot provider')
    args = parser.parse_args()
    os.umask(0o077)
    require(os.getuid()==0 and control.ROOT.is_relative_to('/opt'),'installed control node required')
    def timeout(*_):
        raise TimeoutError('maintenance snapshot expired')
    signal.signal(signal.SIGALRM,timeout)
    with open('/run/harniqo-private.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
        signal.alarm(3600)
        print(json.dumps(coordinate(json.loads(control.secure(args.plan)),stage_only=args.stage_only)))
