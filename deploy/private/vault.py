"""Publish and reconstruct a coordinated, immutable site snapshot in an encrypted repository."""
import argparse
import hashlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from uuid import UUID

from bundle import digest, require
from database_backup import audit, private

TAG = 'harniqo-site-v1'
REPOSITORY = r'sftp:[a-zA-Z0-9][a-zA-Z0-9.-]*:(/[a-zA-Z0-9_-]+)+'
ROLES = ('admin','migrator','control','worker','runner_api','runner_operator','provisioner','model_gateway')


def regular(path):
    require(path.is_file() and not path.is_symlink() and path.stat().st_size, 'missing file: ' + path.name)
    return path


def read(path):
    return json.loads(regular(path).read_bytes())


def entries(root):
    private(root)
    for path in root.rglob('*'):
        require(not path.is_symlink() and (path.is_file() or path.is_dir()), 'unsupported snapshot entry')
        require(not path.is_file() or path.stat().st_nlink == 1, 'snapshot files must be independent')


def inventory(root, area, point):
    directory = root/area
    files = {str(path.relative_to(directory)): dict(size=path.stat().st_size, sha256=digest(path))
             for path in directory.rglob('*') if path.is_file() and (area == 'config' or path != directory/'manifest.json')}
    return dict(point=point, area=area, files=files)


def index(root):
    entries(root)
    point = read(root/'point.json')['id']
    for area in ('workspaces', 'images', 'objects'):
        with (root/area/'manifest.json').open('x') as stream:
            json.dump(inventory(root, area, point), stream, sort_keys=True)


def inspect(root, platform):
    entries(root)
    point = read(root/'point.json')
    config = root/'config'
    site = read(config/'site.json')
    identity = site['identity']['mode']
    info = read(config/'workbench.json')['platform']
    release = read(root/'release.json')
    require(release['revision'] == info['build_id'] and re.fullmatch('[a-f0-9]{40}', info['build_id'])
            and info['platform_id'] == str(UUID(platform)) and release['identity'] == identity,
            'release, platform or identity mismatch')
    require(set(point) == {'id', 'started', 'custody', 'workspaces', 'platformEpoch'}
            and str(UUID(point['platformEpoch'])) == info['platform_epoch'], 'wrong snapshot epoch')
    for key in ('custody', 'id'):
        require(str(UUID(point[key])) == point[key], 'invalid point reference')
    pg_sha = digest(regular(root/'postgres/clusters.json'))
    db = audit(root/'postgres', pg_sha, identity)
    start = datetime.fromisoformat(point['started'])
    require(start <= datetime.fromisoformat(db['started']) <= datetime.now(timezone.utc), 'invalid point time')
    areas = {'config', 'objects', 'images', 'workspaces', 'postgres', 'point.json', 'release.json'}
    if 'openbao' in site:
        areas.add('raft.snap')
        raft = read(config/'raft-recovery.json')
        require(digest(regular(root/'raft.snap')) == raft['sha256'] and str(UUID(raft['cluster'])) == raft['cluster'],
                'wrong Raft snapshot')
        for name in ('bao.json', 'bao.pem', 'bao.key'):
            regular(config/name)
    if 'objects' in site:
        regular(config/'s3.json')
        regular(root/'objects/seaweed.tar')
    require({x.name for x in root.iterdir()} == areas, 'unexpected or missing snapshot root')
    for filename in ('admin.database-url', 'assets.json', 'trust.pem', 'broker.key', 'seed.json',
                     'api.key', 'api.pem', 'runner-issuer.key', 'runner-issuer.pem', 'runner.key',
                     'runner.pem', 'discovery.json', 'admin.password', 'control.database-url', 'profile.json'):
        regular(config/filename)
    if identity == 'standalone':
        regular(config/'identity-db.password')
        regular(config/'identity.key')
        regular(config/'identity.pem')
        regular(config/'realm.json')
    seals = dict(release=digest(root/'release.json'), config=inventory(root, 'config', point['id']))
    for area in ('objects', 'images', 'workspaces'):
        seals[area] = digest(root/area/'manifest.json')
        manifest = read(root/area/'manifest.json')
        require(manifest == inventory(root, area, point['id']), 'snapshot inventory mismatch: ' + area)
    workspace_files = read(root/'workspaces/manifest.json')['files']
    info_scope = read(config/'profile.json')
    bindings = read(config/'workspace-bindings.json')
    workspaces = point['workspaces']
    require(isinstance(workspaces, list) and sorted(bindings) == workspaces and
            set(workspaces) == {p.name for p in (root/'workspaces').iterdir() if p.name != 'manifest.json'},
            'workspace inventory mismatch')
    for item in workspaces:
        require(str(UUID(item)) == item, 'invalid workspace identity')
        folder = root/'workspaces'/item
        disk = read(folder/'manifest.json')
        binding = disk['binding']
        require(disk['format'] == 'harniqo.recovery.workspace.v1' and disk['point'] == point['id']
                and bindings[item] == binding and binding['workspace_id'] == item and binding['platform_epoch'] == point['platformEpoch']
                and binding['organization_id'] == info_scope['organizationId']
                and binding['project_id'] == info_scope['projectId']
                and disk['sha256'] == workspace_files[item+'/active.raw']['sha256'], 'wrong workspace binding')
    for area in ('objects', 'images'):
        require(any(p.is_file() and p != root/area/'manifest.json' and p.stat().st_size
                    for p in (root/area).rglob('*')), 'empty ' + area)
    return dict(format=TAG, platform=platform, epoch=info['platform_epoch'], revision=release['revision'],
                identity=identity, point=point['id'], started=point['started'], custody=point['custody'],
                manifest=digest(root/'point.json'), database=pg_sha,
                content=hashlib.sha256(json.dumps(seals, sort_keys=True).encode()).hexdigest())


