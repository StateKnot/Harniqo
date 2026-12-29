"""Build one offline, single-use grading VM for a pinned Broker catalog on Linux."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import stat
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from apps.runner import resource_broker as broker
from apps.runner.resource_broker import service
from scripts.deploy.workspace_vm_base import command
from scripts.deploy.workspace_vm_slot import copy_verified, ensure_directory, write_file

REVISION = 'c346725f-3f64-4444-b3c8-55727dadc009'
PROGRAM = '548e1286f8b0f6655289577804c78301739befc6c105ed51ec3bb0f5b43bee44'
GUEST = ROOT/'apps/runner/evaluation'
DOCUMENT_REVISION = '4c5e2549-97bb-47d2-8af9-ecf75bd225fc'
DOCUMENT_PROGRAM = '8072650c7b3efce8faaa0c73c6a8c34efce62cd6af6ba1644eea433d6113921d'
CODE_REVISION = '53432448-8d75-4b38-a9e3-06ac5f749857'
CODE_PROGRAM = 'e7b9c69b1075bc6a9a30a6117312d11b915ea79e02c46075579b04fa8065e89d'
BROWSER_REVISION = 'ec10ecd0-4c15-41ad-b769-bb08144de5a0'
BROWSER_PROGRAM = '2b321fc0f8c8e1f59d7c828a6c00c59d2ae4d90839582a9e1e3f562f643118ec'
JUDGE_REVISION = '0e977841-e69f-4674-a490-8c76298e4fda'
JUDGE_PROGRAM = '3cc4f8c3d85325d82c650eed1ceb7c9bc98cbefd4f9dbbd09049e54bbe2490a9'
PROFILES = {'judge': ('judge_verifier.py',JUDGE_REVISION,JUDGE_PROGRAM),
            'browser': ('browser_verifier.py',BROWSER_REVISION,BROWSER_PROGRAM),
            'code': ('code_verifier.py',CODE_REVISION,CODE_PROGRAM),
            'builtin': ('verifier.py',REVISION,PROGRAM), 'documents': ('document_verifier.py',DOCUMENT_REVISION,DOCUMENT_PROGRAM)}
UNIT = 'harniqo-grading.service'


def require(ok):
    if not ok:
        raise ValueError('invalid_grading_catalog')


def seed(resource, key, profile='builtin'):
    broker._uuid(resource)
    require(len(key) == 32)
    filename,_,program_sha = PROFILES[profile]
    program = (GUEST/filename).read_bytes()
    require(hashlib.sha256(program).hexdigest() == program_sha)
    binding = dict(key=key.hex(), resource_id=resource, program_sha256=program_sha)
    directory = '/usr/local/lib/harniqo-grading/'
    files = [dict(path=directory + name, permissions=mode, content=data) for name, mode, data in [
        ('binding.json', '0600', json.dumps(binding)),
        ('guest.py', '0444', (GUEST/'guest.py').read_text()),
        ('verifier.py', '0444', program.decode('utf8'))]]
    config = dict(disable_root=True, ssh_pwauth=False, package_update=False, package_upgrade=False,
                  growpart=dict(mode='off'), resize_rootfs=False, write_files=files,
                  runcmd=[['/usr/bin/python3', '-I', '-B', '-S', directory + 'guest.py']])
    return ('#cloud-config\n' + json.dumps(config) + '\n').encode()


def build_seed(tmp, rid, key, profile):
    write_file(tmp/'user', seed(rid, key, profile))
    # With an empty network config Noble waits for a NIC beyond the lease.
    # Only lo exists in the guest. Make it the sole wait-online target.
    write_file(tmp/'network', b'{"version":2,"ethernets":{"lo":{"addresses":["127.0.0.1/8","::1/128"]}}}')
    write_file(tmp/'meta', json.dumps({'instance-id':rid, 'local-hostname':'harniqo-grader'}).encode())
    command(['cloud-localds', '--network-config', 'network', '../seed.iso', 'user', 'meta'],
            cwd=tmp, timeout=60)


def roots(config):
    # Only the grading cohort needs Broker ownership. The Ubuntu base and other
    # workspaces can remain under their original operators' control.
    root = config.images_root
    if root.name == 'images':
        return root, root/'vm'/'instances'
    images = root.parents[2] if len(root.parents) >= 3 else None
    require(images and images.name == 'images' and root.parent == images/'vm'/'instances')
    return images, root


def validate(config):
    require(len(config.peers) == 1 and config.journal_key_file and config.lease.max_seconds >= 125)
    peer = config.peers[0]
    require(peer.uid != config.broker_identity.uid and set(t.resource_id for t in config.templates) ==
            set(a.resource_id for a in peer.resources))
    for grant in peer.resources:
        require({'ensure', 'observe', 'revoke'} <= grant.operations)
        broker._uuid(grant.organization_id)
        broker._uuid(grant.workspace_id)
    _, instances = roots(config)
    require(len({grant.workspace_id for grant in peer.resources}) == len(peer.resources))
    require(len({grant.organization_id for grant in peer.resources}) == 1)
    for t in config.templates:
        require(t.resource_profile == broker.LIMITED_PROFILE and t.network is None)
        folder = instances/t.resource_id
        require(t.disk == folder/'active.raw' and t.seed == folder/'seed.iso')
        for path in (t.channel, t.console):
            require(path.parent == config.channel_root and re.fullmatch(r'/[a-zA-Z0-9_/.-]{1,105}', str(path)))


def units(config):
    validate(config)
    entries = {}
    for template in config.templates:
        for role, path in [('grade', template.channel), ('console', template.console)]:
            name = role + '-' + template.resource_id
            entries['harniqo-' + name + '.socket'] = (
                '[Unit]\nDescription=Harniqo sealed grading stream\n'
                '[Socket]\nAccept=no\nService=' + UNIT + '\nListenStream=' + str(path) +
                '\nFileDescriptorName=' + name + '\nBacklog=1\nSocketMode=0600\nSocketUser=' +
                str(config.broker_identity.uid) + '\nExecStartPost=/usr/bin/setfacl -m u:libvirt-qemu:rw- -- ' +
                str(path) + '\n')
    names = ' '.join(entries)
    peer = config.peers[0]
    entries[UNIT] = (
        '[Unit]\nDescription=Harniqo dedicated grading supervisor\nRequires=' + names + '\nAfter=' + names +
        ' network-online.target\n[Service]\nUser=' + str(peer.uid) + '\nGroup=' + str(peer.gid) +
        '\nSockets=' + names + '\nExecStart=/opt/harniqo/node/bin/node /opt/harniqo/apps/runner/supervisor/service.mjs'
        ' /etc/harniqo-grading/config.json\nRestart=on-failure\nRestartSec=5\nRestartPreventExitStatus=73\nUMask=0077\n'
        'StateDirectory=harniqo-grading\nStateDirectoryMode=0700\nNoNewPrivileges=yes\nPrivateTmp=yes\n'
        'ProtectSystem=strict\nProtectHome=yes\nProtectKernelTunables=yes\nProtectKernelModules=yes\n'
        'ProtectControlGroups=yes\nRestrictAddressFamilies=AF_UNIX AF_INET AF_INET6\nCapabilityBoundingSet=\n'
        'TimeoutStopSec=50\n[Install]\nWantedBy=multi-user.target\n')
    return entries


def build(config, template, output, project, epoch, generation, profile):
    _,revision,program_sha = PROFILES[profile]
    validate(config)
    for identifier in (project, epoch):
        broker._uuid(identifier)
    require(1 <= generation <= 9007199254740991)
    rid = template.resource_id
    grant = next(a for a in config.peers[0].resources if a.resource_id == rid)
    qemu = pwd.getpwnam('libvirt-qemu').pw_uid
    require(qemu > 0 and qemu not in {os.geteuid(), config.peers[0].uid})
    issuer = hashlib.sha256(broker._read_private(config.issuer_key_file, limit=32, exact=32)).hexdigest()
    for path in (template.channel, template.console):
        require(stat.S_ISSOCK(path.lstat().st_mode))
    broker._directory(config.images_root)
    broker._directory(config.channel_root)
    images, _ = roots(config)
    # Browser slots require a separately admitted offline image with a sandboxed shell.
    base = images/'vm'/'base'
    if profile == 'browser':
        base = base/'browser'
    base = base/'ubuntu'/'noble'/'amd64'/(template.source_base_sha256 + '.qcow2')
    parent = template.disk.parent.parent
    require(not any(os.path.lexists(output/(rid+suffix)) for suffix in ('.key','.slot.json','.route.json')))
    ensure_directory(parent, qemu)
    fd = os.open(parent, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        require(not os.path.lexists(template.disk.parent))
        key = secrets.token_bytes(32)
        require(shutil.disk_usage(parent).free > broker.DISK_BYTES + base.stat().st_size + 64*1024**2)
        stage = Path(tempfile.mkdtemp(prefix='.grading-', dir=parent))
        try:
            with tempfile.TemporaryDirectory(dir=stage) as temporary:
                tmp = Path(temporary)
                copy_verified(base, tmp/'base.qcow2', template.source_base_sha256, capacity=broker.DISK_BYTES)
                command(['qemu-img', 'convert', '-f', 'qcow2', '-O', 'raw', 'base.qcow2', '../active.raw'],
                        cwd=tmp, timeout=180)
                build_seed(tmp, rid, key, profile)
            for path in (stage/'active.raw',stage/'seed.iso'):
                path.chmod(0o600)
            with (stage/'active.raw').open('r+b') as disk:
                require(0 < os.fstat(disk.fileno()).st_size <= broker.DISK_BYTES)
                os.posix_fallocate(disk.fileno(), 0, broker.DISK_BYTES)
                os.fsync(disk.fileno())
                require(os.fstat(disk.fileno()).st_blocks * 512 >= broker.DISK_BYTES)
            for name, rights in [('active.raw','rw-'),('seed.iso','r--')]:
                broker._invoke_local(['/usr/bin/setfacl','-m',f'u:{qemu}:{rights}','--',str(stage/name)])
            broker.prepare_seed_access(stage/'seed.iso', images_root=parent)
            broker._invoke_local(['/usr/bin/setfacl','-m',f'u:{qemu}:--x','--',str(stage)])
            broker._fsync_directory(stage)
            os.rename(stage,template.disk.parent)
            os.fsync(fd)
        finally:
            if stage.exists():
                shutil.rmtree(stage)
        slot = dict(resource_id=rid, template_id=template.template_id, configuration_sha256=template.configuration_sha256,
                    workspace_id=grant.workspace_id, revision_id=revision, program_sha256=program_sha,
                    recovery_generation=generation)
        route = dict(slot, organization_id=grant.organization_id, project_id=project,
                     platform_epoch=epoch, issuer_id=issuer)
        write_file(output/(rid+'.key'), key.hex().encode())
        write_file(output/(rid+'.slot.json'), broker._json(dict(slot,channelKeyFile='/etc/harniqo-grading/'+rid+'.key')))
        write_file(output/(rid+'.route.json'), broker._json(route))
        broker._fsync_directory(output)
    finally:
        os.close(fd)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['units','build'])
    parser.add_argument('--catalog',type=Path,required=True)
    parser.add_argument('--sha256',required=True)
    parser.add_argument('--output',type=Path,required=True)
    for name in ('resource-id','project-id','platform-epoch'):
        parser.add_argument('--'+name)
    parser.add_argument('--profile',choices=PROFILES,default='builtin')
    parser.add_argument('--generation',type=int,default=1)
    args=parser.parse_args()
    config=service.load_configuration(args.catalog,expected_sha256=args.sha256)
    broker._directory(args.output,private=True)
    if args.operation=='units':
        for name, data in units(config).items():
            write_file(args.output/name,data.encode())
    else:
        template=next(t for t in config.templates if t.resource_id==args.resource_id)
        build(config,template,args.output,args.project_id,args.platform_epoch,args.generation,args.profile)


if __name__=='__main__':
    try:
        main()
    except Exception:
        sys.exit('grading preparation failed; retain private resources for inspection')
