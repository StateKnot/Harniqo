"""Exercise maintenance locks against all migrations on disposable PostgreSQL, not a real deployment."""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
from unittest.mock import patch
from uuid import uuid4

import coordinate
import bundle
import vault
from bundle import require
from test_recovery_plan import exercise


def release(folder, mode):
    folder.mkdir()
    names = [] if mode=='runner' else ['postgres','seaweed','bao']
    files = ['bundle.py','runtime.tar.gz']+[name+'.tar' for name in names]
    if names:
        (folder/'wheels').mkdir()
        files.append('wheels/synthetic.whl')
    for name in files:
        (folder/name).write_bytes(secrets.token_bytes(128))
    images = {k:dict(source=bundle.IMAGES[k],config=bundle.CONFIGS[k],id=bundle.CONFIGS[k]) for k in names}
    entry = dict(format=bundle.FORMAT,revision='a'*40,identity=mode,images=images,node=bundle.NODE_SHA,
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
            require(not point['workspaces'] and not point['announced'] and not (parent/'spool/ready.json').exists(),
                    'unsealed stage announced')
            result = parent/'spool'/point['point']
            require(vault.inspect(result,config['platform'])['content']==point['content'],'invalid handoff')
            print('portable stage inventoried, credentials and release inputs present, no unsealed announcement')
            meta = result/'postgres/clusters.json'
            coordinate.pg.audit(meta.parent,coordinate.digest(meta),'external')
            guard(False)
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
