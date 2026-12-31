"""Capture an idle private Runner's persistent disks and salvage native data without booting them."""
import argparse
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile

from apps.runner import resource_broker as broker
from scripts.deploy import workspace_archive as archive, workspace_vm_transfer as vm
from scripts.deploy.workspace_pool import read, require


def identify(profile, slot):
    resource = broker._uuid(slot['resource'])
    folder = Path(profile['stateRoot'])/resource
    guest = read(folder/'source/guest.json')['profile']
    binding, config = guest['binding'], guest['configurationProfile']
    row = dict(preparation_id=resource, workspace_id=broker._uuid(slot['workspace']),
               principal_id=broker._uuid(binding['principalId']),
               runtime_instance_id=broker._uuid(binding['runtimeInstanceId']))
    release = dict(profile='workspace_vm', harness_release_id=binding['harnessReleaseId'],
                   adapter_release_id=config['adapterReleaseId'], image_digest=profile['imageId'])
    subject = dict(organization_id=profile['organizationId'], project_id=profile['projectId'],
                   platform_epoch=profile['platformEpoch'], source_id=binding['deploymentRevisionId'],
                   deployment_id=config['deploymentId'], source_sha256=config['configurationSha256'],
                   releases=dict(source=release))
    placement = vm.resolve(profile, subject, row)
    return placement, dict(**row, **subject, runner_id=profile['runnerId'], execution_target_id=profile['executionTargetId'])


def copy_disk(source, destination):
    broker._no_links(source)
    checksum = hashlib.sha256()
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1 and
                info.st_size == broker.WORKSPACE_DISK_BYTES, 'wrong_workspace_disk')
        with destination.open('xb') as target:
            os.fchmod(target.fileno(), 0o600)
            while block := stream.read(1024**2):
                checksum.update(block)
                target.write(block)
            target.flush()
            os.fsync(target.fileno())
            require(target.tell() == info.st_size and os.fstat(fd).st_ctime_ns == info.st_ctime_ns and
                    source.lstat().st_ino == info.st_ino, 'workspace_changed')
    return checksum.hexdigest()


def disk_stamp(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
            and info.st_size == broker.WORKSPACE_DISK_BYTES, 'wrong_workspace_disk')
    return info.st_dev, info.st_ino, info.st_ctime_ns


@contextmanager
def snapshot_lock(core):
    # The broker treats OSError and ValueError escaping its critical section
    # as local state failure. A busy VM or broken transfer must only cancel the
    # export. BrokerError (including journal corruption) retains its own path.
    failure = None
    with core._locked():
        try:
            yield
        except (OSError, ValueError, KeyError, TypeError) as error:
            failure = error
    if failure is not None:
        raise failure


