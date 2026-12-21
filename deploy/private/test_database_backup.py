"""Exercise physical backups with disposable offline PostgreSQL servers, no published ports."""
import os
from pathlib import Path
import secrets
import shutil
from uuid import uuid4
import subprocess
import sys
import tempfile
import time

from database_backup import CLUSTERS, DATA, capture, restore, require, run


def start(image, user, database, volume=None):
    mount = ['-v', volume + ':' + DATA] if volume else ['--tmpfs', DATA + ':rw,size=256m']
    return run('docker', 'run', '--pull=never', '--rm', '-d', '--network', 'none',
               *mount, '-e', 'POSTGRES_USER=' + user, '-e', 'POSTGRES_DB=' + database,
               '-e', 'POSTGRES_PASSWORD', image)


def query(container, name, sql):
    user, database = CLUSTERS[name]
    for _ in range(100):
        if subprocess.run(['docker', 'exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', user, '-d', database],
                          stdout=subprocess.DEVNULL).returncode == 0:
            return run('docker', 'exec', '-u', 'postgres', container, 'psql', '-XAtw', '-v', 'ON_ERROR_STOP=1',
                       '-U', user, '-d', database, '-c', sql)
        time.sleep(0.2)
    raise ValueError('test server timed out')


def stop(servers):
    run('docker', 'stop', '-t', '5', *servers.values())
    # --rm releases mounted volumes asynchronously, after stop returns.
    for container in servers.values():
        for _ in range(60):
            if not run('docker', 'ps', '-aq', '--filter', 'id=' + container):
                break
            time.sleep(0.2)
        else:
            raise ValueError('test container still present')
    servers.clear()


def roundtrip(root, binary, servers, image):
    from test_vault import fixture
    from vault import Vault
    platform = str(uuid4())
    source, target = root/'site', root/'recovered'
    fixture(source, platform)
    shutil.rmtree(source/'postgres')
    capture(source/'postgres', servers, image)
    password = root/'password'
    password.write_text(secrets.token_hex(32))
    vault = Vault(binary, str(root/'repo'), password, platform)
    vault.run('init')
    receipt = vault.publish(source)
    stop(servers)
    shutil.rmtree(source)
    vault.recover(receipt, target)
    print('recovered physical archives from encrypted repository without original volumes or staging')
    return target/'postgres', receipt['database']


def exercise(root, image, binary=None):
    servers, volumes, expected = {}, {}, {}
    target = root/'snapshot'
    try:
        for name, (user, database) in CLUSTERS.items():
            servers[name] = start(image, user, database)
            expected[name] = secrets.token_hex(12)
            query(servers[name], name, f"""CREATE ROLE reader NOLOGIN;
                CREATE TABLE probe(id text PRIMARY KEY);
                INSERT INTO probe VALUES ('{expected[name]}');
                GRANT SELECT ON probe TO reader;""")
        if binary:
            target, sha = roundtrip(root, binary, servers, image)
        else:
            sha = capture(target, servers, image)
            stop(servers)
        volumes = restore(target, sha, 'standalone', image)
        for name, volume in volumes.items():
            servers[name] = start(image, *CLUSTERS[name], volume)
            require(query(servers[name], name, """SELECT id, has_table_privilege('reader','probe','SELECT'),
                    has_table_privilege('reader','probe','DELETE') FROM probe""") == expected[name]+'|t|f',
                    'data or role mismatch')
            print(name, 'fresh volume recovered after original removed, rows and grants intact', flush=True)
        with (target/'identity.tar').open('r+b') as archive:
            archive.seek(4096)
            archive.write(b'changed')
        for checksum, identity, expected_error in [(sha, 'external', 'incomplete database set'),
                ('0'*64, 'standalone', 'database manifest mismatch'), (sha, 'standalone', 'database archive mismatch')]:
            try:
                restore(target, checksum, identity, image)
            except ValueError as error:
                require(str(error) == expected_error, 'wrong rejection')
            else:
                raise AssertionError('unexpected restore')
        print('wrong mode, untrusted manifest and damaged archive rejected')
    finally:
        if servers:
            stop(servers)
        if volumes:
            run('docker', 'volume', 'rm', *volumes.values())


if __name__ == '__main__':
    os.umask(0o077)
    os.environ['POSTGRES_PASSWORD'] = secrets.token_hex(24)
    with tempfile.TemporaryDirectory() as temp:
        exercise(Path(temp).resolve(), sys.argv[1], Path(sys.argv[2]) if len(sys.argv) > 2 else None)