def require_startup_files(root):
    # A successful archive must also have the inputs consumed by authority.setup.
    config = root/'config'
    deployment = read(config/'deployment.json')
    site = read(config/'site.json')
    require(deployment['site'] == site and deployment['revision'] == read(root/'release.json')['revision']
            and deployment.get('recovery', True), 'incomplete deployment')
    for name in ('broker.keys', *(role+'.database-url' for role in ROLES)):
        regular(config/name)


class Vault:
    def __init__(self, binary, repository, password, platform):
        self.platform = str(UUID(platform))
        private(password.parent)
        require(regular(password).stat().st_uid == os.geteuid() and
                not password.stat().st_mode & 0o077, 'private repository password required')
        self.password = password
        self.command = [binary.resolve(strict=True), '--repo', repository, '--password-file', password, '--no-cache']
        if repository.startswith('sftp:'):
            self.command += ['-o', 'sftp.args=-oBatchMode=yes -oStrictHostKeyChecking=yes -oConnectTimeout=15']
        require(self.run('version').startswith(b'restic 0.18.1 '), 'unexpected restic version')

    def run(self, *args, cwd=None):
        return subprocess.check_output([*self.command, *args], cwd=cwd, stdin=subprocess.DEVNULL, stderr=subprocess.PIPE,
                env={k: os.environ[k] for k in ('PATH', 'HOME', 'SSH_AUTH_SOCK', 'TMPDIR') if k in os.environ})

    def publish(self, root):
        require(root not in self.password.parents, 'keep repository keys outside snapshot')
        data = inspect(root, self.platform)
        lines = self.run('backup', '--json', '--quiet', '--host', self.platform, '--tag', TAG,
                         '.', cwd=root).splitlines()
        summary = json.loads(lines[-1])
        require(summary['message_type'] == 'summary' and re.fullmatch('[a-f0-9]{64}', summary['snapshot_id']),
                'missing snapshot receipt')
        return dict(data, snapshot=summary['snapshot_id'])

    def verify_receipt(self, receipt):
        snapshot = receipt['snapshot']
        require(receipt['format'] == TAG and receipt['platform'] == self.platform
                and re.fullmatch('[a-f0-9]{64}', snapshot), 'wrong recovery receipt')
        records = json.loads(self.run('snapshots', '--json', snapshot))
        require(len(records) == 1 and records[0]['id'] == snapshot and
                records[0]['hostname'] == self.platform and TAG in records[0]['tags'], 'wrong snapshot metadata')
        for key, path in (('manifest','point.json'),('database','postgres/clusters.json')):
            payload = self.run('dump', snapshot, path)
            require(hashlib.sha256(payload).hexdigest() == receipt[key], 'remote manifest mismatch')
            if key == 'manifest':
                point = json.loads(payload)
                require((point['id'],point['started'],point['platformEpoch'],point['custody']) ==
                        (receipt['point'],receipt['started'],receipt['epoch'],receipt['custody']),
                        'remote point identity mismatch')

    def recover(self, receipt, target):
        private(target.parent)
        require(not target.exists() and not target.is_symlink(), 'new recovery target required')
        require(receipt['platform'] == self.platform and re.fullmatch('[a-f0-9]{64}', receipt['snapshot']),
                'wrong platform or snapshot')
        with tempfile.TemporaryDirectory(dir=target.parent) as temp:
            stage = Path(temp)
            self.run('restore', receipt['snapshot'], '--verify', '--sparse', '--target', stage)
            require(dict(inspect(stage, self.platform), snapshot=receipt['snapshot']) == receipt,
                    'restored site differs from receipt')
            stage.rename(target)

    def retain(self, apply=False):
        return self.run('forget', '--json', '--host', self.platform, '--tag', TAG, '--group-by', 'host',
                        '--keep-within', '2d', '--keep-daily', '30', '--keep-monthly', '12',
                        '--keep-tag', 'hold', *([] if apply else ['--dry-run']))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--restic', type=Path)
    parser.add_argument('--repository')
    parser.add_argument('--password-file', type=Path)
    parser.add_argument('--platform')
    actions = parser.add_subparsers(dest='action', required=True)
    actions.add_parser('index').add_argument('root', type=Path)
    actions.add_parser('publish').add_argument('root', type=Path)
    restore = actions.add_parser('recover')
    restore.add_argument('receipt', type=Path)
    restore.add_argument('target', type=Path)
    actions.add_parser('retain').add_argument('--apply', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    if args.action == 'index':
        index(args.root)
        return
    if not all((args.restic, args.repository, args.password_file, args.platform)):
        parser.error('supply --restic, --repository, --password-file and --platform')
    require(re.fullmatch(REPOSITORY, args.repository),
            'use a dedicated SSH host alias and remote repository path')
    vault = Vault(args.restic, args.repository, args.password_file, args.platform)
    if args.action == 'publish':
        print(json.dumps(vault.publish(args.root)))
    elif args.action == 'recover':
        vault.recover(read(args.receipt), args.target)
        print('verified offline recovery, writers remain disabled')
    else:
        print(vault.retain(args.apply).decode())


if __name__ == '__main__':
    main()
