"""Cold SeaweedFS volume capture and isolated restore of object and Raft snapshots."""
import argparse
from contextlib import contextmanager, ExitStack
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import subprocess
import tempfile
import time
from uuid import UUID, uuid4

from bundle import CONFIGS, IMAGES, digest, require, run, verify_image
from control import secure
from database_backup import private
from services import request
from vault import inspect, read, regular

ISOLATED = ['--network', 'none', '--pull=never', '--security-opt=no-new-privileges', '--cap-drop=ALL']


def stopped_volume(project, expected=None):
    ids = run('docker', 'ps', '-aq', '--no-trunc', '--filter', 'label=com.docker.compose.project='+project,
              '--filter', 'label=com.docker.compose.service=seaweed').splitlines()
    require(len(ids) == 1, 'one stopped SeaweedFS container required')
    state = json.loads(run('docker', 'inspect', '-f', '{{json .State}}', ids[0]))
    require(state['Status'] == 'exited' and state['ExitCode'] == 0, 'cleanly stop SeaweedFS first')
    mounts = json.loads(run('docker', 'inspect', '-f', '{{json .Mounts}}', ids[0]))
    volumes = [m['Name'] for m in mounts if m['Destination'] == '/data' and m['Type'] == 'volume']
    require(volumes == [expected or project+'_seaweed'] and not run('docker', 'ps', '-q', '--filter', 'volume='+volumes[0]),
            'unexpected or busy object volume')
    return volumes[0], ids[0], state['FinishedAt']


def save_objects(directory, helper, project='harniqo-private-data', expected=None):
    private(directory.parent)
    before = stopped_volume(project,expected)
    with object_archive(directory,helper,['-v',before[0]+':/source:ro']):
        require(before == stopped_volume(project,expected), 'object volume changed during backup')


@contextmanager
def object_archive(directory, helper, mount):
    private(directory.parent)
    with tempfile.TemporaryDirectory(dir=directory.parent) as tmp:
        archive = Path(tmp)/'seaweed.tar'
        with archive.open('xb') as out:
            subprocess.run(['docker', 'run', '--rm', *ISOLATED, '--user', '1000:1000', *mount, '--entrypoint', 'sh', helper, '-ec',
                            'cd /source; test -n "$(ls -A)"; exec tar -Scf - .'],
                           stdin=subprocess.DEVNULL, stdout=out, check=True)
            out.flush()
            os.fsync(out.fileno())
        yield
        require(not os.path.lexists(directory), 'object destination already exists')
        Path(tmp).rename(directory)


@contextmanager
def fresh(helper, owner, name, snapshot):
    require(name in ('bao','seaweed') and re.fullmatch('[a-f0-9]{64}',snapshot), 'invalid data recovery input')
    volume = run('docker', 'volume', 'create', '--label', 'harniqo.recovery='+str(uuid4()),
                 '--label', 'harniqo.cluster='+name, '--label', 'harniqo.manifest='+snapshot)
    require(re.fullmatch('[a-f0-9]{64}', volume), 'unexpected volume ID')
    try:
        run('docker', 'run', '--rm', *ISOLATED, '--cap-add=CHOWN', '-v', volume+':/new',
            '--entrypoint', 'sh', helper, '-ec', 'test -z "$(ls -A /new)"; chown "$1" /new', 'sh', owner)
        yield volume
    except BaseException:
        subprocess.run(['docker', 'volume', 'rm', volume], stdout=subprocess.DEVNULL)
        raise


def import_objects(volume, archive, helper):
    with regular(archive).open('rb') as stream:
        subprocess.run(['docker', 'run', '-i', '--rm', *ISOLATED, '--user', '1000:1000', '-v',
                        volume+':/new', '--entrypoint', 'sh', helper, '-ec',
                        'cd /new; test -z "$(ls -A)"; tar --no-same-owner -xf -; test -n "$(ls -A)"'],
                       stdin=stream, check=True)


def save_raft(root, site, credential, point):
    private(point)
    token = secure(credential).decode().strip()
    status = request(root, site, 'sys/seal-status')
    require(not status['sealed'] and status['initialized'], 'unsealed OpenBao required')
    cluster = str(UUID(status['cluster_id']))
    context = ssl.create_default_context(cafile=str(root/'bao.pem'))
    conn = HTTPSConnection('localhost', site['openbao']['port'], timeout=120, context=context)
    try:
        conn.request('GET', '/v1/sys/storage/raft/snapshot', headers={'X-Vault-Token': token})
        response = conn.getresponse()
        require(response.status == 200, 'Raft snapshot unavailable')
        with tempfile.TemporaryDirectory(dir=point) as tmp:
            path = Path(tmp)/'raft.snap'
            with path.open('xb') as stream:
                shutil.copyfileobj(response, stream, length=1024*1024)
                stream.flush()
                os.fsync(stream.fileno())
            require(path.stat().st_size > 0 and response.length in (None, 0) and
                    request(root, site, 'sys/seal-status').get('cluster_id') == cluster,
                    'incomplete or changed Raft snapshot')
            with (point/'config/raft-recovery.json').open('x') as stream:
                json.dump(dict(cluster=cluster, sha256=digest(path)), stream)
            os.link(path, point/'raft.snap')
    finally:
        conn.close()


