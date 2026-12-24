"""Exercise a real encrypted disposable repository using synthetic site files."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
from uuid import uuid4

from bundle import digest, require
from database_backup import FORMAT
from vault import Vault, index


def write(path, obj):
    path.write_text(json.dumps(obj))


def fixture(source, platform):
    for area in ('config', 'postgres', 'objects', 'images', 'workspaces'):
        (source/area).mkdir(parents=True)
    epoch, workspace = str(uuid4()), str(uuid4())
    start = datetime.now(timezone.utc).isoformat()
    write(source/'point.json', dict(id=str(uuid4()), started=start, platformEpoch=epoch,
                                   workspaces=[workspace], custody=str(uuid4())))
    write(source/'release.json', dict(revision='a'*40, identity='standalone'))
    write(source/'config/site.json', dict(identity=dict(mode='standalone'), openbao={}))
    write(source/'config/workbench.json', dict(platform=dict(build_id='a'*40, platform_id=platform, platform_epoch=epoch)))
    clusters = {}
    for name in ('database', 'identity'):
        path = source/'postgres'/(name + '.tar')
        path.write_bytes(secrets.token_bytes(1024))
        clusters[name] = dict(sha256=digest(path), size=1024, system='123')
    write(source/'postgres/clusters.json', dict(format=FORMAT, started=start, clusters=clusters))
    for name in ('admin.database-url', 'assets.json', 'trust.pem', 'broker.key', 'seed.json', 'identity-db.password',
                 'identity.key', 'identity.pem', 'realm.json', 'api.key', 'api.pem', 'runner-issuer.key',
                 'runner-issuer.pem', 'runner.key', 'runner.pem', 'discovery.json', 'admin.password',
                 'control.database-url', 'profile.json', 'bao.json', 'bao.pem', 'bao.key'):
        (source/'config'/name).write_bytes(secrets.token_bytes(20))
    (source/'workspaces'/workspace).mkdir()
    for item in ('workspaces/'+workspace+'/manifest.json', 'objects/filer', 'objects/object', 'images/base',
                 'workspaces/'+workspace+'/active.raw', 'raft.snap'):
        (source/item).write_bytes(secrets.token_bytes(200))
    scope = dict(organizationId=str(uuid4()), projectId=str(uuid4()))
    write(source/'config/profile.json', scope)
    write(source/'config/raft-recovery.json', dict(cluster=str(uuid4()), sha256=digest(source/'raft.snap')))
    folder = source/'workspaces'/workspace
    binding = dict(workspace_id=workspace, platform_epoch=epoch, organization_id=scope['organizationId'],
                   project_id=scope['projectId'])
    write(source/'config/workspace-bindings.json', {workspace:binding})
    point = json.loads((source/'point.json').read_bytes())
    write(folder/'manifest.json', dict(format='harniqo.recovery.workspace.v1', point=point['id'],
                                       binding=binding, sha256=digest(folder/'active.raw')))
    index(source)


def hashes(root):
    return {str(p.relative_to(root)): digest(p) for p in root.rglob('*') if p.is_file()}


def rejected(action, message):
    try:
        action()
    except ValueError as error:
        require(message in str(error), 'wrong rejection: ' + str(error))
    else:
        raise AssertionError(message)


def exercise(parent, binary):
    platform = str(uuid4())
    source, repo, target = parent/'source', parent/'repository', parent/'new-site'
    password = parent/'password'
    password.write_text(secrets.token_hex(32))
    vault = Vault(binary, str(repo), password, platform)
    vault.run('init')
    fixture(source, platform)
    expected = hashes(source)
    (source/'config/link').symlink_to(password)
    rejected(lambda: vault.publish(source), 'unsupported snapshot entry')
    (source/'config/link').unlink()
    (source/'raft.snap').rename(parent/'raft.snap')
    rejected(lambda: vault.publish(source), 'missing file')
    (parent/'raft.snap').rename(source/'raft.snap')
    (source/'objects/object').rename(parent/'object')
    rejected(lambda: vault.publish(source), 'snapshot inventory mismatch')
    (source/'objects/object').write_bytes(b'x'*200)
    rejected(lambda: vault.publish(source), 'snapshot inventory mismatch')
    (parent/'object').replace(source/'objects/object')
    receipt = vault.publish(source)
    require(json.loads(vault.retain())[0]['keep'][0]['id'] == receipt['snapshot'], 'retention dropped point')
    (source/'config/api.key').write_bytes(secrets.token_bytes(20))
    from vault import inspect
    require(inspect(source, platform)['content'] != receipt['content'], 'configuration mutation not detected')
    shutil.rmtree(source)
    rejected(lambda: vault.recover(dict(receipt, snapshot='latest'), target), 'wrong platform')
    rejected(lambda: vault.recover(dict(receipt, epoch=str(uuid4())), target), 'differs from receipt')
    require(not target.exists(), 'damaged recovery published')
    old = password.read_bytes()
    password.write_text(secrets.token_hex(32))
    try:
        vault.recover(receipt, target)
    except subprocess.CalledProcessError as error:
        require(error.returncode == 12, 'unexpected repository error')
    else:
        raise AssertionError('wrong key accepted')
    password.write_bytes(old)
    vault.recover(receipt, target)
    rejected(lambda: vault.recover(receipt, target), 'new recovery target')
    require(expected == hashes(target), 'content differs')
    print('restic 0.18.1 local encrypted repository, retention preview, verified', len(expected), 'files')
    print('missing Raft and object, same-size mutation, symlink, wrong key, ambiguous ID, wrong epoch and overwrite rejected')


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as temp:
        exercise(Path(temp).resolve(), Path(sys.argv[1]))