@contextmanager
def locked(profile, point, *, live=False):
    """Pin allocation. Live callers may only snapshot the disk with an atomic clone."""
    state = Path(profile['stateRoot'])
    instances = Path(profile['imagesRoot'])/'vm/instances'
    archive.private_directory(state)
    require(profile['kind'] == 'workspace-vm' and profile['platformEpoch'] == broker._uuid(point['platformEpoch']))
    with ExitStack() as locks:
        fd = os.open(state/'allocation.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        locks.callback(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | (fcntl.LOCK_NB if live else 0))
        slots = sorted(state.glob('slot-*.json'))
        require(all(p.name in {f'slot-{i+1}.json' for i in range(len(profile['slots']))} for p in slots))
        resources = {}
        for slot in slots:
            placement, binding = identify(profile, read(slot))
            require(placement.workspace not in resources)
            core = placement.checked_core()
            if not live:
                locks.enter_context(snapshot_lock(core))
                vm.stopped(placement, core)
            resources[placement.workspace] = (placement, core, binding)
        disks = {p.name for p in instances.iterdir()} if instances.exists() else set()
        require(disks == set(resources) and disks <= set(point['workspaces']), 'unaccounted_workspace')
        original = {key:disk_stamp(p.disk/'active.raw') for key,(p,_,_) in resources.items()}
        yield resources
        require(slots == sorted(state.glob('slot-*.json')) and
                disks == ({p.name for p in instances.iterdir()} if instances.exists() else set()),
                'workspace_changed')
        for key, (placement, core, _) in resources.items():
            current = disk_stamp(placement.disk/'active.raw')
            if live:
                require(original[key][:2] == current[:2], 'workspace_replaced')
            else:
                vm.stopped(placement, core)
                require(original[key] == current, 'workspace_changed')


def capture(profile, point, output):
    archive.private_directory(output.parent)
    require(not os.path.lexists(output))
    for root in (Path(profile['stateRoot']), Path(profile['imagesRoot']), *(Path(s['directory']) for s in profile['slots'])):
        require(root != output and root not in output.parents)
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        with locked(profile, point) as resources:
            stage = Path(temp)
            for workspace, (placement, core, binding) in resources.items():
                target = stage/workspace
                target.mkdir(mode=0o700)
                checksum = copy_disk(placement.disk/'active.raw', target/'active.raw')
                record = dict(format='harniqo.recovery.workspace.v1', point=broker._uuid(point['id']),
                              binding=binding, disk=read(placement.disk/'manifest.json'), sha256=checksum)
                broker._atomic_private(target/'manifest.json', broker._json(record))
        stage.rename(output)
        archive.sync(output.parent)
    return sorted(resources)


def checked_disk(directory, point, binding):
    archive.private_directory(directory)
    meta = read(directory/'manifest.json')
    spec = meta['disk']
    workspace = broker._uuid(binding['workspace_id'])
    require(meta['format'] == 'harniqo.recovery.workspace.v1' and meta['point'] == broker._uuid(point['id'])
            and binding == meta['binding'] and directory.name == workspace and workspace in point['workspaces']
            and binding['platform_epoch'] == point['platformEpoch'] and spec['workspace_id'] == workspace
            and spec['resource_id'] == binding['preparation_id'] and spec['organization_id'] == binding['organization_id']
            and spec['image_id'] == binding['releases']['source']['image_digest']
            and spec['profile'] == broker.resources.WORKSPACE_PROFILE, 'recovery_binding_mismatch')
    disk = directory/'active.raw'
    with os.fdopen(os.open(disk, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(info.st_uid == os.getuid() and stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and info.st_size == broker.WORKSPACE_DISK_BYTES and not info.st_mode & 0o077
                and archive.checksum(stream) == meta['sha256'], 'recovery_disk_mismatch')
    return disk


def salvage(directory, point, binding, output):
    archive.private_directory(output.parent)
    require(not os.path.lexists(output) and directory not in output.parents)
    disk = checked_disk(directory, point, binding)
    # Read-only guestfs overlay. No seed, credentials, broker journal, VM boot or host mount.
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        stage = Path(tmp)
        tree = stage/'content'
        tree.mkdir(mode=0o700)
        with vm.volume(disk, writing=False) as guest:
            vm.copy_tree(guest, tree, writing=False)
        path = stage/'workspace.bin'
        archive.pack(tree, path)
        with path.open('rb') as stream:
            require(0 < os.fstat(stream.fileno()).st_size <= vm.CAPACITY)
            checksum = archive.checksum(stream)
        checked_disk(directory, point, binding)
        os.link(path, output)
        archive.sync(output.parent)
    return dict(workspace=binding['workspace_id'], sha256=checksum, point=point['id'],
                bytes=output.stat().st_size, diskSha256=read(directory/'manifest.json')['sha256'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['capture', 'salvage'])
    parser.add_argument('--point', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--profile', type=Path)
    parser.add_argument('--binding', type=Path)
    parser.add_argument('--directory', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    require(os.getuid() != 0, 'use dedicated preparation account')
    point = read(args.point)
    if args.action == 'capture':
        require(args.profile is not None)
        result = capture(read(args.profile), point, args.output)
    else:
        require(args.directory is not None and args.binding is not None)
        result = salvage(args.directory, point, read(args.binding), args.output)
    print(json.dumps(result))


if __name__ == '__main__':
    main()
