"""Restore one real workbench file task into two new disposable Docker volumes."""
import argparse
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
from uuid import uuid4

import control
import services
from bundle import IMAGES, digest, require, run
from data_recovery import save_objects, fresh, import_objects
from database_backup import DATA, capture, restore
from test_database_backup import query, stop


def exercise(root, mode):
    project = 'harniqo-m102-' + secrets.token_hex(8)
    site = {'objects': dict(port=10095, bucket='harniqo-test')}
    control.write(root/'profile.json', dict(organizationId=str(uuid4()), projectId=str(uuid4())))
    control.write(root/'site.json', site)
    services.prepare(root, site, control.write)
    helper = IMAGES['postgres']
    servers, volumes = {}, {}
    os.environ['POSTGRES_PASSWORD'] = secrets.token_hex(24)

    def compose(*args):
        services.compose(root, site, IMAGES, args, project,
                         restored={'seaweed': volumes['seaweed']} if 'seaweed' in volumes else None,
                         subnets={'seaweed': '192.0.2.216/29'})

    def start():
        compose('up', '-d', '--pull', 'never', '--no-build', '--wait', '--wait-timeout', '100')
        action = 'restored-objects' if volumes else 'objects'
        subprocess.run(['node', 'deploy/private/check.mjs', root, action], check=True, timeout=90)
        mount = ['-v', volumes['database'] + ':' + DATA] if volumes else ['--tmpfs', DATA + ':rw,size=512m']
        servers['database'] = run('docker', 'run', '--pull=never', '--rm', '-d', *mount,
                                  '-p', '127.0.0.1:10092:5432', '-e', 'POSTGRES_USER=harniqo_admin',
                                  '-e', 'POSTGRES_DB=harniqo', '-e', 'POSTGRES_PASSWORD', helper)
        query(servers['database'], 'database', 'SELECT 1' if volumes else
              'CREATE DATABASE harniqo_workbench_route_test')

    def shutdown():
        try:
            if servers:
                stop(servers)
        finally:
            compose('down', '--volumes')

    try:
        start()
        env = {key: os.environ[key] for key in ('PATH', 'HOME', 'TMPDIR', 'HARNIQO_TEST_HARBOR_PYTHON')
               if key in os.environ}
        env['HARNIQO_TEST_STORAGE_POINT'] = str(root)
        env['HARNIQO_TEST_RESTORE_MODE'] = mode
        env['HARNIQO_TEST_POSTGRES_URL'] = ('postgresql://harniqo_admin:' + os.environ['POSTGRES_PASSWORD']
                                            + '@127.0.0.1:10092/harniqo_workbench_route_test')
        subprocess.run(['node', '--test', 'apps/control-plane/workbench-routes.integration.ts'],
                       env=env, check=True, timeout=155)
        require((root/'expected.json').is_file(), 'missing source task')
        # All application writers have exited before either archive is taken.
        compose('stop', '-t', '60', 'seaweed')
        save_objects(root/'objects', helper, project)
        archive = root/'objects/seaweed.tar'
        checksum = digest(archive)
        manifest = capture(root/'postgres', servers, helper)
    finally:
        shutdown()
    require(not run('docker', 'volume', 'ls', '-q', '--filter', 'name=' + project + '_seaweed'),
            'source volume still exists')
    print('Source servers and source volumes removed', flush=True)
    try:
        volumes.update(restore(root/'postgres', manifest, 'external', helper))
        with fresh(helper, '1000:1000', 'seaweed', checksum) as volume:
            require(digest(archive) == checksum, 'object archive changed')
            import_objects(volume, archive, helper)
        volumes['seaweed'] = volume
        try:
            start()
            subprocess.run(['node', 'deploy/private/test_file_recovery.mjs', root, mode], check=True, timeout=90)
        finally:
            shutdown()
    finally:
        if volumes:
            run('docker', 'volume', 'rm', *volumes.values())


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', choices=['private', 'saas'], default='private')
    args = parser.parse_args()
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir=Path.cwd()/'.state') as directory:
        exercise(Path(directory), args.mode)
