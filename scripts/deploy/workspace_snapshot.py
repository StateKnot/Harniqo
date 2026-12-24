"""Read stopped workspace disks or atomic live clones over a dedicated, forced SSH command."""
from contextlib import ExitStack, contextmanager
import fcntl
import tempfile
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys

from scripts.deploy.workspace_recovery import archive, broker, locked, read, require

VERSION = 'harniqo-workspace-backup-v1'
LIVE = 'harniqo-workspace-live-v1'
BLOCK = 1024 * 1024
ZERO = bytes(BLOCK)


def send(stream, item):
    raw = broker._json(item)
    require(len(raw) < 65536)
    stream.write(raw + b'\n')
    stream.flush()


def receive(stream):
    raw = stream.readline(65537)
    require(len(raw) <= 65536 and raw.endswith(b'\n'), 'invalid_snapshot_frame')
    return json.loads(raw)


def clone(source, target):
    # Linux FICLONE. Never fall back to copying a mutable live disk.
    fcntl.ioctl(target.fileno(), 0x40049409, source.fileno())
    require(os.fstat(target.fileno()).st_size == broker.WORKSPACE_DISK_BYTES, 'short_clone')


@contextmanager
def sources(profile, request):
    live = request['version'] == LIVE
    with ExitStack() as files:
        snapshots = {}
        with locked(profile, request, live=live) as resources:
            require(sorted(resources) == request['workspaces'], 'missing_workspace')
            for workspace, (placement, _, binding) in resources.items():
                header = dict(binding=binding, disk=read(placement.disk/'manifest.json'))
                path = placement.disk/'active.raw'
                broker._no_links(path)
                if live:
                    # Unnamed clone disappears on disconnect, including process death.
                    path = files.enter_context(tempfile.TemporaryFile(dir=placement.disk))
                    with os.fdopen(os.open(placement.disk/'active.raw',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as disk:
                        clone(disk,path)
                snapshots[workspace] = (header,path)
            if not live:
                yield snapshots
        if live:
            yield snapshots


def export_disk(disk, stream):
    checksum = hashlib.sha256()
    for offset in range(0,broker.WORKSPACE_DISK_BYTES,BLOCK):
        size = min(BLOCK,broker.WORKSPACE_DISK_BYTES-offset)
        data = disk.read(size)
        require(len(data) == size, 'short_workspace_disk')
        checksum.update(data)
        if data == ZERO[:size]:
            stream.write(b'\0')
        else:
            stream.write(b'\1')
            stream.write(data)
    require(not disk.read(1), 'oversize_workspace_disk')
    send(stream,dict(sha256=checksum.hexdigest()))


def serve(profile, incoming, outgoing, version=VERSION):
    request = receive(incoming)
    require(set(request) == {'version','id','runner','platformEpoch','workspaces'} and
            version in (VERSION,LIVE) and request['version'] == version and request['runner'] == broker._uuid(profile['runnerId']))
    point = broker._uuid(request['id'])
    with sources(profile,request) as resources:
        send(outgoing,dict(sealed=request) if version==LIVE else dict(locked=request))
        require(receive(incoming) == dict(export=point))
        for workspace in sorted(resources):
            header, source = resources[workspace]
            send(outgoing,header)
            require(receive(incoming) == dict(read=workspace), 'unconfirmed_workspace')
            if version==LIVE:
                export_disk(source,outgoing)
            else:
                with os.fdopen(os.open(source,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as disk:
                    export_disk(disk,outgoing)
        send(outgoing,dict(copied=point))
        require(receive(incoming) == dict(finish=point))
    # Cold mode also requires a second physical stop and disk check.
    send(outgoing,dict(finished=request))


def connect(alias, version=VERSION):
    require(re.fullmatch('[A-Za-z0-9][A-Za-z0-9.-]{0,127}',alias), 'invalid_runner_alias')
    return subprocess.Popen(['ssh','-T','-S','none','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
                             '-o','ClearAllForwardings=yes','-o','ForwardAgent=no','-o','ConnectTimeout=15',
                             '-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',alias,version],
                            stdin=subprocess.PIPE,stdout=subprocess.PIPE)


def close(peer):
    if peer.poll() is None:
        peer.kill()
    peer.wait()
    peer.stdout.close()
    try:
        peer.stdin.close()
    except BrokenPipeError:
        pass


def import_disk(stream, folder, point, binding, confirmation):
    # Never interpret remote filenames, archive headers or sizes. Block count
    # comes from the locally installed disk profile. Preserve holes on disk.
    header = receive(stream)
    require(set(header) == {'binding','disk'} and header['binding'] == binding, 'foreign_workspace')
    spec = header['disk']
    require(spec['workspace_id'] == binding['workspace_id'] and spec['resource_id'] == binding['preparation_id']
            and spec['organization_id'] == binding['organization_id'] and
            spec['image_id'] == binding['releases']['source']['image_digest']
            and spec['profile'] == broker.resources.WORKSPACE_PROFILE, 'wrong_workspace_image')
    folder.mkdir(mode=0o700)
    send(confirmation,dict(read=binding['workspace_id']))
    checksum = hashlib.sha256()
    with (folder/'active.raw').open('xb') as disk:
        os.fchmod(disk.fileno(),0o600)
        for offset in range(0,broker.WORKSPACE_DISK_BYTES,BLOCK):
            size = min(BLOCK, broker.WORKSPACE_DISK_BYTES-offset)
            tag = stream.read(1)
            require(tag in (b'\0',b'\1'), 'invalid_snapshot_block')
            if tag == b'\0':
                checksum.update(ZERO[:size])
                disk.seek(size,os.SEEK_CUR)
            else:
                data = stream.read(size)
                require(len(data) == size, 'short_workspace_disk')
                checksum.update(data)
                disk.write(data)
        disk.truncate(broker.WORKSPACE_DISK_BYTES)
        disk.flush()
        os.fsync(disk.fileno())
    digest = checksum.hexdigest()
    require(receive(stream) == dict(sha256=digest), 'workspace_transfer_mismatch')
    record = dict(format='harniqo.recovery.workspace.v1',point=point,binding=binding,disk=spec,sha256=digest)
    encoded = broker._json(record)
    require(len(encoded) <= 65536)
    broker._atomic_private(folder/'manifest.json',encoded)
    archive.sync(folder)


@contextmanager
def fleet(aliases, point, bindings, directory, *, online=False):
    """Cold disks stay locked together. Live clones are streamed after leaving the database barrier."""
    require(sorted(bindings) == point['workspaces'] and len(set(aliases.values())) == len(aliases),
            'invalid_snapshot_scope')
    groups = {broker._uuid(key):[] for key in aliases}
    for key, binding in sorted(bindings.items()):
        require(binding['runner_id'] in groups and broker._uuid(key) == binding['workspace_id']
                and binding['platform_epoch'] == point['platformEpoch'], 'unregistered_runner')
        groups[binding['runner_id']].append(key)
    directory.mkdir(mode=0o700)
    with ExitStack() as stack:
        peers = []
        for runner, workspaces in sorted(groups.items()):
            request = dict(version=LIVE if online else VERSION, runner=runner, id=point['id'],
                           platformEpoch=point['platformEpoch'],workspaces=workspaces)
            peer = connect(aliases[runner],LIVE) if online else connect(aliases[runner])
            stack.callback(close,peer)
            send(peer.stdin,request)
            require(receive(peer.stdout) == (dict(sealed=request) if online else dict(locked=request)), 'runner_lock_failed')
            peers.append((peer,request))
        if online:
            yield
        for peer, request in peers:
            send(peer.stdin,dict(export=point['id']))
            for key in request['workspaces']:
                import_disk(peer.stdout,directory/key,point['id'],bindings[key],peer.stdin)
            require(receive(peer.stdout) == dict(copied=point['id']), 'incomplete_snapshot')
        archive.sync(directory)
        if not online:
            yield
        for peer, request in peers:
            send(peer.stdin,dict(finish=point['id']))
            require(receive(peer.stdout) == dict(finished=request), 'runner_release_failed')
            peer.stdin.close()
            require(peer.wait(timeout=30)==0 and not peer.stdout.read(1), 'unclean_snapshot_exit')


if __name__=='__main__':
    os.umask(0o077)
    version = os.environ.get('SSH_ORIGINAL_COMMAND')
    require(os.getuid()!=0 and len(sys.argv)>=2 and sys.argv[2:] in ([],['--allow-live'])
            and (version==VERSION or (version==LIVE and sys.argv[2:] == ['--allow-live'])))
    signal.alarm(3600)
    serve(read(Path(sys.argv[1])),sys.stdin.buffer,sys.stdout.buffer,version)
