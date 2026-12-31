#!/usr/bin/env python3
"""Prepare one dedicated workspace VM disk and frozen libvirt network inputs on Linux."""
import argparse
from dataclasses import asdict
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import sys
import tempfile
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from apps.runner import resource_broker as broker
from apps.runner.resource_broker.workspace_network import SlotNetwork, WorkspaceNetwork
from scripts.deploy.workspace_vm_base import resolve


def ensure_directory(path, qemu):
    if not path.exists():
        path.mkdir(mode=0o700)
        broker._invoke_local(['/usr/bin/setfacl', '-m', f'u:{qemu}:--x', '--', str(path)])
    broker._directory(path)


def copy_verified(source, target, digest, *, capacity, preallocate=False):
    broker._no_links(source)
    if not re.fullmatch('[a-f0-9]{64}', digest):
        raise ValueError('invalid_source_digest')
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as src:
        info = os.fstat(src.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid())
                or info.st_mode & 0o022 or not 512 <= info.st_size <= capacity):
            raise ValueError('untrusted_source')
        out = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(out, 'wb') as dst:
            if preallocate:
                os.posix_fallocate(dst.fileno(), 0, capacity)
            checksum = hashlib.sha256()
            while chunk := src.read(1024 * 1024):
                if dst.tell() + len(chunk) > info.st_size:
                    raise ValueError('source_changed')
                dst.write(chunk)
                checksum.update(chunk)
            if dst.tell() != info.st_size or checksum.hexdigest() != digest:
                raise ValueError('source_digest_mismatch')
            dst.flush()
            os.fsync(dst.fileno())


def write_file(path, data):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def slot_spec(args):
    address = (args.guest_ip, args.gateway_ip, args.connector_port, args.model_port)
    net = SlotNetwork(*address, args.network_id) if getattr(args, 'network_id', None) else WorkspaceNetwork(*address)
    spec = {'organization_id': args.organization_id, 'workspace_id': args.workspace_id,
            'resource_id': args.resource_id, 'template_id': args.template_id,
            'base_manifest_sha256': args.base_manifest_sha256, 'image_id': args.image_id,
            'adapter_sha256': args.adapter_sha256,
            'base_sha256': args.base_sha256, 'seed_sha256': args.seed_sha256,
            'network': asdict(net), 'profile': broker.resources.WORKSPACE_PROFILE}
    if getattr(args, 'installation', None) is not None:
        spec['installation_sha256'] = hashlib.sha256(broker._json(args.installation)).hexdigest()
    return net, spec


def provision(args, *, install=None):
    if (install is None) != (getattr(args, 'installation', None) is None):
        raise ValueError('installation_mismatch')
    images = args.images_root
    disk = resolve(images, args.base_sha256, args.base_manifest_sha256, args.image_id, args.adapter_sha256)
    for value in (args.organization_id, args.workspace_id, args.resource_id):
        broker._uuid(value)
    if not broker._identifier(args.template_id):
        raise ValueError('invalid_template_id')
    net, spec = slot_spec(args)
    instances = images / 'vm' / 'instances'
    qemu = pwd.getpwnam('libvirt-qemu').pw_uid
    if qemu <= 0 or qemu == os.geteuid():
        raise ValueError('invalid_qemu_uid')
    ensure_directory(instances, qemu)
    slot = instances / args.workspace_id
    spec_bytes = broker._json(spec)
    dirfd = os.open(instances, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(dirfd, fcntl.LOCK_EX)
        if slot.exists():
            broker._directory(slot)
            if broker._read_private(slot / 'manifest.json', limit=16384) != spec_bytes:
                raise ValueError('workspace_already_bound')
        else:
            stage = Path(tempfile.mkdtemp(prefix='.prepare-', dir=instances))
            try:
                copy_verified(disk, stage / 'active.raw', args.base_sha256,
                              capacity=broker.WORKSPACE_DISK_BYTES, preallocate=True)
                if install is not None:
                    # No QEMU access or public slot until restoration and readback finish.
                    install(stage / 'active.raw')
                    with (stage / 'active.raw').open('rb') as restored:
                        os.fsync(restored.fileno())
                copy_verified(args.seed, stage / 'seed.iso', args.seed_sha256, capacity=16 * 1024**2)
                for filename, rights in [('active.raw', 'rw-'), ('seed.iso', 'r--')]:
                    broker._invoke_local(['/usr/bin/setfacl', '-m', f'u:{qemu}:{rights}', '--', str(stage / filename)])
                broker.prepare_seed_access(stage / 'seed.iso', images_root=instances)
                write_file(stage / 'manifest.json', spec_bytes)
                for filename, xml in [('network.xml', net.network(args.resource_id)), ('nwfilter.xml', net.filter(args.resource_id))]:
                    write_file(stage / filename, ET.tostring(xml, encoding='utf-8'))
                broker._invoke_local(['/usr/bin/setfacl', '-m', f'u:{qemu}:--x', '--', str(stage)])
                broker._fsync_directory(stage)
                os.rename(stage, slot)
                os.fsync(dirfd)
            finally:
                if stage.exists():
                    shutil.rmtree(stage)
    finally:
        os.close(dirfd)
    template = broker.Template(args.template_id, args.resource_id, 'harniqo-' + args.resource_id,
                               slot / 'active.raw', slot / 'seed.iso', None, None, args.base_sha256,
                               broker.resources.WORKSPACE_PROFILE, net)
    description = broker._template_description(template)
    seed = next(file for file in description['files'] if file['role'] == 'seed')
    if seed['sha256'] != args.seed_sha256:
        raise ValueError('seed_digest_mismatch')
    configuration = hashlib.sha256(broker._json(description)).hexdigest()
    receipt = {field: spec[field] for field in ('workspace_id', 'resource_id', 'template_id', 'image_id',
                                                'base_sha256', 'base_manifest_sha256', 'adapter_sha256')}
    receipt['configuration_sha256'] = configuration
    return {'configuration_sha256': configuration, 'managed_receipt': receipt,
            'template': {key: str(val) if isinstance(val, Path) else val for key, val in asdict(template).items()},
            'scope': {'organization_id': args.organization_id, 'workspace_id': args.workspace_id}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ('images-root', 'seed'):
        parser.add_argument('--' + field, required=True, type=Path)
    for field in ('organization-id', 'workspace-id', 'resource-id', 'template-id', 'base-sha256',
                  'base-manifest-sha256', 'image-id', 'adapter-sha256', 'seed-sha256', 'guest-ip', 'gateway-ip'):
        parser.add_argument('--' + field, required=True)
    for field in ('connector-port', 'model-port'):
        parser.add_argument('--' + field, type=int, required=True)
    args = parser.parse_args()
    if sys.platform != 'linux' or os.geteuid() == 0:
        parser.error('requires the dedicated Linux Broker account')
    os.umask(0o077)
    try:
        print(json.dumps(provision(args), separators=(',', ':')))
    except (ValueError, TypeError, AttributeError, OSError, KeyError, broker.BrokerError) as error:
        parser.exit(1, f'workspace provisioning failed ({type(error).__name__})\n')


if __name__ == '__main__':
    main()
