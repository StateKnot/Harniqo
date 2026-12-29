#!/usr/bin/env python3
"""Build and admit standalone, reusable Harniqo workspace disks on Linux."""
from __future__ import annotations

import argparse
import contextlib
import fcntl
import grp
import hashlib
import io
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from apps.runner import resource_broker as broker
from scripts.qualification.fetch_ubuntu_image import SIGNER
from scripts.deploy import workspace_engine

GIB = 1024**3
NODE = 'v24.22.1'
NODE_SHA = '6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6'
NOBLE_SHA = '04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94'
PROFILE = broker.resources.WORKSPACE_PROFILE
ADAPTER = 'packages/adapters/hermes/adapter.ts'
# Node runs stripped TypeScript directly. Only built-ins and these committed
# runtime modules are needed. Do not copy a developer installation or HOME.
RUNTIME = (
    'package.json', 'LICENSE', ADAPTER, 'packages/client/harness-id.ts', 'packages/contracts/native-log.generated.mjs',
    'deploy/runner/workspace-guest.mjs', 'deploy/qualification/hermes/entrypoint.py',
    'deploy/runner/workspace-guest.service', 'apps/control-plane/runner-registration/authority.ts',
    *(f'deploy/workbench/{name}.mjs' for name in ('configuration-option','managed-host','managed-materialization')),
    *(f'apps/control-plane/workbench-connector/{name}.ts' for name in
      ('event-protocol','file-protocol','index','protocol')),
    *(f'apps/runner/hermes-connector/{name}.ts' for name in
      ('configuration','deadline','deadline-main','docker-authority','events','files','index','journal',
       'main','output-credentials','persistent','workspace-credential')),
)


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def release(target):
    def git(*args):
        return subprocess.check_output(['git', *args], cwd=ROOT, timeout=15)
    commit = git('rev-parse', '--verify', 'HEAD').decode().strip()
    hashes = {}
    with tarfile.open(target, mode='x', format=tarfile.USTAR_FORMAT) as archive:
        for name in sorted(RUNTIME):
            data = git('show', commit + ':' + name)
            if (ROOT/name).read_bytes() != data:
                raise ValueError('uncommitted_guest_source')
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
            hashes[name] = hashlib.sha256(data).hexdigest()
    return {'source_commit': commit, 'sha256': digest(target), 'adapter_sha256': hashes[ADAPTER],
            'files': hashes}


def sha(value):
    if not isinstance(value, str) or not re.fullmatch('[a-f0-9]{64}', value):
        raise ValueError('invalid_sha256')
    return value


def validate_receipt(record, expected):
    required = {**expected, 'profile': PROFILE, 'node': NODE, 'status': 'sealed', 'data_bytes': 8*GIB}
    if (not isinstance(record, dict) or record.keys() != required.keys() | {'kernel','packages_sha256'}
            or not all(record[k] == v for k, v in required.items())
            or not re.fullmatch(r'[a-zA-Z0-9._+-]{1,128}', str(record['kernel']))):
        raise ValueError('guest_seal_not_confirmed')
    sha(record['packages_sha256'])
    return record


def read_receipt(path, expected):
    # A separate, initially zeroed block device. Neither a clean QEMU exit
    # nor serial console text alone is accepted as successful installation.
    raw = path.read_bytes()
    if len(raw) > 65536:
        raise ValueError('invalid_guest_receipt')
    record = json.loads(raw.rstrip(b'\0'))
    if isinstance(record, dict) and record.get('status') == 'failed' and type(record.get('line')) is int:
        raise ValueError('guest_install_failed_line_' + str(record['line']))
    return validate_receipt(record, expected)


