"""Offline transfer of managed Hermes data. No host kernel mount of a guest filesystem."""
from contextlib import contextmanager, ExitStack
import fcntl
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile

from apps.runner import resource_broker as broker
from scripts.deploy import workspace_archive as archive
from scripts.deploy.workspace_pool import Placement, ROOT, SHA, physical_idle, read, require, slot_spec

DATA = '/var/lib/harniqo-data'
IMAGE = '/var/lib/harniqo-disk/data.ext4'
CAPACITY = 8192 * 1048576
GUEST = 10001
ROOTS = ('home', 'workspace')


@contextmanager
def volume(disk, *, writing):
    import guestfs  # optional Linux host dependency, never installed in the workspace
    broker._no_links(disk)
    info = disk.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
            and info.st_size == broker.WORKSPACE_DISK_BYTES)
    g = guestfs.GuestFS(python_return_dict=True)
    try:
        g.set_backend('direct')
        g.set_network(False)
        # Raw only. Journal replay on the source goes into a disposable overlay.
        g.add_drive_opts(str(disk), format='raw', readonly=not writing)
        g.launch()
        roots = []
        for device, kind in g.list_filesystems().items():
            if kind != 'ext4':
                continue
            g.mount_options('nodev,nosuid,noexec', device, '/')
            if g.is_file(IMAGE, followsymlinks=False):
                roots.append(device)
            g.umount_all()
        require(len(roots) == 1)
        g.mount_options('nodev,nosuid,noexec', roots[0], '/')
        require(g.realpath(IMAGE) == IMAGE and g.realpath(DATA) == DATA and g.filesize(IMAGE) == CAPACITY)
        g.mount_loop(IMAGE, DATA)
        root = g.lstatns(DATA)
        require(root['st_uid'] == GUEST and root['st_gid'] == GUEST and root['st_mode'] & 0o777 == 0o700)
        require(not set(g.ls(DATA)) - ({'lost+found'} if writing else {'lost+found', *ROOTS}))
        if 'lost+found' in g.ls(DATA):
            require(g.is_dir(DATA + '/lost+found', followsymlinks=False) and not g.ls(DATA + '/lost+found'))
        yield g
        g.sync()
        g.umount_all()
        g.shutdown()
    finally:
        g.close()


def copy_tree(g, root, *, writing):
    """The only paths crossing the appliance boundary are regular files and directories."""
    remaining = CAPACITY

    def visit(key):
        nonlocal remaining
        path = root.joinpath(*archive.parts(key))
        remote = DATA + '/' + key
        if writing:
            local = path.lstat()
            require(local.st_uid == os.getuid())
            if stat.S_ISDIR(local.st_mode):
                g.mkdir(remote)
                mode = 0o700
            else:
                require(stat.S_ISREG(local.st_mode) and local.st_nlink == 1 and local.st_size <= remaining)
                g.upload(str(path), remote)
                mode = 0o600 | (local.st_mode & 0o100)
                stamp = int(local.st_mtime)
                g.utimens(remote, stamp, 0, stamp, 0)
            g.chown(GUEST, GUEST, remote)
            g.chmod(mode, remote)
        info = g.lstatns(remote)
        require(info['st_uid'] == GUEST and info['st_gid'] == GUEST)
        if writing:
            require((info['st_mode'] & 0o777) == mode)
        if stat.S_ISDIR(info['st_mode']):
            if not writing:
                path.mkdir(mode=0o700)
            names = sorted(os.listdir(path) if writing else g.ls(remote))
            for name in names:
                require('/' not in name)
                visit(key + '/' + name)
            if writing:
                require(sorted(g.ls(remote)) == names)
        else:
            require(key not in ROOTS and stat.S_ISREG(info['st_mode']) and info['st_nlink'] == 1
                    and 0 <= info['st_size'] <= remaining)
            remaining -= info['st_size']
            if not writing:
                with path.open('xb'):
                    pass
                g.download(remote, str(path))
                path.chmod(0o600 | (info['st_mode'] & 0o100))
                os.utime(path, (info['st_mtime_sec'], info['st_mtime_sec']))
            with path.open('rb') as stream:
                require(os.fstat(stream.fileno()).st_size == info['st_size']
                        and archive.checksum(stream) == g.checksum('sha256', remote))

    archive.private_directory(root)
    for name in ROOTS:
        visit(name)