def bao(server, *args, data=None, accepted=(0,)):
    # Never forward potentially confidential CLI output to logs or tracebacks.
    result = subprocess.run(['docker', 'exec', '-i', server, 'bao', *args], input=data or b'',
                            capture_output=True, timeout=120)
    require(result.returncode in accepted, 'isolated OpenBao command failed: '+args[0])
    return json.loads(result.stdout) if args[0] != 'write' else None


def wait_bao(server, initialized):
    for _ in range(50):
        try:
            state = bao(server, 'status', '-format=json', accepted=(0, 2))
            if state['initialized'] == initialized and state['sealed']:
                return
        except ValueError:
            pass
        time.sleep(0.4)
    raise ValueError('isolated OpenBao did not become sealed')


def unlock(server, keys):
    for key in keys:
        bao(server, 'write', '-format=json', 'sys/unseal', '-', data=json.dumps({'key': key}).encode())
        state = bao(server, 'status', '-format=json', accepted=(0, 2))
        if not state['sealed']:
            return state
    raise ValueError('insufficient recovery shares')


@contextmanager
def isolated_bao(volume, root, image):
    binds = []
    for name in ('bao.pem', 'bao.key', 'bao.json'):
        path = regular(root/name)
        require(path.resolve() == path and ':' not in str(path), 'unsafe config path')
        binds.extend(['-v', str(path)+':/openbao/config/'+name+':ro'])
    server = run('docker', 'run', '-d', *ISOLATED, '--user', '100:1000', *binds,
                 '-e', 'BAO_ADDR=https://localhost:8200', '-e', 'BAO_CACERT=/openbao/config/bao.pem',
                 '-v', volume+':/openbao/file', '--entrypoint', '/usr/bin/bao', image,
                 'server', '-config=/openbao/config/bao.json')
    try:
        yield server
    finally:
        run('docker', 'stop', '-t', '30', server)
        run('docker', 'rm', '-v', server)


def import_raft(volume, point, image, shares):
    root = point/'config'
    snapshot = regular(point/'raft.snap')
    meta = read(root/'raft-recovery.json')
    require(meta['sha256'] == digest(snapshot), 'wrong Raft snapshot')
    # A temporary seal exists only inside a fresh, networkless instance. The
    # original quorum must be able to open the restored state after a restart.
    with isolated_bao(volume, root, image) as server:
        wait_bao(server, False)
        bootstrap = bao(server, 'operator', 'init', '-format=json', '-key-shares=1', '-key-threshold=1')
        unlock(server, bootstrap['unseal_keys_b64'])
        with snapshot.open('rb') as stream:
            subprocess.run(['docker', 'exec', '-i', server, 'sh', '-ec', 'umask 077; cat > /tmp/restore.snap'],
                           stdin=stream, check=True)
        result = subprocess.run(['docker', 'exec', '-i', server, 'sh', '-ec',
            'read -r BAO_TOKEN; export BAO_TOKEN; exec bao operator raft snapshot restore -force /tmp/restore.snap'],
            input=(bootstrap['root_token']+'\n').encode(), capture_output=True, timeout=300)
        require(result.returncode == 0, 'isolated Raft import failed')
        wait_bao(server, True)
    with isolated_bao(volume, root, image) as server:
        wait_bao(server, True)
        unlock(server, [secure(p).decode().strip() for p in shares])
        status = bao(server, 'status', '-format=json')
        require(status['cluster_id'] == meta['cluster'], 'recovered a different OpenBao cluster')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('objects', 'raft', 'recover'))
    parser.add_argument('point', type=Path)
    parser.add_argument('--credential', type=Path)
    parser.add_argument('--receipt', type=Path)
    parser.add_argument('--share', type=Path, action='append', default=[])
    args = parser.parse_args()
    os.umask(0o077)
    point = args.point
    private(point)
    root = point/'config'
    site = read(root/'site.json')

    def ref(name):
        return verify_image(dict(source=IMAGES[name], config=CONFIGS[name]))

    if args.action == 'raft':
        require('openbao' in site and args.credential and point not in args.credential.resolve().parents,
                'supply an independent snapshot credential')
        save_raft(root, site, args.credential, point)
    elif args.action == 'objects':
        require('objects' in site, 'use external storage provider export')
        deployment = read(point/'config'/'deployment.json')
        recovery = deployment.get('recovery', {})
        save_objects(point/'objects', ref('postgres'), expected=recovery['volumes']['seaweed'] if recovery else None)
    else:
        require(args.receipt, 'supply the independent receipt')
        receipt = read(args.receipt)
        require(dict(inspect(point, receipt['platform']), snapshot=receipt['snapshot']) == receipt,
                'snapshot receipt mismatch')
        helper = ref('postgres')
        with ExitStack() as stack:
            volumes = {}
            if 'openbao' in site:
                require(len(args.share) == 3 and all(point not in p.resolve().parents for p in args.share),
                        'three independent recovery shares required')
                volumes['bao'] = stack.enter_context(fresh(helper, '100:1000', 'bao', receipt['snapshot']))
                import_raft(volumes['bao'], point, ref('bao'), args.share)
            if 'objects' in site:
                volumes['seaweed'] = stack.enter_context(fresh(helper, '1000:1000', 'seaweed', receipt['snapshot']))
                import_objects(volumes['seaweed'], point/'objects/seaweed.tar', helper)
            print(json.dumps(volumes))


if __name__ == '__main__':
    main()
