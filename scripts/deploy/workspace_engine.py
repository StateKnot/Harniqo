#!/usr/bin/env python3
"""Export only the approved Noble Docker executables for an offline image build."""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tarfile
import tempfile

VERSION = '29.9.0'
PACKAGES = {'docker-ce':'5:29.9.0-1~ubuntu.24.04~noble','docker-ce-cli':'5:29.9.0-1~ubuntu.24.04~noble',
            'containerd.io':'2.4.1-2~ubuntu.24.04~noble'}
# Pinned to the operator's installed x86_64 Ubuntu packages. A locally
# reconstructed toolchain archive is not an upstream static distribution.
BINARIES = {
    Path('/usr/bin/docker'):'adbc67ecdc2cd2d350c01a5964a205bd81470b485aba1fb90c2f559de9e4584f',
    Path('/usr/bin/dockerd'):'8194f57a46e589e01f1dcbf4d7d2fd75cf54e83fee00ed5c6b5f6864e50bacef',
    Path('/usr/bin/docker-proxy'):'900f6e505b5c1d863edeb853b472ae8e770227ca4b2bd581656b3c74185b5495',
    Path('/usr/bin/containerd'):'b4a81bda8b7ed3736882b9fd01d50c7ac606d3b93cefe1677d0710c7fdab703a',
    Path('/usr/bin/containerd-shim-runc-v2'):'3be04f12b162d321ed81bb83d03b90229cb873c052381bea9a23aa3de82ad8eb',
    Path('/usr/bin/runc'):'513bdc1b1dae584fca6a37b5abeb0cefb30211d18aab48db0c0dd46c6a8d80dc',
    Path('/usr/bin/ctr'):'e9f4ac7b272d8b72b8d57f7e9636ba8bc9bc12dda24fe272e11df7153853c5e1',
    Path('/usr/libexec/docker/docker-init'):'348356457ca22d9f59443f18a4df20db041fe328de8fa5247ffc99922dfe1f32',
}


def pack(path, pins):
    with path.open('xb') as stream:
        with gzip.GzipFile(filename='', fileobj=stream, mode='wb', compresslevel=1, mtime=0) as compressed:
            with tarfile.open(mode='w|',fileobj=compressed,format=tarfile.USTAR_FORMAT) as archive:
                for binary, expected in sorted(pins.items()):
                    info = binary.lstat()
                    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o022 or not 0<info.st_size<128*1024**2:
                        raise ValueError('invalid_engine_binary')
                    data = binary.read_bytes()
                    if hashlib.sha256(data).hexdigest()!=expected:
                        raise ValueError('engine_binary_digest_mismatch')
                    member = tarfile.TarInfo('docker/'+binary.name)
                    member.size, member.mode = len(data), 0o755
                    archive.addfile(member, io.BytesIO(data))
                    del data
        stream.flush()
        os.fsync(stream.fileno())


def metadata(engine, relative_path, size, checksum):
    if engine != VERSION:
        raise ValueError('engine_package_mismatch')
    return dict(schema_version=1,kind='runtime-toolchain-archive',component='docker',version=VERSION,
                platform='linux/amd64',format='tar.gz',source='installed-noble-debs',packages=PACKAGES,
                binaries={str(k):v for k,v in BINARIES.items()},release_signature_verified=False,
                relative_path=relative_path,bytes=size,sha256=checksum)


def export(images):
    if (os.geteuid()==0 or os.uname().machine!='x86_64' or images.resolve()!=images or images.name!='images'
            or not (images/'README.md').is_file() or shutil.disk_usage(images).free < 51*1024**3):
        raise ValueError('invalid_builder_or_storage')
    for package,version in PACKAGES.items():
        installed = subprocess.check_output(['/usr/bin/dpkg-query','-W','-f=${Version}/${Architecture}',package],
                                            text=True,timeout=10)
        if installed!=version+'/amd64':
            raise ValueError('engine_package_mismatch')
    if any(binary.lstat().st_uid!=0 for binary in BINARIES):
        raise ValueError('engine_binary_owner')
    output = images
    for name in ('toolchains','docker',VERSION):
        output = output/name
        output.mkdir(mode=0o700,exist_ok=True)
        info = output.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.geteuid() or info.st_mode & 0o077:
            raise ValueError('private_toolchain_directory_required')
    target = output/f'docker-{VERSION}.tgz'
    meta = target.with_suffix('.tgz.provenance.json')
    with tempfile.TemporaryDirectory(dir=output,prefix='.pack-') as name:
        archive = Path(name)/'engine.tgz'
        pack(archive,BINARIES)
        with archive.open('rb') as stream:
            checksum = hashlib.file_digest(stream,'sha256').hexdigest()
        entry = metadata(VERSION, str(target.relative_to(images)), archive.stat().st_size, checksum)
        record = Path(name)/'provenance.json'
        record.write_text(json.dumps(entry,sort_keys=True,indent=2)+'\n')
        for src,dst in [(archive,target),(record,meta)]:
            src.chmod(0o400)
            with src.open('rb') as f:
                os.fsync(f.fileno())
            try:
                os.link(src,dst)
            except FileExistsError:
                if dst.is_symlink() or not dst.is_file() or dst.stat().st_size!=src.stat().st_size:
                    raise ValueError('engine_archive_conflict')
                with src.open('rb') as left, dst.open('rb') as right:
                    if hashlib.file_digest(left,'sha256').digest()!=hashlib.file_digest(right,'sha256').digest():
                        raise ValueError('engine_archive_conflict')
        fd = os.open(output,os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    return entry


if __name__=='__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--images-root',type=Path,required=True)
    os.umask(0o077)
    print(json.dumps(export(parser.parse_args().images_root),sort_keys=True))