@contextlib.contextmanager
def source(path, maximum, *, signed_ubuntu_input=False):
    broker._no_links(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        trusted = info.st_uid in (0, os.geteuid()) and not info.st_mode & 0o022
        if (not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= maximum
                or not (trusted or signed_ubuntu_input)):
            raise ValueError('untrusted_image_input')
        yield stream, info.st_size


def payload(target, inputs):
    # Verify precisely the bytes that will be attached, not a previous stat
    # or a different open of an operator-supplied archive.
    with tarfile.open(target, mode='x', format=tarfile.USTAR_FORMAT) as archive:
        for name, (path, _, maximum) in inputs.items():
            with source(path, maximum) as (stream, size):
                member = tarfile.TarInfo(name)
                member.size = size
                archive.addfile(member, stream)
    with tarfile.open(target, 'r:') as archive:
        for name, (_, expected, _) in inputs.items():
            with archive.extractfile(name) as stream:
                if hashlib.file_digest(stream, 'sha256').hexdigest() != sha(expected):
                    raise ValueError('archive_digest_mismatch')
    return digest(target)


def command(argv, *, cwd, timeout):
    return subprocess.run(argv, cwd=cwd, env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL':'C'},
                          timeout=timeout, check=True, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout


# Only the four disposable devices are accessible to the build domain.
# Keep inventory, host credentials and the sealed base directory private.
DEVICES = (('workspace.raw','vda',False), ('payload.tar','vdb',True),
           ('result','vdc',False), ('seed.iso','sda',True))


def builder_xml(stage):
    domain = ET.Element('domain', type='kvm')
    ET.SubElement(domain,'name').text = 'harniqo-build-'+uuid.uuid4().hex
    ET.SubElement(domain,'memory',unit='MiB').text = '4096'
    ET.SubElement(domain,'vcpu').text = '2'
    system = ET.SubElement(domain,'os')
    ET.SubElement(system,'type',arch='x86_64',machine='q35').text = 'hvm'
    ET.SubElement(system,'boot',dev='hd')
    ET.SubElement(ET.SubElement(domain,'features'),'acpi')
    ET.SubElement(domain,'cpu', mode='host-passthrough')
    for event in ('on_poweroff','on_reboot','on_crash'):
        ET.SubElement(domain,event).text = 'destroy'
    devices = ET.SubElement(domain,'devices')
    for name, target, readonly in DEVICES:
        cd = target=='sda'
        disk = ET.SubElement(devices,'disk',type='file',device='cdrom' if cd else 'disk')
        ET.SubElement(disk,'driver',name='qemu',type='raw')
        source = ET.SubElement(disk,'source',file=str(stage/name))
        # The operator owns these files throughout. Supply narrow ACLs below
        # instead of changing ownership. Keep the host's AppArmor confinement.
        ET.SubElement(source,'seclabel',model='dac',relabel='no')
        ET.SubElement(disk,'target',dev=target,bus='sata' if cd else 'virtio')
        if readonly:
            ET.SubElement(disk,'readonly')
    return ET.tostring(domain,encoding='unicode')


def run_transient(stage, api, timeout=1200):
    with contextlib.closing(api.open('qemu:///system')) as conn:
        vm = conn.createXML(builder_xml(stage), api.VIR_DOMAIN_START_AUTODESTROY | api.VIR_DOMAIN_START_VALIDATE)
        deadline = time.monotonic()+timeout
        try:
            while vm.isActive():
                if time.monotonic() >= deadline:
                    vm.destroy()
                    raise ValueError('builder_timeout')
                time.sleep(1)
        except api.libvirtError as error:
            # Transient domains vanish on poweroff. Every other failure
            # (including a lost management connection) prevents publication.
            if error.get_error_code()!=api.VIR_ERR_NO_DOMAIN:
                raise


def libvirt_boot(stage):
    try:
        import libvirt
    except ImportError:
        raise ValueError('missing_python_libvirt') from None
    uid = pwd.getpwnam('libvirt-qemu').pw_uid
    if uid in (0, os.geteuid()):
        raise ValueError('separate_qemu_identity_required')
    # This is a fresh 0700 staging directory under images/vm. No ancestor
    # or previously published image is ever granted new access.
    def acl(*args):
        command(['/usr/bin/setfacl',*args],cwd=stage,timeout=10)
    for name,_,readonly in DEVICES:
        acl('-m',f'u:{uid}:'+('r--' if readonly else 'rw-'),name)
    acl('-m',f'u:{uid}:--x','.')
    try:
        run_transient(stage,libvirt)
    except libvirt.libvirtError as error:
        raise ValueError('builder_libvirt_error_'+str(error.get_error_code())) from None
    finally:
        acl('-b','.')
        acl('-b',*(name for name,_,_ in DEVICES))
    broker._directory(stage)


def boot(stage, expected, invoke=command, *, via_libvirt=False):
    installer = (ROOT/'deploy/runner/workspace-base-guest.sh').read_text()
    # Schedule outside cloud-final so cleaning cloud-init cannot race with
    # its completion. No network, host directory, agent socket or slot seed.
    setup = {'users': [], 'ssh_pwauth':False, 'disable_root':True, 'ssh_keys':{},
             'allow_public_ssh_keys':False,
             'growpart':{'mode':'auto','devices':['/']}, 'resize_rootfs':True,
             'write_files':[{'path':'/run/harniqo-install','permissions':'0700','content':installer}],
             'runcmd':[['systemd-run','--unit=harniqo-install','--no-block','--property=After=cloud-final.service',
                        '/bin/bash','/run/harniqo-install', expected['payload_sha256'],expected['image_id'],
                        expected['docker_version']]]}
    (stage/'user-data').write_text('#cloud-config\n'+json.dumps(setup)+'\n')
    (stage/'meta-data').write_text('instance-id: harniqo-image-builder\n')
    (stage/'result').write_bytes(bytes(65536))
    (stage/'network-config').write_text(json.dumps({'version':2,'ethernets':{}})+'\n')
    invoke(['cloud-localds','--network-config','network-config','seed.iso','user-data','meta-data'],
           cwd=stage,timeout=60)
    if via_libvirt:
        libvirt_boot(stage)
        return read_receipt(stage/'result', expected)
    invoke(['qemu-system-x86_64','-no-user-config','-machine','q35,accel=kvm','-cpu','host','-smp','2','-m','4096',
            '-nic','none','-display','none','-monitor','none','-serial','none','-no-reboot',
            '-drive','file=workspace.raw,format=raw,if=virtio,index=0',
            '-drive','file=payload.tar,format=raw,if=virtio,index=1,readonly=on',
            '-drive','file=result,format=raw,if=virtio,index=2',
            '-drive','file=seed.iso,format=raw,media=cdrom,readonly=on'],cwd=stage,timeout=1200)
    return read_receipt(stage/'result', expected)


def owned_parent(path):
    """Ubuntu creates the project roots with a writable, single-user primary group."""
    broker._no_links(path)
    info = path.lstat()
    if (stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and
            info.st_mode & 0o022 == 0o020 and sys.platform == 'linux'):
        owner = pwd.getpwuid(info.st_uid)
        group = grp.getgrgid(info.st_gid)
        if (owner.pw_gid == info.st_gid and group.gr_name == owner.pw_name
                and set(group.gr_mem) <= {owner.pw_name}
                and not any(u.pw_gid == info.st_gid and u.pw_uid != info.st_uid for u in pwd.getpwall())
                and not any(key.startswith('system.posix_acl_') for key in os.listxattr(path))):
            return
    broker._directory(path)


def base_dir(images, create=False):
    if images.name != 'images':
        raise ValueError('images_root_required')
    owned_parent(images)
    current = images/'vm'
    if create:
        current.mkdir(mode=0o700, exist_ok=True)
    owned_parent(current)
    current = current/'base'
    if create:
        current.mkdir(mode=0o700, exist_ok=True)
    broker._directory(current)
    for name in ('harniqo','noble','amd64'):
        current = current / name
        broker._directory(current, create=create)
    return current


def image_id(value):
    if not isinstance(value,str) or not re.fullmatch(r'sha256:[a-f0-9]{64}',value):
        raise ValueError('invalid_hermes_image')
    return value


def version(value):
    if not isinstance(value,str) or not re.fullmatch(r'[1-9][0-9]{0,2}\.[0-9]{1,3}\.[0-9]{1,3}',value):
        raise ValueError('invalid_engine_version')
    return value


def validate_manifest(record, images, raw, expected_image, adapter):
    required = dict(schema_version=1, kind='vm_base', component='harniqo-workspace', platform='linux/amd64',
                    format='raw', profile=PROFILE, bytes=broker.WORKSPACE_DISK_BYTES,
                    relative_path=str(raw.relative_to(images)), sha256=sha(raw.stem),
                    image_id=image_id(expected_image), adapter_sha256=sha(adapter))
    if not isinstance(record,dict) or not all(record.get(k)==v for k,v in required.items()):
        raise ValueError('workspace_base_mismatch')
    runtime = record['release']
    if (runtime['adapter_sha256']!=adapter or runtime['files'][ADAPTER]!=adapter
            or set(runtime['files'])!=set(RUNTIME) or not re.fullmatch('[a-f0-9]{40}', runtime['source_commit'])):
        raise ValueError('guest_release_mismatch')
    for value in [runtime['sha256'], *runtime['files'].values()]:
        sha(value)
    # A valid older pin can share the adapter but lack the current Agent
    # handshake. Compare the shipped Guest bytes, not a repository revision.
    if any(digest(ROOT/name) != runtime['files'][name] for name in RUNTIME):
        raise ValueError('guest_runtime_mismatch')
    inputs = record['inputs']
    if inputs.keys()!={'ubuntu_sha256','docker_sha256','node_sha256','hermes_sha256','installer_sha256','builder_sha256'} or inputs['node_sha256']!=NODE_SHA:
        raise ValueError('invalid_inputs')
    for value in inputs.values():
        sha(value)
    validate_receipt(record['guest'], {'image_id':expected_image,'docker_version':version(record['docker_version']),
                                       'payload_sha256':sha(record['payload_sha256'])})


def resolve(images, disk_sha, manifest_sha, expected_image, adapter):
    """Resolve a trusted release pin. The slot copier checks all bytes as it copies."""
    directory = base_dir(images)
    disk = directory / (sha(disk_sha)+'.raw')
    with source(disk.with_suffix('.provenance.json'), 65536) as (stream,_):
        data = stream.read(65537)
        if hashlib.sha256(data).hexdigest()!=sha(manifest_sha):
            raise ValueError('manifest_digest_mismatch')
    validate_manifest(json.loads(data), images, disk, expected_image, adapter)
    with source(disk,broker.WORKSPACE_DISK_BYTES) as (stream,size):
        if size!=broker.WORKSPACE_DISK_BYTES or os.fstat(stream.fileno()).st_mode & 0o222:
            raise ValueError('base_not_sealed')
    return disk


def engine_record(images, path, engine, expected):
    with source(path.with_suffix('.tgz.provenance.json'), 16384) as (stream,_):
        data = json.load(stream)
    info = workspace_engine.metadata(engine, str(path.relative_to(images)), path.stat().st_size, expected)
    if data != info:
        raise ValueError('engine_provenance_mismatch')
    return info


def publish(images, disk, runtime, receipt, inputs, toolchain):
    """No replacement of a base or sidecar. The inventory is the last write."""
    directory = base_dir(images,create=True)
    with source(disk,broker.WORKSPACE_DISK_BYTES) as (stream,size):
        if size != broker.WORKSPACE_DISK_BYTES:
            raise ValueError('unexpected_disk_size')
        os.fchmod(stream.fileno(),0o400)
        os.fsync(stream.fileno())
        checksum = hashlib.file_digest(stream,'sha256').hexdigest()
    target = directory / (checksum+'.raw')
    entry = dict(schema_version=1,kind='vm_base',component='harniqo-workspace',platform='linux/amd64',
                 source='ubuntu/noble/amd64',source_commit=runtime['source_commit'],profile=PROFILE,
                 created_at=time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),format='raw',
                 bytes=size,relative_path=str(target.relative_to(images)),sha256=checksum,
                 image_id=receipt['image_id'],adapter_sha256=runtime['adapter_sha256'],
                 docker_version=receipt['docker_version'],payload_sha256=receipt['payload_sha256'],
                 qualification_passed=False)
    record = {**entry,'inputs':inputs,'release':runtime,'guest':receipt}
    validate_manifest(record,images,target,receipt['image_id'],runtime['adapter_sha256'])
    data = broker._json(record)
    entry['manifest_sha256'] = hashlib.sha256(data).hexdigest()
    root = os.open(images,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(root,fcntl.LOCK_EX)
        index = images / 'manifest.local.json'
        catalog = {'schema_version':1,'images':[]}
        if index.exists():
            with source(index,16*1024**2) as (stream,_):
                catalog = json.load(stream)
        if (catalog.get('schema_version')!=1 or not isinstance(catalog.get('images'),list)
                or any(item.get('relative_path')==entry['relative_path'] for item in catalog['images'])):
            raise ValueError('image_catalog_conflict')
        known = [item for item in catalog['images'] if item.get('relative_path') == toolchain['relative_path']]
        if not known:
            catalog['images'].append(toolchain)
        elif known != [toolchain]:
            raise ValueError('toolchain_catalog_conflict')
        # The staging directory is on the same filesystem. Link atomically
        # without allowing an old image or its provenance to be overwritten.
        with tempfile.TemporaryDirectory(dir=directory,prefix='.index-') as tmp:
            pending = Path(tmp)
            broker._atomic_private(pending/'record', data)
            catalog['images'].append(entry)
            broker._atomic_private(pending/'index', broker._json(catalog)+b'\n')
            os.link(disk,target)
            os.link(pending/'record',target.with_suffix('.provenance.json'))
            broker._fsync_directory(directory)
            os.replace(pending/'index',index)
            os.fsync(root)
    finally:
        os.close(root)
    return entry


def prepare_disk(images, stage, checksum, invoke=command):
    original = images/'vm/base/ubuntu/noble/amd64'/sha(checksum)
    for suffix, limit in [('.SHA256SUMS',2*1024**2),('.SHA256SUMS.gpg',1024**2),('.qcow2',8*GIB)]:
        # Only the private copies below are processed. Require both the
        # signed Canonical manifest and the independent digest before QEMU.
        with source(original.with_suffix(suffix),limit,signed_ubuntu_input=True) as (stream,size):
            with (stage/('source'+suffix)).open('xb') as dest:
                while remaining := size-dest.tell():
                    chunk = stream.read(min(remaining,1024**2))
                    if not chunk:
                        raise ValueError('short_ubuntu_input')
                    dest.write(chunk)
    verify_ubuntu(stage, 'source', checksum, invoke)
    invoke(['qemu-img','convert','-f','qcow2','-O','raw','source.qcow2','workspace.raw'],cwd=stage,timeout=300)
    invoke(['qemu-img','resize','-f','raw','workspace.raw',str(broker.WORKSPACE_DISK_BYTES)],cwd=stage,timeout=60)


def verify_ubuntu(stage, name, checksum, invoke=command):
    status = invoke(['gpgv','--status-fd','1','--keyring','/usr/share/keyrings/ubuntu-cloudimage-keyring.gpg',
                     name+'.SHA256SUMS.gpg',name+'.SHA256SUMS'],cwd=stage,timeout=30)
    sums = (stage/(name+'.SHA256SUMS')).read_text().splitlines()
    approved = [parts[0] for line in sums if len(parts := line.split(maxsplit=1))==2 and
                parts[1].lstrip(' *./')=='noble-server-cloudimg-amd64.img']
    if (not any(line.startswith('[GNUPG:] VALIDSIG '+SIGNER+' ') for line in status.decode().splitlines())
            or approved != [checksum] or digest(stage/(name+'.qcow2'))!=checksum):
        raise ValueError('ubuntu_signature_or_digest_mismatch')
    check_disk(stage, name, invoke)


def check_disk(stage, name, invoke=command):
    info = json.loads(invoke(['qemu-img','info','-f','qcow2','--output=json',name+'.qcow2'],cwd=stage,timeout=30))
    if (info.get('format')!='qcow2' or info.get('backing-filename') or info.get('encrypted')
            or info.get('format-specific',{}).get('data',{}).get('data-file')
            or not 0 < info.get('virtual-size',0) <= 8*GIB):
        raise ValueError('standalone_ubuntu_disk_required')


def build(args):
    images = args.images_root
    directory = base_dir(images,create=True)
    engine = version(args.docker_version)
    runtime_id = image_id(args.image_id)
    archive = args.hermes_archive
    if images/'containers/hermes' not in archive.parents:
        raise ValueError('hermes_archive_outside_images')
    engine_file = images/'toolchains/docker'/engine/f'docker-{engine}.tgz'
    node_file = images/'toolchains/node'/NODE/f'node-{NODE}-linux-x64.tar.xz'
    pins = {'ubuntu_sha256':sha(args.ubuntu_sha256), 'node_sha256':NODE_SHA,
            'docker_sha256':sha(args.docker_sha256), 'hermes_sha256':sha(args.hermes_sha256),
            'installer_sha256':digest(ROOT/'deploy/runner/workspace-base-guest.sh'),
            'builder_sha256':digest(Path(__file__))}
    # Retain 50 GiB headroom in addition to the private source copy, final
    # system disk, read-only payload device and seed/working space.
    allowances = {'node.tar.xz':(node_file,NODE_SHA,128*1024**2),
                  'engine.tgz':(engine_file,pins['docker_sha256'],512*1024**2),
                  'hermes.tar':(archive,pins['hermes_sha256'],6*GIB)}
    required = 50*GIB+broker.WORKSPACE_DISK_BYTES+8*GIB+GIB
    for path,_,maximum in allowances.values():
        with source(path,maximum) as (_,size):
            required += size
    toolchain = engine_record(images, engine_file, engine, pins['docker_sha256'])
    scratch = images/'vm' if args.libvirt else directory
    if scratch.stat().st_dev!=directory.stat().st_dev:
        raise ValueError('cross_device_build')
    if shutil.disk_usage(directory).free < required:
        raise ValueError('insufficient_build_capacity')
    with tempfile.TemporaryDirectory(prefix='.build-', dir=scratch) as name:
        stage = Path(name)
        runtime = release(stage/'release.tar')
        prepare_disk(images,stage,pins['ubuntu_sha256'])
        pack_hash = payload(stage/'payload.tar', {'release.tar':(stage/'release.tar',runtime['sha256'],16*1024**2),
                                                 **allowances})
        observed = boot(stage,{'payload_sha256':pack_hash,'image_id':runtime_id,'docker_version':engine},
                        via_libvirt=args.libvirt)
        if digest(ROOT/'deploy/runner/workspace-base-guest.sh')!=pins['installer_sha256']:
            raise ValueError('installer_changed')
        return publish(images,stage/'workspace.raw',runtime,observed,pins,toolchain)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='operation',required=True)
    create = actions.add_parser('build',help='build in a networkless, temporary KVM guest')
    inspect = actions.add_parser('verify',help='recheck pinned sidecar and full raw disk')
    for mode in (create,inspect):
        mode.add_argument('--images-root',type=Path,required=True)
        mode.add_argument('--image-id',required=True)
    create.add_argument('--libvirt',action='store_true',help='use a transient domain on qemu:///system')
    create.add_argument('--ubuntu-sha256',default=NOBLE_SHA)
    create.add_argument('--docker-version',required=True)
    create.add_argument('--docker-sha256',required=True)
    create.add_argument('--hermes-archive',required=True,type=Path)
    create.add_argument('--hermes-sha256',required=True)
    for name in ('base-sha256','base-manifest-sha256','adapter-sha256'):
        inspect.add_argument('--'+name,required=True)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.operation=='build':
            if sys.platform!='linux' or os.uname().machine!='x86_64' or os.geteuid()==0:
                parser.error('requires a non-root Linux x86_64 builder with KVM access')
            result = build(args)
        else:
            path = resolve(args.images_root,args.base_sha256,args.base_manifest_sha256,args.image_id,args.adapter_sha256)
            if digest(path)!=args.base_sha256:
                raise ValueError('base_digest_mismatch')
            result = {'verified':True, 'sha256':args.base_sha256,'profile':PROFILE}
        print(json.dumps(result,sort_keys=True))
    except (ValueError, OSError, TypeError, AttributeError, KeyError, tarfile.TarError,
            broker.BrokerError,subprocess.SubprocessError) as error:
        code = str(error) if re.fullmatch('[a-z0-9_]{3,64}',str(error)) else type(error).__name__
        if isinstance(error,subprocess.SubprocessError):
            code = Path(error.cmd[0]).name+'_'+type(error).__name__
        parser.exit(1,'workspace base failed ('+code+')\n')


if __name__=='__main__':
    main()
