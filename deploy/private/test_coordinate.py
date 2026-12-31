"""Exercise both capture modes on disposable PostgreSQL. Storage and secret providers are simulated."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch
from uuid import uuid4

import coordinate
import live_snapshot as live
from test_database_backup import query
import bundle
import vault
from bundle import require
from test_recovery_plan import exercise


def release(folder, mode, revision='a'*40):
    folder.mkdir()
    names = [] if mode=='runner' else ['postgres','seaweed','bao']
    files = ['bundle.py','runtime.tar.gz']+[name+'.tar' for name in names]
    if names:
        (folder/'wheels').mkdir()
        files.append('wheels/synthetic.whl')
    for name in files:
        (folder/name).write_bytes(secrets.token_bytes(128))
    images = {k:dict(source=bundle.IMAGES[k],config=bundle.CONFIGS[k],id=bundle.CONFIGS[k]) for k in names}
    entry = dict(format=bundle.FORMAT,revision=revision,identity=mode,images=images,node=bundle.NODE_SHA,
                 pnpm_lock='c'*64,harbor_lock='d'*64,
                 files={name:bundle.digest(folder/name) for name in files})
    (folder/'release.json').write_text(json.dumps(entry))
    return bundle.digest(folder/'release.json')


def prepare(parent, admin):
    images, spool = parent/'images', parent/'spool'
    images.mkdir()
    spool.mkdir()
    bases = images/'bases'
    bases.mkdir()
    (bases/'base.raw').write_bytes(secrets.token_bytes(128))
    (bases/'resources.json').write_text(json.dumps(dict(format='harniqo.private.bases.v1',pins={},
                                            files={'base.raw':bundle.digest(bases/'base.raw')})))
    for name in ('api.pem','runner.pem','trust.pem','runner-issuer.key','runner-issuer.pem','runner.key',
                 'api.key','broker.key','assets.json','s3.json','bao.json','bao.pem','bao.key'):
        (admin/name).write_bytes(secrets.token_bytes(32))
    platform = vault.read(admin/'workbench.json')['platform']
    return dict(platform=platform['platform_id'],epoch=platform['platform_epoch'],spool=str(spool),
                images=str(images),controlSha256=release(images/'control','external'),
                runnerSha256=release(images/'runner','runner'),resourcesSha256=bundle.digest(bases/'resources.json'))


def online(parent, config, image, meta, guard):
    # Reuse the matching migrated cluster as the storage fixture. Give it a
    # committed row with a dirty shutdown to exercise actual WAL replay.
    volume = coordinate.pg.restore(meta.parent,bundle.digest(meta),'external',image)['database']
    run = bundle.run
    try:
        server = run('docker','run','-d','--pull=never','--network','none','-v',
                     volume+':'+coordinate.pg.DATA,image)
        try:
            query(server,'database','CREATE TABLE live_marker(n int); INSERT INTO live_marker VALUES (17)')
            run('docker','kill','--signal=KILL',server)
        finally:
            run('docker','rm','-fv',server)
        mount = 'type=volume,src='+volume+',dst=/source,readonly'

        @contextmanager
        def snapshots(_):
            def take(_):
                guard(True)
                return dict(database=mount,seaweed=mount)
            yield take

        @contextmanager
        def objects(path, helper, args):
            guard(False)
            path.mkdir()
            (path/'seaweed.tar').write_bytes(secrets.token_bytes(100))
            yield

        config['snapshotScratch'] = str(parent/'snapshots')
        with patch.object(live,'volumes',return_value={'database':'before'}) as volumes, \
                patch.object(live,'snapshots',snapshots), patch.object(coordinate.data_recovery,'object_archive',objects):
            point = coordinate.coordinate(config,stage_only=True,online=True)
            result = parent/'spool'/point['point']
            require(vault.inspect(result,config['platform'])['content']==point['content'],'wrong snapshot')
            record = vault.read(result/'config/snapshot.json')
            require(record['point']==point['point'] and record['mode']=='online','missing live capture receipt')
            target = result/'postgres'
            copy = coordinate.pg.restore(target,bundle.digest(target/'clusters.json'),'external',image)['database']
            try:
                with live.replay(image,'type=volume,src='+copy+',dst=/source,readonly',
                                 'database',record['databases']['database']) as recovered:
                    require(query(recovered,'database','SELECT n FROM live_marker')=='17','lost committed row')
            finally:
                run('docker','volume','rm',copy)
            print('online barrier released before export, isolated crash replay and verified physical restore OK',flush=True)
            before = set((parent/'spool').iterdir())
            volumes.side_effect = [{'database':'before'},{'database':'after'}]
            try:
                coordinate.coordinate(config,stage_only=True,online=True)
            except ValueError as exc:
                require('live volume' in str(exc),'unexpected failure')
            else:
                raise AssertionError('accepted changed source')
            guard(False)
            require(set((parent/'spool').iterdir())==before,'partial stage published')
            print('changed storage refused, no partial publication, write locks released')
    finally:
        run('docker','volume','rm',volume)


def test(parent, image):
    original = parent/'original'
    original.mkdir()
    admin = original/'config'
    servers = {}

    def guard(blocked):
        check = subprocess.run(['docker','exec','-u','postgres',servers['database'],'psql',
                 '-XqAtw','-v','ON_ERROR_STOP=1','-U','harniqo_admin','-d','harniqo','-c',
                 'BEGIN; LOCK TABLE harniqo.runs IN ROW EXCLUSIVE MODE NOWAIT; ROLLBACK;'],
                 capture_output=True)
        if blocked:
            require(check.returncode and b'could not obtain lock' in check.stderr,'concurrent writer not blocked')
        else:
            require(check.returncode==0,'orphaned database lock')

    def backup(server):
        servers['database'] = server
        config = dict(custody=str(uuid4()),runners={})

        def copy_objects(out, helper, expected):
            guard(True)
            out.mkdir()
            (out/'seaweed.tar').write_bytes(secrets.token_bytes(1024))

        def raft(config, site, token, root):
            (root/'raft.snap').write_bytes(secrets.token_bytes(64))
            (config/'raft-recovery.json').write_text(json.dumps(dict(cluster=str(uuid4()),
                                                        sha256=bundle.digest(root/'raft.snap'))))

        def collect(name):
            root = parent/name
            root.mkdir()
            shutil.copytree(admin,root/'config')
            return coordinate.capture(root,config,servers,image,{})

        guard(False)
        with patch.object(coordinate.control,'ADMIN',admin), \
                patch.object(coordinate.data_recovery,'stopped_volume',return_value=('vol','id','finished')) as volume, \
                patch.object(coordinate.data_recovery,'save_objects',side_effect=copy_objects), \
                patch.object(coordinate.data_recovery,'save_raft',side_effect=raft), \
                patch.object(coordinate.pg,'sources',return_value=servers):
            (parent/'snapshot-token').write_bytes(secrets.token_bytes(20))
            config['snapshotToken'] = str(parent/'snapshot-token')
            config['runners'] = {str(uuid4()):'extra-host'}
            try:
                collect('wrong-runner')
            except ValueError as e:
                require('runner inventory' in str(e),'wrong runner failure')
            else:
                raise AssertionError('undeclared Runner')
            guard(False)
            config['runners'] = {}
            config.update(prepare(parent,admin))
            with patch.object(coordinate.control,'ROOT',parent/'images/control'), patch.object(coordinate,'maintenance'), \
                    patch.object(coordinate.bundle,'verify_image',return_value=image):
                point = coordinate.coordinate(config,stage_only=True)
                online(parent,config,image,parent/"spool"/point["point"]/"postgres/clusters.json",guard)
            require(not point['workspaces'] and not point['announced'] and not (parent/'spool/ready.json').exists(),
                    'unsealed stage announced')
            result = parent/'spool'/point['point']
            require(vault.inspect(result,config['platform'])['content']==point['content'],'invalid handoff')
            print('portable stage inventoried, credentials and release inputs present, no unsealed announcement')
            meta = result/'postgres/clusters.json'
            coordinate.pg.audit(meta.parent,coordinate.digest(meta),'external')
            guard(False)
            try:
                with coordinate.freeze(server,'database',online=True):
                    guard(True)
                    time.sleep(10.2)
                    guard(False)
            except (ValueError,BrokenPipeError) as error:
                require(isinstance(error,BrokenPipeError) or 'database lock lost' in str(error),'wrong timeout')
            else:
                raise AssertionError('expired database barrier accepted')
            print('server expired stalled online barrier and rejected continuation',flush=True)
            print('migrated PostgreSQL: unexpected host refused, competing writer blocked, physical archive verified, locks released',
                  flush=True)
            with patch.object(coordinate.pg,'capture'):
                volume.side_effect = ['first','restarted']
                try:
                    collect('object-restart')
                except ValueError as e:
                    require('object storage restarted' in str(e),'wrong restart failure')
                else:
                    raise AssertionError('changed object volume accepted')
            guard(False)
            print('simulated storage restart refused and database released')

    exercise(original,image,coordinated=backup)


if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        test(Path(tmp).resolve(),sys.argv[1])