def install_disk(p, disk):
    require(shutil.disk_usage(disk.parent).free >= CAPACITY + 50 * 1024**3, 'capacity_unavailable')
    with tempfile.TemporaryDirectory(dir=disk.parent) as tmp:
        # Never pass the issuer, seed, credentials or a DB lease to the layout helper.
        guest = dict(resourceId=p.resource, profile=p.guest['profile'])
        job = dict(stateRoot=str(p.root), directory=tmp, guest=guest, installation=p.installation)
        subprocess.run([p.node, 'deploy/workbench/vm-restore.mjs'], input=broker._json(job),
                       check=True, timeout=840, cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        root = Path(tmp) / 'restored'
        require(read(root / 'installation.json') == p.installation)
        with volume(disk, writing=True) as g:
            copy_tree(g, root, writing=True)


def resolve(profile, subject, row):
    resource = broker._uuid(row['preparation_id'])
    state = Path(profile['stateRoot'])
    guest = read(state / resource / 'source/guest.json')
    issuer = SHA(broker._read_private(Path(profile['issuerKeyFile']), limit=32, exact=32))
    slots = [i for i in range(1, len(profile['slots']) + 1)
             if (state / f'slot-{i}.json').exists() and read(state / f'slot-{i}.json')['resource'] == resource]
    require(len(slots) == 1)
    p = Placement(profile, dict(guest=guest, number=slots[0], issuer=issuer), '')
    require(p.resource == resource and read(p.owner) == p.identity == read(p.folder / 'identity.json')
            and not p.retired.exists() and not (p.folder / 'retiring.json').exists())
    b, meta = p.binding, guest['profile']['configurationProfile']
    release = subject['releases']['source']
    require(release['profile'] == 'workspace_vm' and p.workspace == row['workspace_id']
            and b['organizationId'] == profile['organizationId'] == subject['organization_id']
            and b['projectId'] == profile['projectId'] == subject['project_id']
            and b['platformEpoch'] == profile['platformEpoch'] == subject['platform_epoch']
            and b['executionTargetId'] == profile['executionTargetId']
            and b['principalId'] == row['principal_id'] and b['runtimeInstanceId'] == row['runtime_instance_id']
            and b['deploymentRevisionId'] == subject['source_id'] and meta['deploymentId'] == subject['deployment_id']
            and meta['configurationSha256'] == subject['source_sha256']
            and b['harnessReleaseId'] == release['harness_release_id']
            and meta['adapterReleaseId'] == release['adapter_release_id']
            and guest['profile']['imageId'] == profile['imageId'] == release['image_digest'])
    marker = p.folder / 'installation.json'
    p.installation = read(marker) if marker.exists() else None
    seed = SHA(broker._read_private(p.source / 'seed.iso', limit=16 * 1024**2))
    require(read(p.disk / 'manifest.json') == slot_spec(p.arguments(seed))[1])
    return p


def stopped(p, core):
    records = core._load()['records']
    require(all(r['state'] == 'stopped' and r.get('stop_evidence') for r in records.values()), 'instance_busy')
    physical_idle(p.net, p.resource)


def export(profile, plan, output, format_sha256):
    state = Path(profile['stateRoot'])
    archive.private_directory(state)
    archive.private_directory(output.parent)
    rows = {}
    for row in plan['sessions']:
        for key in ('principal_id', 'workspace_id', 'preparation_id', 'runtime_instance_id', 'session_id', 'input_snapshot_id'):
            broker._uuid(row[key])
        first = rows.setdefault(row['workspace_id'], row)
        require(all(first[k] == row[k] for k in ('principal_id', 'preparation_id', 'runtime_instance_id')))
    require(0 < len(rows) <= len(profile['slots']))
    for root in [state, Path(profile['imagesRoot']), *(Path(s['directory']) for s in profile['slots'])]:
        require(root != output and root not in output.parents)
    locks = ExitStack()
    try:
        fd = os.open(state / 'allocation.lock', os.O_RDWR | os.O_NOFOLLOW)
        locks.callback(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX)
        sources = []
        for workspace in sorted(rows):
            p = resolve(profile, plan['subject'], rows[workspace])
            core = p.checked_core()
            locks.enter_context(core._locked())
            stopped(p, core)
            sources.append((p, core))
        output.mkdir(mode=0o700)
        archive.sync(output.parent)
        files = []
        for p, core in sources:
            require(shutil.disk_usage(output).free >= 2 * CAPACITY + 50 * 1024**3, 'capacity_unavailable')
            target = output / (p.workspace + '.bin')
            with tempfile.TemporaryDirectory(dir=output) as tmp:
                with volume(p.disk / 'active.raw', writing=False) as g:
                    copy_tree(g, Path(tmp), writing=False)
                archive.pack(Path(tmp), target)
            with target.open('rb') as stream:
                size = os.fstat(stream.fileno()).st_size
                require(0 < size <= CAPACITY)
                files.append(dict(workspace_id=p.workspace, bytes=size, sha256=archive.checksum(stream)))
        for p, core in sources:
            stopped(p, core)
        data = broker._json(dict(schema='harniqo.workspace-export.v1', consistency='filesystem',
                                 plan=plan, format_sha256=format_sha256, files=files))
        require(len(data) <= 4194304)
        broker._atomic_private(output / 'export.json', data)
        return dict(job_id=plan['subject']['job_id'], workspaces=len(files),
                    export_sha256=SHA(data), format_sha256=format_sha256)
    finally:
        # Export errors are not journal corruption. Release broker locks normally.
        locks.close()


if __name__ == '__main__':
    os.umask(0o077)
    try:
        require(sys.platform == 'linux' and os.getuid() != 0)
        raw = sys.stdin.buffer.read(5 * 1048576 + 1)
        require(len(raw) <= 5 * 1048576)
        args = json.loads(raw)
        print(json.dumps(export(args['profile'], args['plan'], Path(args['output']), args['format_sha256'])))
    except Exception:
        sys.exit('Offline VM export failed.')
